/**
 * The HTTP API's field names are snake_case. Areas are converted one at a
 * time; a route file in CONVERTED is done and may not drift back.
 *
 * To convert an area: rename its fields, move its route files from NOT_YET to
 * CONVERTED, and add tests that send real requests (see
 * reference-data-names.test.ts): helpers/snake-case-check.ts says what this
 * check cannot see. NOT_YET only gets shorter. A new route file goes straight
 * into CONVERTED.
 */
import { describe, it, expect } from '@jest/globals';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { findCamelCaseFields, undeclaredPlaceholders } from './helpers/snake-case-check.js';

const CONVERTED = [
  // Reference data
  'cost-centers.routes.ts',
  'data-quality.routes.ts',
  'deleted-people.routes.ts',
  'departments.routes.ts',
  'job-titles.routes.ts',
  'labels.routes.ts',
  'locations.routes.ts',
  // Bulk operations
  'bulk-operations.routes.ts',
  // Settings, media, audit and training
  'api-keys.routes.ts',
  'asset-proxy.routes.ts',
  'audit-logs.routes.ts',
  'custom-fields.routes.ts',
  'email-settings.routes.ts',
  'health.routes.ts',
  'media-files.routes.ts',
  'training.routes.ts',
  // Signatures and email tracking
  'signature-assignments.routes.ts',
  'signature-campaigns.routes.ts',
  'signature-sync.routes.ts',
  'signatures.routes.ts',
  'tracking-analytics.routes.ts',
  'tracking.routes.ts',
  // Dashboard, assistant, help and group scenarios
  'ai.routes.ts',
  'dashboard.routes.ts',
  'group-scenarios.routes.ts',
  'help.routes.ts',
  // Security
  'email-security.routes.ts',
  'external-sharing.routes.ts',
  'feature-flags.routes.ts',
  'google-sign-in-settings.routes.ts',
  'initial-passwords.routes.ts',
  'login-activity.routes.ts',
  'security-events.routes.ts',
  'security.routes.ts',
  // Lifecycle
  'lifecycle.routes.ts',
  // People and the signed-in person
  'me.routes.ts',
  'org-chart.routes.ts',
  'people.routes.ts',
  'user-preferences.routes.ts',
  'user.routes.ts',
  // Organization and the setup link
  'auth.routes.ts',
  'organization.routes.ts',
  // Google Workspace, Microsoft 365, modules and licences
  'google-workspace.routes.ts',
  'licenses.routes.ts',
  'microsoft.routes.ts',
  'modules.routes.ts',
  'two-factor-status.ts',
];

const NOT_YET = [
  'access-groups.routes.ts',
  'automation.routes.ts',
  'mcp.routes.ts',
  'mtp.routes.ts',
  'relay.routes.ts',
  'training-contract.routes.ts',
  'workspaces.routes.ts',
];

/** Every exception: file, word, and on how many lines. A new marker fails until it is added here. */
const ALLOWED = {
  // A property of the open extension Helios keeps on a Microsoft 365 account.
  'organization.routes.ts professionalDesignations': 1,
  // Read by the three licence routes from a helper; not a reply.
  'organization.routes.ts organizationId': 1,
  // Waits for the decision whether a state or province is a field or a region in the location tree.
  'locations.routes.ts stateProvince': 5,
  // The page name the app sends in the path, not a field.
  'help.routes.ts orgChart': 1,
  // Google's names for a group's settings, sent to and read from its Groups Settings API as they are.
  'group-scenarios.ts whoCanJoin': 1,
  'group-scenarios.ts whoCanViewMembership': 1,
  'group-scenarios.ts whoCanViewGroup': 1,
  'group-scenarios.ts whoCanDiscoverGroup': 1,
  'group-scenarios.ts allowExternalMembers': 1,
  'group-scenarios.ts whoCanPostMessage': 1,
  'group-scenarios.ts whoCanContactOwner': 1,
  'group-scenarios.ts whoCanModerateMembers': 1,
  'group-scenarios.ts whoCanModerateContent': 1,
  'group-scenarios.ts whoCanAssistContent': 1,
  'group-scenarios.ts allowWebPosting': 1,
  'group-scenarios.ts isArchived': 1,
  'group-scenarios.ts enableCollaborativeInbox': 1,
  'group-scenarios.ts messageModerationLevel': 1,
  'group-scenarios.ts spamModerationLevel': 1,
  'group-scenarios.ts membersCanPostAsTheGroup': 1,
  'group-scenarios.ts defaultSender': 1,
  'group-scenarios.ts replyTo': 1,
  'group-scenarios.ts includeCustomFooter': 1,
  'group-scenarios.ts customFooterText': 1,
  'group-scenarios.ts sendMessageDenyNotification': 1,
  'group-scenarios.ts includeInGlobalAddressList': 1,
};

