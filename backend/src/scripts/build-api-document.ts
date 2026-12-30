/**
 * Writes the API document of this source to dist/openapi.json, the file the
 * built backend serves (config/swagger.ts). `npm run build` runs it, so a
 * comment that does not parse, a document without operations, or assistant
 * tools without a name of their own stop the build and no image is made from it.
 *
 *   npx tsx src/scripts/build-api-document.ts
 */
import fs from 'node:fs';
import { API_DOCUMENT_FILE, swaggerSpec } from '../config/swagger.js';
import { operationCount } from '../lib/api-document.js';
import { toolNameProblems, type OpenApiSpec } from '../mcp/openapi-converter.js';

const problems = toolNameProblems(swaggerSpec as unknown as OpenApiSpec);
if (problems.length > 0) throw new Error(`The assistant tools need other names:\n${problems.join('\n')}`);

fs.writeFileSync(API_DOCUMENT_FILE, JSON.stringify(swaggerSpec));
console.log(`API document: ${operationCount(swaggerSpec!)} operations`);
