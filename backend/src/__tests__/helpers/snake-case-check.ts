/**
 * Finds camelCase field names in the HTTP surface of a route file: what it
 * reads from a request and what it sends in a reply. Used by
 * snake-case-areas.test.ts, which holds the list of converted route files.
 *
 * It reads the source with the TypeScript compiler. In a route file it reports:
 *
 *   request   req.body.x, req.query.x, req.body['x'], a destructured
 *             `const { x } = req.body`, the same through `const b = req.body`,
 *             and express-validator's body('x') / query('x') / check('x')
 *   reply     every property, however deep, of the TYPE of the value handed to
 *             ok(), created(), listReply(), pageOf(), fail()... or res.json(),
 *             so a camelCase field of a service's own interface is reported at
 *             the line that declares it
 *   literal   a key written in an object literal that is not an argument of
 *             some other call (a reply is often built from untyped rows)
 *   sql       a column alias: `first_name AS "firstName"`
 *   value     a field named in an error: { field: 'x' }, invalid(res, 'x', ...)
 *   openapi   any camelCase word in an @openapi comment, except OpenAPI's own
 *
 * A TypeScript variable may be camelCase: `const { is_active: isActive }` and
 * `{ is_active: isActive }` are both fine.
 *
 * What it cannot see:
 *   - a reply typed `any` or `unknown` whose keys are not written in the route
 *     file: untyped database rows passed on by a service, `SELECT *`, stored
 *     JSON, and keys that are data (`Record<string, ...>`)
 *   - a computed read, `req.body[name]`, and a body handed whole to a service
 *     that reads it there
 *   - what the screens, the console and other callers send and read
 * Tests that send real requests cover those; add one with each converted area.
 *
 * A word that has to stay (a vendor's field name) is allowed on its own line,
 * by name and with a reason:  // snake-case-allow clientId: Microsoft's name
 */
import ts from 'typescript';

export interface Finding {
  file: string;
  line: number;
  kind: 'request' | 'reply' | 'literal' | 'sql' | 'value' | 'openapi';
  name: string;
}

const CAMEL = /^[a-z][a-z0-9_]*[A-Z]\w*$/;
const isCamel = (name: string) => CAMEL.test(name);

/** Reply helper -> position of the value it sends (lib/api-reply.ts and its users). */
const REPLY_ARG: Readonly<Record<string, number>> = {
  ok: 1, created: 1, listReply: 1, pageOf: 1, badRequest: 2, conflict: 2, refuse: 3, fail: 4,
};
/** Calls a reply is built through: a literal in one of these is still part of the reply. */
const BUILDERS = new Set(['map', 'flatMap', 'set', 'push', 'unshift', 'concat', 'reduce', 'json', 'send', 'assign', 'fromEntries']);
const VALIDATORS = new Set(['body', 'query', 'check']);

/** OpenAPI's own camelCase words. */
const OPENAPI_WORDS = new Set([
  'requestBody', 'requestBodies', 'operationId', 'additionalProperties', 'securitySchemes', 'externalDocs',
  'readOnly', 'writeOnly', 'allOf', 'anyOf', 'oneOf', 'minLength', 'maxLength', 'minItems', 'maxItems',
  'uniqueItems', 'minProperties', 'maxProperties', 'multipleOf', 'exclusiveMinimum', 'exclusiveMaximum',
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
 * Whether an object literal is a function's options or a log line, not part of
 * a reply: it is inside an argument of a call that builds no reply. The search
 * stops at the function the literal is written in, unless that function is a
 * builder's callback (`rows.map((r) => ({ ... }))`).
 */
function isOtherCallsArgument(literal: ts.Node): boolean {
  for (let node = literal; node.parent; node = node.parent) {
    const parent = node.parent;
    if (ts.isCallExpression(parent) && parent.expression !== node) {
      const name = calleeName(parent);
      if (!BUILDERS.has(name) && REPLY_ARG[name] === undefined) return true;
    }
    if (ts.isFunctionLike(parent) && !(ts.isCallExpression(parent.parent) && BUILDERS.has(calleeName(parent.parent)))) return false;
  }
  return false;
}

/** Findings for the given route files. `overlay` replaces or adds file contents (absolute path -> source), for tests. */
export function findCamelCaseFields(
  files: string[],
  compilerOptions: ts.CompilerOptions,
  overlay: ReadonlyMap<string, string> = new Map(),
): Finding[] {
  const key = (file: string) => file.replace(/\\/g, '/');
  const texts = new Map([...overlay].map(([file, text]) => [key(file), text]));
  const host = ts.createCompilerHost(compilerOptions);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (file) => texts.has(key(file)) || fileExists.call(host, file);
  host.readFile = (file) => texts.get(key(file)) ?? readFile.call(host, file);
  host.getSourceFile = (file, version, ...rest) => {
    const text = texts.get(key(file));
    return text === undefined ? getSourceFile.call(host, file, version, ...rest) : ts.createSourceFile(file, text, version, true);
  };
  const program = ts.createProgram(files, compilerOptions, host);
  const checker = program.getTypeChecker();

  const found = new Map<string, Finding>();
  function report(kind: Finding['kind'], source: ts.SourceFile, pos: number, name: string): void {
    const line = source.getLineAndCharacterOfPosition(pos).line;
    const [start, end] = [source.getLineStarts()[line], source.getLineStarts()[line + 1] ?? source.text.length];
    if (allowedOn(source.text.slice(start, end)).has(name)) return;
    const file = key(source.fileName).split('/').pop() as string;
    // A property is often both a literal and part of the reply's type: one finding.
    const id = `${file}:${line}:${name}`;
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

    const isRequestPart = (node: ts.Expression): boolean => {
      const inner = unwrap(node);
      if (ts.isIdentifier(inner)) return aliases.has(inner.text);
      return ts.isPropertyAccessExpression(inner)
        && ['body', 'query'].includes(inner.name.text)
        && /^(req|request)$/.test(unwrap(inner.expression).getText(source));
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
      if (ts.isPropertyAccessExpression(node) && isRequestPart(node.expression) && isCamel(node.name.text)) {
        report('request', source, node.name.getStart(source), node.name.text);
      }
      if (ts.isElementAccessExpression(node) && isRequestPart(node.expression)
        && ts.isStringLiteralLike(node.argumentExpression) && isCamel(node.argumentExpression.text)) {
        report('request', source, node.argumentExpression.getStart(source), node.argumentExpression.text);
      }
      if (ts.isCallExpression(node)) {
        const name = calleeName(node);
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
      if (ts.isObjectLiteralExpression(node) && !isOtherCallsArgument(node)) {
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
        // The marker's own words, and the placeholders of a path (/things/{thingId}, `in: path`), are not fields.
        const text = line.replace(/#\s*snake-case-allow.*$/, '')
          .replace(/\/[\w\-./{}]*\{\w+\}[\w\-./{}]*/g, (path) => ' '.repeat(path.length))
          .replace(/\{.*\bin: path\b.*\}/, '');
        for (const word of text.matchAll(/\b[a-z][a-z0-9_]*[A-Z]\w*/g)) {
          if (!OPENAPI_WORDS.has(word[0])) report('openapi', source, pos + word.index, word[0]);
        }
        pos += line.length + 1;
      }
    }
  }
  return [...found.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.name.localeCompare(b.name));
}