const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ROUTES = join(BACKEND, 'src', 'routes');
const config = ts.readConfigFile(join(BACKEND, 'tsconfig.json'), (file) => readFileSync(file, 'utf8'));
const options: ts.CompilerOptions = {
  ...ts.convertCompilerOptionsFromJson(config.config.compilerOptions, BACKEND).options,
  noEmit: true,
};

/** Every TypeScript file in a folder and the folders inside it, as `file.ts` or `folder/file.ts`. */
function typeScriptFiles(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replace(/\\/g, '/')).filter((file) => file.endsWith('.ts')).sort();
}

/** What is wrong with the two lists, given the files there are. */
function listProblems(files: string[], converted: string[], notYet: string[]): string[] {
  const listed = [...converted, ...notYet];
  return [
    ...files.filter((f) => !listed.includes(f)).map((f) => `${f} is on neither list`),
    ...listed.filter((f) => !files.includes(f)).map((f) => `${f} does not exist`),
    ...listed.filter((f, i) => listed.indexOf(f) !== i).map((f) => `${f} is listed twice`),
  ];
}

function countAllowed(allowed: Array<{ file: string; name: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { file, name } of allowed) counts[`${file} ${name}`] = (counts[`${file} ${name}`] ?? 0) + 1;
  return counts;
}

describe('converted route files use snake_case fields', () => {
  it('every file in the routes folder is either checked or listed as not converted yet', () => {
    const files = typeScriptFiles(ROUTES);
    expect(files.length).toBeGreaterThan(40);
    expect(listProblems(files, CONVERTED, NOT_YET)).toEqual([]);
  });

  it('no converted file reads or sends a camelCase field, except those in ALLOWED', () => {
    const { findings, allowed } = findCamelCaseFields(CONVERTED.map((file) => join(ROUTES, file)), options);
    expect(findings.map((f) => `${f.file}:${f.line} ${f.kind} ${f.name}`)).toEqual([]);
    expect(countAllowed(allowed)).toEqual(ALLOWED);
  }, 120_000);

  it('every placeholder in a documented path of a converted file is declared as a path parameter', () => {
    const { missing, operations } = undeclaredPlaceholders(CONVERTED.map((file) => join(ROUTES, file)));
    expect(missing).toEqual([]);
    expect(operations).toBeGreaterThan(60);
  });
});

