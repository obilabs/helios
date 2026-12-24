/**
 * Finds camelCase field names in the HTTP surface of a route file: what it
 * reads from a request and what it sends in a reply. Used by
 * snake-case-areas.test.ts, which says which files are checked and which
 * exceptions are allowed.
 *
 * It reads the source with the TypeScript compiler. In a route file it reports:
 *
 *   request   req.body.x, req.query.x, req.body['x'], a destructured
 *             `const { x } = req.body`, the same through `const b = req.body`,
 *             `const { body } = req` and matchedData(req), and
 *             express-validator's body('x') / query('x') / check('x'). The
 *             request and the response are known by their Express type,
 *             whatever their name; by name only where they have no type
 *   reply     every property, however deep, of the TYPE of the value handed to
 *             ok(), created(), listReply(), pageOf(), fail()... or res.json(),
 *             so a camelCase field of a service's own interface is reported at
 *             the line that declares it
 *   literal   a key written in an object literal that is not an argument of
 *             some other call (a reply is often built from untyped rows), or
 *             that is passed to any call whose first argument is the response;
 *             a body destructured in an assignment, `({ x } = req.body)`; and
 *             a key assigned to an object that does not declare it, `out.x = 1`
 *             or `out['x'] = 1`, unless the object is only ever handed to
 *             calls that send nothing (a log line, a function's options). A
 *             function of the same file, and JSON.stringify, may send it
 *   sql       a column alias: `first_name AS "firstName"`
 *   value     a field named in an error: { field: 'x' }, invalid(res, 'x', ...)
 *   openapi   any camelCase word in an @openapi comment, the placeholders of a
 *             path included, except OpenAPI's own
 *   path      a placeholder in a route's path, router.get('/x/:thingId'), and
 *             req.params.thingId (they name the assistant tools' arguments)
 *
 * A TypeScript variable may be camelCase: `const { is_active: isActive }` and
 * `{ is_active: isActive }` are both fine.
 *
 * What it cannot see:
 *   - a reply typed `any` or `unknown` whose keys are not written in the route
 *     file: untyped database rows passed on by a service, `SELECT *`, stored
 *     JSON, and keys that are data (`Record<string, ...>`)
 *   - a value (not written as a literal) sent through a reply helper that is
 *     not in REPLY_ARG: add the helper there
 *   - a literal handed to a function that is not given the response and
 *     returns `any`, even when the result is sent: ok(res, wrap({ x: 1 }));
 *     and `out.x = 1` when `out` is only handed to a function of another file
 *     whose result is sent later: `const sent = wrap(out)`, or
 *     `wrap(out).then((v) => res.json(v))`
 *   - a request whose type is not Express's, even when it is called `req`:
 *     `(req: { body: any })`. Its reads are not seen; its replies are
 *   - the fields of a Google type whose API this repository names in no way
 *     usedGoogleApis() knows (`google.drive(`, `drive_v3`): after
 *     `const { drive } = google` the typings are read as empty
 *   - a computed read, `req.body[name]`; a body handed to a function, in this
 *     file or a service, that reads it there; and a body destructured in the
 *     handler's parameters
 *   - a name used as a value: `sort === 'createdAt'`, a list of allowed sort or
 *     filter names, a CSV header
 *   - config/swagger.ts (the shared schemas), Socket.IO messages, and routes
 *     defined outside src/routes
 *   - whether an old name is still refused (lib/retired-names.ts)
 *   - what the screens, the console and other callers send and read
 * Tests that send real requests cover those; add one with each converted area.
 *
 * A word that has to stay (a vendor's field name) is allowed on its own line,
 * by name and with a reason:  // snake-case-allow clientId: Microsoft's name
 * Every marker that allowed something is returned, and the test holds the list
 * of those it accepts. A marker without a reason allows nothing.
 *
 * Beside the names, undeclaredPlaceholders() says which documented operations
 * have a `{placeholder}` in their path that no `in: path` parameter declares.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import swaggerJsdoc from 'swagger-jsdoc';
import ts from 'typescript';

export interface Finding {
  file: string;
  line: number;
  kind: 'request' | 'reply' | 'literal' | 'sql' | 'value' | 'openapi' | 'path';
  name: string;
}

/** A field a marker let through. */
export type Allowed = Pick<Finding, 'file' | 'line' | 'name'>;

const CAMEL = /^[a-z][a-z0-9_]*[A-Z]\w*$/;
const isCamel = (name: string) => CAMEL.test(name);

