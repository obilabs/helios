/**
 * The API document (config/swagger.ts, lib/api-document.ts): the same whatever
 * the working directory, never empty without a word, and 503 rather than an
 * empty answer from the routes that need it.
 *
 * That a build and the image serve the same document as the source is checked
 * by scripts/check-api-document.mjs, which CI runs on both.
 */
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { buildApiDocument, operationCount, readApiDocument } from '../lib/api-document.js';

const definition = { openapi: '3.0.0', info: { title: 'Test', version: '1' } };
let dir: string;

/** A source folder with one route file and an empty proxy file. */
function sourceWith(name: string, routeFile: string): string {
  const root = path.join(dir, name);
  fs.mkdirSync(path.join(root, 'routes'), { recursive: true });
  fs.mkdirSync(path.join(root, 'middleware'), { recursive: true });
  fs.writeFileSync(path.join(root, 'middleware', 'transparent-proxy.ts'), '');
  fs.writeFileSync(path.join(root, 'routes', 'things.routes.ts'), routeFile);
  return root;
}
const documented = (responses: string) =>
  `/**\n * @openapi\n * /things:\n *   get:\n *     summary: List things\n *     responses:\n${responses} */\n`;

beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-document-test-')); });
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('the API document from source', () => {
  it('describes the API from any working directory', async () => {
    const before = process.cwd();
    process.chdir(dir);
    try {
      const { swaggerSpec } = await import('../config/swagger.js');
      expect(operationCount(swaggerSpec!)).toBeGreaterThan(300);
    } finally {
      process.chdir(before);
    }
  });

  it('reads the comments of the route files', () => {
    const document = buildApiDocument(definition, sourceWith('good', documented(' *       200: { description: Things }\n')));
    expect(operationCount(document)).toBe(1);
    expect(document.paths['/things']).toHaveProperty('get.summary', 'List things');
  });

  it('refuses a comment that does not parse, naming the file, instead of leaving the operation out', () => {
    const source = sourceWith('repeated', documented(' *       400: { description: One }\n *       400: { description: Two }\n'));
    expect(() => buildApiDocument(definition, source)).toThrow(/things\.routes\.ts[\s\S]*"400" is repeated/);
  });

  it('refuses a document without operations', () => {
    expect(() => buildApiDocument(definition, sourceWith('none', 'export {};\n'))).toThrow(/no operations/);
  });
});

describe('the API document of a build', () => {
  it.each([
    ['missing', null, /ENOENT/],
    ['cut short', '{"paths":', /JSON/],
    ['without operations', '{"openapi":"3.0.0","paths":{}}', /no operations/],
  ])('refuses a file that is %s', (name, content, message) => {
    const file = path.join(dir, `${name}.json`);
    if (content !== null) fs.writeFileSync(file, content);
    expect(() => readApiDocument(file)).toThrow(message);
  });
});

describe('a build without its API document', () => {
  it('answers 503 on the assistant tools, after the permission check, and still lists the resources', async () => {
    jest.resetModules();
    jest.unstable_mockModule('../config/swagger.js', () => ({ swaggerSpec: null as unknown }));
    // The permission guard, reduced to a header: what matters here is the order.
    jest.unstable_mockModule('../middleware/require-permission.js', () => ({
      requirePermission: () => (req: express.Request, res: express.Response, next: express.NextFunction) =>
        (req.headers['x-allowed'] ? next() : res.status(403).json({ error: { code: 'forbidden', message: 'No.' } })),
    }));
    jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: jest.fn() }));
    jest.unstable_mockModule('../lib/in-process-request.js', () => ({ callApiAsCaller: jest.fn() }));
    const { default: mcpRoutes } = await import('../routes/mcp.routes.js');
    const app = express().use(express.json()).use('/mcp', mcpRoutes);
    const schema = `/mcp/resources/${encodeURIComponent('helios://api-schema')}`;

    for (const [method, url] of [['get', '/mcp/info'], ['get', '/mcp/tools'], ['post', '/mcp/tools/helios_list_things'], ['get', schema]] as const) {
      expect((await request(app)[method](url)).status).toBe(403);
      const reply = await request(app)[method](url).set('x-allowed', '1');
      expect([url, reply.status, reply.body.error?.code]).toEqual([url, 503, 'unavailable']);
    }
    expect((await request(app).get('/mcp/resources').set('x-allowed', '1')).status).toBe(200);
  });
});
