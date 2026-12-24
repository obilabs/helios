/**
 * The HTTP API's field names are snake_case. Areas are converted one at a
 * time; a route file on this list is done and may not drift back.
 *
 * To convert an area: rename its fields, add its route files to CONVERTED,
 * and add tests that send real requests (see reference-data-names.test.ts):
 * helpers/snake-case-check.ts says what this check cannot see.
 */
import { describe, it, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { findCamelCaseFields } from './helpers/snake-case-check.js';

const CONVERTED = [
  // Reference data
  'cost-centers.routes.ts',
  'data-quality.routes.ts',
  'departments.routes.ts',
  'job-titles.routes.ts',
  'labels.routes.ts',
  'locations.routes.ts',
];

const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ROUTES = join(BACKEND, 'src', 'routes');
const config = ts.readConfigFile(join(BACKEND, 'tsconfig.json'), (file) => readFileSync(file, 'utf8'));
const options: ts.CompilerOptions = {
  ...ts.convertCompilerOptionsFromJson(config.config.compilerOptions, BACKEND).options,
  noEmit: true,
};

describe('converted route files use snake_case fields', () => {
  it('no converted file reads or sends a camelCase field', () => {
    const findings = findCamelCaseFields(CONVERTED.map((file) => join(ROUTES, file)), options);
    expect(findings.map((f) => `${f.file}:${f.line} ${f.kind} ${f.name}`)).toEqual([]);
  }, 120_000);
});

describe('the check itself', () => {
  const SAMPLE = `
import { Router } from 'express';
import { body } from 'express-validator';
import { fail, ok, pageOf } from '../lib/api-reply.js';
import { invalid } from '../lib/signature-replies.js';
import { load, rows, logger, other } from './sample-service.js';
const router = Router();
/**
 * @openapi
 * /sample/{sampleId}:
 *   post:
 *     parameters:
 *       - { in: path, name: sampleId, required: true }
 *     description: Body {docField?}.
 *     requestBody: {}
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
  const vendorField = req.body.vendorField; // snake-case-allow vendorField: the vendor's name
  const second = req.body.secondField; // snake-case-allow vendorField: allows only the word it names
  return ok(res, await load());
});
export default router;
`;
  const SERVICE = `
export interface Nested { deepField: string; at: Date }
export async function load(): Promise<{ items: Nested[]; by_name: { [name: string]: { valueField: number } } }> { return null as any; }
export const rows: any[] = [];
export const logger = { info(_m: string, _c: unknown) {} };
export async function other(_o: unknown) {}
`;

  it('finds each kind of camelCase field, and nothing else', () => {
    const file = join(ROUTES, 'sample.routes.ts');
    const findings = findCamelCaseFields([file], options, new Map([
      [file, SAMPLE], [join(ROUTES, 'sample-service.ts'), SERVICE],
    ]));
    expect(findings.map((f) => `${f.kind} ${f.name}`).sort()).toEqual([
      'literal mapField', 'openapi docField',
      'reply deepField', 'reply literalField', 'reply valueField',
      'request aliasField', 'request destructuredField', 'request directField', 'request indexedField',
      'request nestedPath', 'request queryField', 'request renamedField', 'request secondField', 'request validatedField',
      'sql aliasedColumn', 'value invalidField', 'value namedField',
    ]);
  }, 120_000);
});
