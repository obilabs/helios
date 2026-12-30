import type { NextFunction, Request, Response } from 'express';
import { swaggerSpec } from '../config/swagger.js';
import { refuse } from '../lib/api-reply.js';

/** The reply when this build has no usable API document (config/swagger.ts). */
export const apiDocumentMissing = (res: Response): Response =>
  refuse(res, 503, 'The API document is missing from this Helios build. The backend log says why.');

/**
 * 503 for a route that cannot answer without the API document: the API
 * reference and the assistant tools. An empty list would read as "this Helios
 * has no tools". Put it after the permission guard.
 */
export function requireApiDocument(_req: Request, res: Response, next: NextFunction): void {
  if (swaggerSpec) return next();
  apiDocumentMissing(res);
}