/** Reply helper -> position of the value it sends (lib/api-reply.ts and its users). */
const REPLY_ARG: Readonly<Record<string, number>> = {
  ok: 1, created: 1, listReply: 1, pageOf: 1, badRequest: 2, conflict: 2, refuse: 3, fail: 4,
};
/** Calls a reply is built through: a literal in one of these is still part of the reply. */
const BUILDERS = new Set(['map', 'flatMap', 'set', 'push', 'unshift', 'concat', 'reduce', 'json', 'send', 'assign', 'fromEntries']);
const REQUEST_PARTS = new Set(['body', 'query']);
const VALIDATORS = new Set(['body', 'query', 'check']);
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'use', 'route', 'param']);

/** OpenAPI's own camelCase words. */
const OPENAPI_WORDS = new Set([
  'requestBody', 'requestBodies', 'operationId', 'additionalProperties', 'securitySchemes', 'externalDocs',
  'readOnly', 'writeOnly', 'allOf', 'anyOf', 'oneOf', 'minLength', 'maxLength', 'minItems', 'maxItems',
  'uniqueItems', 'minProperties', 'maxProperties', 'multipleOf', 'exclusiveMinimum', 'exclusiveMaximum',
  'propertyName', 'allowEmptyValue', 'allowReserved', 'contentType', 'externalValue', 'operationRef', 'termsOfService',
  'bearerFormat', 'openIdConnect', 'openIdConnectUrl', 'authorizationUrl', 'tokenUrl', 'refreshUrl',
  'authorizationCode', 'clientCredentials', 'apiKey',
]);

function allowedOn(lineText: string): Set<string> {
  const marker = /snake-case-allow ([\w, ]+):\s*\S/.exec(lineText);
  return new Set(marker ? marker[1].split(',').map((w) => w.trim()) : []);
}

/** `x as T`, `(x)`, `x!`, `x ?? {}` and `x || {}` read the same thing as `x`. */
function unwrap(node: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return unwrap(node.expression);
  if (ts.isBinaryExpression(node)
    && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) return unwrap(node.left);
  return node;
}

function keyText(name: ts.PropertyName | ts.BindingName | undefined): string | null {
  return name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) ? name.text : null;
}

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
}

/**
 * Whether an identifier is Express's request or response: one of the given
 * members is declared by Express (so an extended or picked type counts, and
 * fetch's own Request and Response do not). Without a type, the name decides.
 */
function isExpress(node: ts.Expression | undefined, checker: ts.TypeChecker, names: RegExp, members: string[]): boolean {
  if (!node || !ts.isIdentifier(node)) return false;
  const type = checker.getTypeAtLocation(node);
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return names.test(node.text);
  return members.some((member) => checker.getPropertyOfType(type, member)?.declarations?.some(
    (d) => /\/node_modules\/@types\/express(-serve-static-core)?\//.test(d.getSourceFile().fileName.replace(/\\/g, '/')),
  ));
}
const isResponse = (node: ts.Expression | undefined, checker: ts.TypeChecker): boolean =>
  isExpress(node, checker, /^_?(res|response)$/, ['json', 'status', 'send']);

/**
 * Whether an object literal is a function's options or a log line, not part of
 * a reply: it is inside an argument of a call that builds no reply and is not
 * given the response. The search stops at the function the literal is written in,
 * unless that function is a builder's callback (`rows.map((r) => ({ ... }))`).
 */
function isOtherCallsArgument(literal: ts.Node, checker: ts.TypeChecker): boolean {
  for (let node = literal; node.parent; node = node.parent) {
    const parent = node.parent;
    if (ts.isCallExpression(parent) && parent.expression !== node) {
      const name = calleeName(parent);
      if (!BUILDERS.has(name) && REPLY_ARG[name] === undefined && !isResponse(parent.arguments[0], checker)) return true;
    }
    if (ts.isFunctionLike(parent) && !(ts.isCallExpression(parent.parent) && BUILDERS.has(calleeName(parent.parent)))) return false;
  }
  return false;
}

/** Whether the value is handed to a function declared in the same file, or to JSON.stringify: both may send it. */
function isHandedOn(use: ts.Node, checker: ts.TypeChecker): boolean {
  for (let node = use; node.parent && !ts.isFunctionLike(node); node = node.parent) {
    const call = node.parent;
    if (!ts.isCallExpression(call) || call.expression === node) continue;
    if (calleeName(call) === 'stringify') return true;
    const callee = ts.isIdentifier(call.expression) ? checker.getSymbolAtLocation(call.expression)?.valueDeclaration : undefined;
    if (callee && (ts.isFunctionDeclaration(callee) || ts.isVariableDeclaration(callee)) && callee.getSourceFile() === use.getSourceFile()) return true;
  }
  return false;
}

