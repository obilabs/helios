/**
 * The OpenAPI document, made from the comments in the source files and, for a
 * build, kept in one file (config/swagger.ts says which is used when).
 *
 * Neither way answers with an empty document: both throw instead.
 */
import fs from 'node:fs';
import path from 'node:path';
import swaggerJsdoc from 'swagger-jsdoc';

export interface ApiDocument {
  openapi: string;
  info: { title: string; version: string };
  paths: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];

/** How many operations (a method on a path) a document describes. */
export function operationCount(document: ApiDocument): number {
  return Object.values(document?.paths ?? {})
    .reduce((count, item) => count + METHODS.filter((method) => item?.[method]).length, 0);
}

function notEmpty(document: ApiDocument, from: string): ApiDocument {
  if (operationCount(document) === 0) throw new Error(`The API document made from ${from} has no operations.`);
  return document;
}

/**
 * The files whose comments describe the API, route files from Z to A. The order
 * is part of the result: where two operations get the same assistant tool name
 * (mcp/openapi-converter.ts), the first one is the one that runs.
 */
function documentedFiles(sourceDir: string): string[] {
  const routes = path.join(sourceDir, 'routes');
  return [
    ...fs.readdirSync(routes).filter((name) => name.endsWith('.ts')).sort().reverse().map((name) => path.join(routes, name)),
    path.join(sourceDir, 'middleware', 'transparent-proxy.ts'),
  ];
}

/**
 * The document from the comments under `sourceDir` (the `src` folder). A
 * comment that does not parse throws and names its file; swagger-jsdoc would
 * otherwise leave that operation out and go on.
 */
export function buildApiDocument(definition: swaggerJsdoc.OAS3Definition, sourceDir: string): ApiDocument {
  // swagger-jsdoc reads these as glob patterns, where a backslash is an escape.
  const apis = documentedFiles(sourceDir).map((file) => file.replace(/\\/g, '/'));
  return notEmpty(swaggerJsdoc({ definition, apis, failOnErrors: true }) as ApiDocument, sourceDir);
}

/** The document a build wrote. */
export function readApiDocument(file: string): ApiDocument {
  return notEmpty(JSON.parse(fs.readFileSync(file, 'utf8')) as ApiDocument, file);
}
