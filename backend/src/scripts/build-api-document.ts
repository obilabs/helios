/**
 * Writes the API document of this source to dist/openapi.json, the file the
 * built backend serves (config/swagger.ts). `npm run build` runs it, so a
 * comment that does not parse, or a document without operations, stops the
 * build and no image is made from it.
 *
 *   npx tsx src/scripts/build-api-document.ts
 */
import fs from 'node:fs';
import { API_DOCUMENT_FILE, swaggerSpec } from '../config/swagger.js';
import { operationCount } from '../lib/api-document.js';

fs.writeFileSync(API_DOCUMENT_FILE, JSON.stringify(swaggerSpec));
console.log(`API document: ${operationCount(swaggerSpec!)} operations`);