it("the guard on a route's target person reads a placeholder that is in the route's own path", () => {
  // Under any other name the guard finds nobody, and the route refuses everyone.
  const guarded = typeScriptFiles(ROUTES).flatMap((file) =>
    [...readFileSync(join(ROUTES, file), 'utf8').matchAll(/^router\.\w+\('([^']+)'.*?guardTarget\((?:'(\w+)')?/gm)]
      .map(([, path, param = 'userId']) => ({ route: `${file} ${path}`, found: path.split('/').includes(`:${param}`) })));
  expect(guarded.length).toBeGreaterThan(14);
  expect(guarded.filter((g) => !g.found)).toEqual([]);
});

describe('the check itself', () => {
  /** Runs the check on one made-up route file beside the real ones. */
  function check(route: string, service = 'export {};'): { findings: string[]; allowed: string[] } {
    const file = join(ROUTES, 'sample.routes.ts');
    const { findings, allowed } = findCamelCaseFields([file], options, new Map([
      [file, `import type { Request, Response } from 'express';\n${route}`], [join(ROUTES, 'sample-service.ts'), service],
    ]));
    return { findings: findings.map((f) => `${f.kind} ${f.name}`).sort(), allowed: allowed.map((a) => `${a.file} ${a.name}`) };
  }

  it('a file on neither list, on both, or gone is a problem', () => {
    expect(listProblems(['a.ts', 'b.ts'], ['a.ts'], ['b.ts'])).toEqual([]);
    expect(listProblems(['a.ts', 'b.ts'], [], ['b.ts'])).toEqual(['a.ts is on neither list']);
    expect(listProblems(['a.ts'], ['a.ts'], ['a.ts'])).toEqual(['a.ts is listed twice']);
    expect(listProblems(['a.ts'], ['a.ts'], ['c.ts'])).toEqual(['c.ts does not exist']);
  });

  it('lists the route files in folders inside the routes folder too', () => {
    const folder = mkdtempSync(join(tmpdir(), 'routes-'));
    try {
      mkdirSync(join(folder, 'inner', 'deeper'), { recursive: true });
      for (const file of ['top.routes.ts', 'notes.txt', 'inner/one.routes.ts', 'inner/deeper/two.routes.ts']) writeFileSync(join(folder, file), '');
      expect(typeScriptFiles(folder)).toEqual(['inner/deeper/two.routes.ts', 'inner/one.routes.ts', 'top.routes.ts']);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('finds each kind of camelCase field, and nothing else', () => {
    const { findings } = check(`
import { Router } from 'express';
import { body, matchedData } from 'express-validator';
import { fail, ok, pageOf } from '../lib/api-reply.js';
import { invalid } from '../lib/signature-replies.js';
import { load, rows, logger, other, sendWith } from './sample-service.js';
const router = Router();
/**
 * @openapi
 * /sample/{sampleId}:
 *   post:
 *     parameters:
 *       - { in: path, name: sampleId, required: true }
 *     description: Body {docField?}.
 *     requestBody: {}
 *     x-words: [bearerFormat, propertyName, tokenUrl, termsOfService]
 */
router.post('/', body('validatedField').optional(), body(['a.nestedPath']), async (req, res) => {
  const { taken: fine, destructuredField, renamedField: alsoFine, is_active: isActive } = req.body;
  const direct = req.body.directField ?? (req.query as any).queryField ?? req.body['indexedField'];
  const b = req.body || {};
  logger.info('Saved', { logContext: 1, by: b.aliasField });
  other({ optionName: 1 });
  const nodes = new Map<string, any>();
  rows.forEach((r: any) => nodes.set(r.id, { mapField: r.x, is_active: isActive }));
  if (!fine) return invalid(res, 'invalidField', 'Bad');
  if (!direct) return fail(res, 400, 'x', 'Bad', { fields: [{ field: 'namedField', message: 'm' }] });
  if (b.list) return pageOf(res, rows.map((r: any) => ({ literalField: r.x })), { limit: 1, offset: 0 });
  await other(\`SELECT first_name AS "aliasedColumn" FROM people\`);
  return ok(res, await load());
});
router.get('/', async (incoming, outgoing) => {
  const { matchedField } = matchedData(incoming);
  const { body: whole, query: { patternField } } = incoming;
  const out: any = {};
  out.assignedField = whole.wholeField ?? incoming.query.typedRequestField;
  out['assignedKey'] = 1;
  out.is_active = true;
  (incoming as any).requestState = 1;
  outgoing.locals.responseState = 1;
  return sendWith(outgoing, { unknownHelperField: { nestedField: 1 } });
});
export default router;
`, `
export interface Nested { deepField: string; at: Date }
export async function load(): Promise<{ items: Nested[]; by_name: { [name: string]: { valueField: number } } }> { return null as any; }
export const rows: any[] = [];
export const logger = { info(_m: string, _c: unknown) {} };
export async function other(_o: unknown) {}
export function sendWith(_res: unknown, _v: unknown) {}
`);
    expect(findings).toEqual([
      'literal assignedField', 'literal assignedKey', 'literal mapField', 'literal nestedField', 'literal unknownHelperField',
      'openapi docField', 'openapi sampleId', 'openapi sampleId',
      'reply deepField', 'reply literalField', 'reply valueField',
      'request aliasField', 'request destructuredField', 'request directField', 'request indexedField', 'request matchedField',
      'request nestedPath', 'request patternField', 'request queryField', 'request renamedField', 'request typedRequestField',
      'request validatedField', 'request wholeField',
      'sql aliasedColumn', 'value invalidField', 'value namedField',
    ]);
  }, 120_000);

  it('reads the type of what each reply helper sends', () => {
    const calls = [
      'ok(res, sent)', 'created(res, sent)', 'listReply(res, [sent], q)', 'pageOf(res, [sent], q)',
      "badRequest(res, 'm', sent)", "conflict(res, 'm', sent)", "refuse(res, 400, 'm', sent)", "fail(res, 400, 'c', 'm', sent)",
      'res.json(sent)', 'res.status(200).send(sent)',
    ];
    const route = calls.map((call, i) => `
export function handler${i}(res: Response, sent: { sentField${i}: number }) { return ${call}; }`).join('');
    const { findings } = check(`
import { badRequest, conflict, created, fail, listReply, ok, pageOf, refuse } from '../lib/api-reply.js';
const q = { limit: 1, offset: 0 };${route}`);
    expect(findings).toEqual(calls.map((_, i) => `reply sentField${i}`).sort());
  }, 120_000);

  it('reports a key assigned to an untyped object only when the object may be sent', () => {
    const { findings } = check(`
import { ok } from '../lib/api-reply.js';
import { log, wrap, run } from './sample-service.js';
export function handler(_req: Request, res: Response, given: any) {
  const opts: any = {};
  opts.maxRetries = 3;
  run('job', opts);
  const totals: Record<string, number> = {};
  totals.logTotal = 1;
  totals['logOther'] = 2;
  log('Counted', { totals });
  const sent: any = {};
  sent.sentInside = 1;
  log('Sending', sent);
  const wrapped: any = {};
  wrapped.sentWrapped = 1;
  const copied: Record<string, number> = {};
  copied.sentCopy = 1;
  const copy = copied;
  given.setByParameter = 1;
  log('Given', given);
  const nested: any = { rows: {} };
  nested.rows.sentNested = 1;
  return ok(res, { sent, w: wrap(wrapped), copy, rows: nested.rows });
}
export function build() {
  const built: any = {};
  built.returnedField = 1;
  return wrap(built);
}`, `
export function log(_m: string, _c: unknown) {}
export function run(_m: string, _c: unknown) {}
export function wrap(v: any): any { return v; }`);
    expect(findings).toEqual([
      'literal returnedField', 'literal sentCopy', 'literal sentInside', 'literal sentNested', 'literal sentWrapped', 'literal setByParameter',
    ]);
  }, 120_000);

  it('knows the request and the response by their type, and by name only without one', () => {
    const { findings } = check(`
import { send, call, vendorRequest } from './sample-service.js';
interface SignedIn extends Request { body: any; account_id: string }
export async function outside() {
  const request = vendorRequest();
  call(request.body.vendorBody, request.query.vendorQuery);
  const response = await fetch('https://example.test');
  call(response, { optionName: 1 });
}
export function typed(incoming: SignedIn, picked: Pick<Request, 'query'>, out: Pick<Response, 'json'>) {
  send(out, { typedReply: incoming.body.typedBody ?? (picked.query as any).pickedQuery });
}
export function untyped(req: any, res: any) {
  send(res, { untypedReply: req.body.untypedBody });
}`, `
export function send(_res: unknown, _v: unknown) {}
export function call(_a: unknown, _b: unknown) {}
export function vendorRequest(): { body: { vendorBody: number }; query: { vendorQuery: number } } { return null as any; }`);
    expect(findings).toEqual([
      'literal typedReply', 'literal untypedReply', 'request pickedQuery', 'request typedBody', 'request untypedBody',
    ]);
  }, 120_000);

  it('sees a body destructured in an assignment, and not a literal wrapped before it is sent', () => {
    const { findings } = check(`
import { ok } from '../lib/api-reply.js';
import { wrap } from './sample-service.js';
export function handler(req: Request, res: Response) {
  let assignedLater;
  ({ assignedLater } = req.body);
  return ok(res, wrap({ wrappedField: assignedLater }));
}`, 'export function wrap(v: any): any { return v; }');
    expect(findings).toEqual(['literal assignedLater']);
  }, 120_000);

  it('reports a path placeholder, in the route, in its comment and where it is read', () => {
    const { findings } = check(`
import { Router } from 'express';
const router = Router();
/**
 * @openapi
 * /things/{commentId}/parts/{part_id}:
 *   get:
 *     parameters:
 *       - in: path
 *         name: namedId
 *       - { in: path, name: inlineId, required: true }
 */
router.get('/things/:thingId/parts/:part_id', (req, res) => res.json({ id: req.params.readId, part_id: req.params.part_id }));
router.delete(['/one/:firstId', '/two/:second_id'], (_req, res) => res.json({}));
new Map<string, string>().get('not a path :colonWord');
export default router;`);
    expect(findings).toEqual([
      'openapi commentId', 'openapi inlineId', 'openapi namedId', 'path firstId', 'path readId', 'path thingId',
    ]);
  }, 120_000);

  it('reports a documented placeholder without its path parameter, and a comment it cannot read', () => {
    const folder = mkdtempSync(join(tmpdir(), 'routes-'));
    const file = join(folder, 'sample.routes.ts');
    const documented = (...lines: string[]) => writeFileSync(file, ['/**', ' * @openapi', ...lines.map((line) => ` * ${line}`), ' */'].join('\n'));
    try {
      documented(
        '/things/{thing_id}/parts/{part_id}:',
        '  get:',
        '    parameters:',
        '      - { in: path, name: thing_id, required: true }',
        '      - in: query',
        '        name: part_id',
        '  delete:',
        '    summary: Delete a part',
        '/whole/{id}:',
        '  parameters:',
        '    - in: path',
        '      name: id',
        '  get:',
        '    summary: Declared on the path',
        '/plain:',
        '  post:',
        '    summary: No placeholder',
      );
      expect(undeclaredPlaceholders([file])).toEqual({
        missing: [
          'sample.routes.ts: GET /things/{thing_id}/parts/{part_id} {part_id}',
          'sample.routes.ts: DELETE /things/{thing_id}/parts/{part_id} {thing_id}',
          'sample.routes.ts: DELETE /things/{thing_id}/parts/{part_id} {part_id}',
        ],
        operations: 4,
      });
      documented('/things/{id}:', '  get:', '    summary: One', '    summary: Two');
      expect(() => undeclaredPlaceholders([file])).toThrow();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('reports a key of an object handed to a function of the same file, or turned into text', () => {
    const { findings } = check(`
import { wrap } from './sample-service.js';
export function handler(_req: Request, res: Response) {
  const reply = (value: unknown) => res.json(value);
  const local: any = {};
  local.sentByLocal = 1;
  reply(local);
  const plain: any = {};
  plain.sentAsText = 1;
  const text = JSON.stringify(plain);
  res.send(text);
  const options: any = {};
  options.maxRetries = 1;
  wrap(options);
}`, 'export function wrap(v: any): any { return v; }');
    expect(findings).toEqual(['literal sentAsText', 'literal sentByLocal']);
  }, 120_000);

  it('a marker allows only the word it names, needs a reason, and is reported', () => {
    const { findings, allowed } = check(`
export function handler(req: Request) {
  const vendorField = req.body.vendorField; // snake-case-allow vendorField: the vendor's name
  const second = req.body.secondField; // snake-case-allow vendorField: allows only the word it names
  const third = req.body.thirdField; // snake-case-allow thirdField:
  const fourth = req.body.fourthField; // snake-case-allow fourthField
  return [vendorField, second, third, fourth];
}`);
    expect(findings).toEqual(['request fourthField', 'request secondField', 'request thirdField']);
    expect(allowed).toEqual(['sample.routes.ts vendorField']);
    expect(countAllowed([{ file: 'a.ts', name: 'x' }, { file: 'a.ts', name: 'x' }])).toEqual({ 'a.ts x': 2 });
  }, 120_000);
});