/** Whether the value is on its way out: in the arguments of a call that replies, or in what the function returns. */
function isSentOrReturned(use: ts.Node, checker: ts.TypeChecker): boolean {
  for (let node = use; node.parent && !ts.isFunctionLike(node); node = node.parent) {
    const parent = node.parent;
    if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === node)) return true;
    if (ts.isCallExpression(parent) && parent.expression !== node
      && (REPLY_ARG[calleeName(parent)] !== undefined || ['json', 'send'].includes(calleeName(parent)) || isResponse(parent.arguments[0], checker))) return true;
  }
  return false;
}

/**
 * Whether an object cannot reach a reply: it is a variable, it is used, and
 * every use is an argument of a call that sends nothing (`logger.info('x', o)`).
 * Any other use, and a parameter (its caller may send it), counts as reaching one.
 */
function neverReachesReply(root: ts.Expression, checker: ts.TypeChecker): boolean {
  const symbol = ts.isIdentifier(root) ? checker.getSymbolAtLocation(root) : undefined;
  if (!symbol?.valueDeclaration || !ts.isVariableDeclaration(symbol.valueDeclaration)) return false;
  const uses: ts.Node[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === symbol.name && node !== (symbol.valueDeclaration as ts.VariableDeclaration).name) {
      const used = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      let whole: ts.Node = node;
      while ((ts.isPropertyAccessExpression(whole.parent) || ts.isElementAccessExpression(whole.parent)) && whole.parent.expression === whole) whole = whole.parent;
      const isTarget = whole !== node && ts.isBinaryExpression(whole.parent) && whole.parent.left === whole
        && whole.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
      if (used === symbol && !isTarget) uses.push(node);
    }
    ts.forEachChild(node, collect);
  };
  collect(root.getSourceFile());
  return uses.length > 0 && uses.every((use) => isOtherCallsArgument(use, checker) && !isSentOrReturned(use, checker) && !isHandedOn(use, checker));
}

let googleApis: Set<string> | undefined;
/**
 * The Google APIs this repository names, as `google.drive(` or `drive_v3`. The
 * googleapis package types over 300, some 190 MB of source: reading them all
 * runs the check out of memory, so the others are read as empty files.
 */
function usedGoogleApis(): Set<string> {
  if (googleApis) return googleApis;
  googleApis = new Set();
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    for (const match of readFileSync(join(root, file), 'utf8').matchAll(/\bgoogle\.(\w+)\(|\b([a-z]+)_(?:[a-z]+_)?v\d/g)) {
      googleApis.add(match[1] ?? match[2]);
    }
  }
  return googleApis;
}

type Documented = { parameters?: Array<{ in?: string; name?: string }> };

/**
 * The placeholders of documented paths that have no `in: path` parameter, on
 * the operation or on its path, as `file.ts: POST /things/{id} {id}`; and how
 * many operations were read. The comments are read as the API's own
 * specification reads them (config/swagger.ts); one that does not parse throws.
 */
export function undeclaredPlaceholders(files: string[]): { missing: string[]; operations: number } {
  const missing: string[] = [];
  let operations = 0;
  for (const file of files.map((name) => name.replace(/\\/g, '/'))) {
    const { paths } = swaggerJsdoc({
      definition: { openapi: '3.0.0', info: { title: 'Routes', version: '1' } }, apis: [file], failOnErrors: true,
    }) as { paths: Record<string, Documented & Record<string, Documented | undefined>> };
    for (const [path, item] of Object.entries(paths)) {
      for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        const operation = item[method];
        if (!operation) continue;
        operations += 1;
        const declared = [...(item.parameters ?? []), ...(operation.parameters ?? [])].filter((p) => p.in === 'path').map((p) => p.name);
        for (const [, name] of path.matchAll(/\{([^}]+)\}/g)) {
          if (!declared.includes(name)) missing.push(`${file.split('/').pop()}: ${method.toUpperCase()} ${path} {${name}}`);
        }
      }
    }
  }
  return { missing, operations };
}

/** Findings for the given route files, and what their markers allowed. `overlay` replaces or adds file contents (absolute path -> source), for tests. */
export function findCamelCaseFields(
  files: string[],
  compilerOptions: ts.CompilerOptions,
  overlay: ReadonlyMap<string, string> = new Map(),
): { findings: Finding[]; allowed: Allowed[] } {
  const key = (file: string) => file.replace(/\\/g, '/');
  const texts = new Map([...overlay].map(([file, text]) => [key(file), text]));
  const host = ts.createCompilerHost(compilerOptions);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (file) => texts.has(key(file)) || fileExists.call(host, file);
  host.readFile = (file) => texts.get(key(file)) ?? readFile.call(host, file);
  host.getSourceFile = (file, version, ...rest) => {
    const api = /\/googleapis\/build\/src\/apis\/(\w+)\//.exec(key(file))?.[1];
    const text = api && !usedGoogleApis().has(api) ? 'export {};' : texts.get(key(file));
    return text === undefined ? getSourceFile.call(host, file, version, ...rest) : ts.createSourceFile(file, text, version, true);
  };
  const program = ts.createProgram(files, compilerOptions, host);
  const checker = program.getTypeChecker();

  const found = new Map<string, Finding>();
  const allowed = new Map<string, Allowed>();
  function report(kind: Finding['kind'], source: ts.SourceFile, pos: number, name: string): void {
    const line = source.getLineAndCharacterOfPosition(pos).line;
    const [start, end] = [source.getLineStarts()[line], source.getLineStarts()[line + 1] ?? source.text.length];
    const file = key(source.fileName).split('/').pop() as string;
    // A property is often both a literal and part of the reply's type: one finding.
    const id = `${file}:${line}:${name}`;
    if (allowedOn(source.text.slice(start, end)).has(name)) {
      allowed.set(id, { file, line: line + 1, name });
      return;
    }
    if (!found.has(id)) found.set(id, { file, line: line + 1, kind, name });
  }

  /** Every property of a reply's type that this repository declares. */
  function walkType(type: ts.Type, at: ts.Node, seen: Set<ts.Type>): void {
    if (seen.has(type)) return;
    seen.add(type);
    if (type.isUnionOrIntersection()) {
      for (const part of type.types) walkType(part, at, seen);
      return;
    }
    if (!(type.flags & ts.TypeFlags.Object)) return;
    const element = checker.getIndexTypeOfType(type, ts.IndexKind.Number);
    if (element) walkType(element, at, seen);
    const values = checker.getIndexTypeOfType(type, ts.IndexKind.String);
    if (values) walkType(values, at, seen);
    for (const property of type.getProperties()) {
      const declaration = property.declarations?.[0];
      // Array, Date, Promise... methods are not fields of a reply.
      if (declaration && /\/node_modules\/(typescript|@types)\//.test(key(declaration.getSourceFile().fileName))) continue;
      if (isCamel(property.name)) {
        const where = declaration ?? at;
        report('reply', where.getSourceFile(), where.getStart(), property.name);
      }
      walkType(checker.getTypeOfSymbolAtLocation(property, at), at, seen);
    }
  }

  for (const file of files) {
    const source = program.getSourceFile(file);
    if (!source) throw new Error(`No such route file: ${file}`);
    const aliases = new Set<string>();

    const isRequest = (node: ts.Expression): boolean =>
      isExpress(unwrap(node), checker, /^_?(req|request)$/, ['body', 'query', 'params', 'get']);
    const isRequestPart = (node: ts.Expression): boolean => {
      const inner = unwrap(node);
      if (ts.isIdentifier(inner)) return aliases.has(inner.text);
      if (ts.isCallExpression(inner)) return calleeName(inner) === 'matchedData';
      return ts.isPropertyAccessExpression(inner) && REQUEST_PARTS.has(inner.name.text) && isRequest(inner.expression);
    };
    /** `out.x = 1` where `out` does not declare x (so its type cannot show it) and may be sent; the request and the response are not replies. */
    const reportAssignedKey = (target: ts.Expression): void => {
      const name = ts.isPropertyAccessExpression(target) ? target.name
        : ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression) ? target.argumentExpression : null;
      if (!name || !isCamel(name.text)) return;
      const object = (target as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression;
      let root = unwrap(object);
      while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) root = unwrap(root.expression);
      if (isRequest(root) || isResponse(root, checker)) return;
      if (!checker.getPropertyOfType(checker.getTypeAtLocation(object), name.text) && !neverReachesReply(root, checker)) {
        report('literal', source, name.getStart(source), name.text);
      }
    };
    const reportPattern = (pattern: ts.ObjectBindingPattern): void => {
      for (const element of pattern.elements) {
        const name = keyText(element.propertyName ?? element.name);
        if (!element.dotDotDotToken && name && isCamel(name)) report('request', source, element.getStart(source), name);
        if (ts.isObjectBindingPattern(element.name)) reportPattern(element.name);
      }
    };

    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && node.initializer && isRequestPart(node.initializer)) {
        if (ts.isObjectBindingPattern(node.name)) reportPattern(node.name);
        else if (ts.isIdentifier(node.name)) aliases.add(node.name.text);
      }
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectBindingPattern(node.name) && isRequest(node.initializer)) {
        for (const element of node.name.elements) {
          if (!REQUEST_PARTS.has(keyText(element.propertyName ?? element.name) ?? '')) continue;
          if (ts.isObjectBindingPattern(element.name)) reportPattern(element.name);
          else if (ts.isIdentifier(element.name)) aliases.add(element.name.text);
        }
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) reportAssignedKey(node.left);
      if (ts.isPropertyAccessExpression(node) && isRequestPart(node.expression) && isCamel(node.name.text)) {
        report('request', source, node.name.getStart(source), node.name.text);
      }
      if (ts.isElementAccessExpression(node) && isRequestPart(node.expression)
        && ts.isStringLiteralLike(node.argumentExpression) && isCamel(node.argumentExpression.text)) {
        report('request', source, node.argumentExpression.getStart(source), node.argumentExpression.text);
      }
      if (ts.isPropertyAccessExpression(node) && isCamel(node.name.text)) {
        const from = unwrap(node.expression);
        if (ts.isPropertyAccessExpression(from) && from.name.text === 'params' && isRequest(from.expression)) {
          report('path', source, node.name.getStart(source), node.name.text);
        }
      }
      if (ts.isCallExpression(node)) {
        const name = calleeName(node);
        if (ts.isPropertyAccessExpression(node.expression) && ROUTE_METHODS.has(name) && node.arguments[0]) {
          const first = node.arguments[0];
          for (const path of ts.isArrayLiteralExpression(first) ? [...first.elements] : [first]) {
            if (!ts.isStringLiteralLike(path) || !path.text.startsWith('/')) continue;
            for (const match of path.text.matchAll(/:(\w+)/g)) {
              if (isCamel(match[1])) report('path', source, path.getStart(source), match[1]);
            }
          }
        }
        if (ts.isIdentifier(node.expression) && VALIDATORS.has(name) && node.arguments[0]) {
          const first = node.arguments[0];
          const paths = ts.isArrayLiteralExpression(first) ? [...first.elements] : [first];
          for (const path of paths) {
            if (!ts.isStringLiteralLike(path)) continue;
            for (const part of path.text.split(/[.[\]*]+/)) {
              if (isCamel(part)) report('request', source, path.getStart(source), part);
            }
          }
        }
        const field = node.arguments[1];
        if (name === 'invalid' && field && ts.isStringLiteralLike(field) && isCamel(field.text)) {
          report('value', source, field.getStart(source), field.text);
        }
        const sent = ts.isPropertyAccessExpression(node.expression) && ['json', 'send'].includes(name)
          ? node.arguments[0]
          : ts.isIdentifier(node.expression) ? node.arguments[REPLY_ARG[name] ?? -1] : undefined;
        if (sent) walkType(checker.getTypeAtLocation(sent), sent, new Set());
      }
      if (ts.isObjectLiteralExpression(node) && !isOtherCallsArgument(node, checker)) {
        for (const property of node.properties) {
          const name = property.name ? keyText(property.name as ts.PropertyName) : null;
          if (name && isCamel(name)) report('literal', source, property.getStart(source), name);
        }
      }
      if (ts.isPropertyAssignment(node) && keyText(node.name) === 'field'
        && ts.isStringLiteralLike(node.initializer) && isCamel(node.initializer.text)) {
        report('value', source, node.initializer.getStart(source), node.initializer.text);
      }
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
        for (const match of node.getText(source).matchAll(/\bas\s+\\?"(\w+)\\?"/gi)) {
          if (isCamel(match[1])) report('sql', source, node.getStart(source) + match.index, match[1]);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    for (const comment of source.text.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
      if (!/@openapi|@swagger/.test(comment[0])) continue;
      let pos = comment.index;
      for (const line of comment[0].split('\n')) {
        // The marker's own words are not fields.
        const text = line.replace(/#\s*snake-case-allow.*$/, '');
        for (const word of text.matchAll(/\b[a-z][a-z0-9_]*[A-Z]\w*/g)) {
          if (!OPENAPI_WORDS.has(word[0])) report('openapi', source, pos + word.index, word[0]);
        }
        pos += line.length + 1;
      }
    }
  }
  const inOrder = <T extends Allowed>(all: Map<string, T>): T[] =>
    [...all.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.name.localeCompare(b.name));
  return { findings: inOrder(found), allowed: inOrder(allowed) };
}
