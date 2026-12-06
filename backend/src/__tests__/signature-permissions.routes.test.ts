/**
 * Signature permission routes: what a failure tells the browser.
 *
 * When the service throws, the error's own text (which can be the database's)
 * goes to the server log. The response carries a plain message and nothing
 * from the error.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

const ORG_ID = 'org-1';
const DB_TEXT = 'column "is_active" does not exist';

const service = {
  getUserPermission: jest.fn<(...args: any[]) => Promise<any>>(),
  getOrganizationPermissions: jest.fn<(...args: any[]) => Promise<any>>(),
  getPermissionStats: jest.fn<(...args: any[]) => Promise<any>>(),
  grantPermission: jest.fn<(...args: any[]) => Promise<any>>(),
  revokePermission: jest.fn<(...args: any[]) => Promise<any>>(),
  bulkGrantPermissions: jest.fn<(...args: any[]) => Promise<any>>(),
  getAuditLog: jest.fn<(...args: any[]) => Promise<any>>(),
};
const logError = jest.fn<(message: string, meta?: Record<string, unknown>) => void>();

jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: logError },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  requireAuth: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', email: 'admin@corp.test', role: 'admin', organizationId: ORG_ID };
    next();
  },
  requireAdmin: (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../services/signature-permissions.service.js', () => ({
  signaturePermissionsService: service,
}));

const { default: router } = await import('../routes/signature-permissions.routes.js');

let app: Express;
beforeEach(() => {
  logError.mockReset();
  for (const fn of Object.values(service)) {
    fn.mockReset().mockRejectedValue(new Error(DB_TEXT));
  }
  app = express();
  app.use(express.json());
  app.use('/permissions', router);
});

const FAILURES: Array<[string, () => request.Test, string]> = [
  ['GET /me', () => request(app).get('/permissions/me'), 'Failed to get permission'],
  ['GET /', () => request(app).get('/permissions'), 'Failed to get permissions'],
  ['GET /stats', () => request(app).get('/permissions/stats'), 'Failed to get permission stats'],
  ['GET /users/:userId', () => request(app).get('/permissions/users/u1'), 'Failed to get user permission'],
  [
    'POST /',
    () => request(app).post('/permissions').send({ userId: 'u1', permissionLevel: 'designer' }),
    'Failed to grant permission',
  ],
  [
    'PUT /users/:userId',
    () => request(app).put('/permissions/users/u1').send({ permissionLevel: 'designer' }),
    'Failed to update permission',
  ],
  ['DELETE /users/:userId', () => request(app).delete('/permissions/users/u1'), 'Failed to revoke permission'],
  [
    'POST /bulk',
    () => request(app).post('/permissions/bulk').send({ permissions: [{ userId: 'u1', permissionLevel: 'designer' }] }),
    'Failed to bulk grant permissions',
  ],
  ['GET /audit', () => request(app).get('/permissions/audit'), 'Failed to get audit log'],
];

describe('when the service fails', () => {
  it.each(FAILURES)('%s answers 500 with a plain message and logs the detail', async (_name, send, message) => {
    const res = await send();

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ success: false, error: { code: 'INTERNAL_ERROR', message } });
    expect(JSON.stringify(res.body)).not.toContain(DB_TEXT);

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(message, expect.objectContaining({ error: DB_TEXT }));
  });
});

describe('answers that are not server failures keep their shape', () => {
  it('404 for a person who is not in the organisation, without an error log', async () => {
    service.grantPermission.mockRejectedValue(new Error('User not found in organization'));

    const res = await request(app).put('/permissions/users/u1').send({ permissionLevel: 'designer' });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, error: 'User not found in organization' });
    expect(logError).not.toHaveBeenCalled();
  });

  it('400 for a level that does not exist', async () => {
    const res = await request(app).put('/permissions/users/u1').send({ permissionLevel: 'owner' });

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    expect(service.grantPermission).not.toHaveBeenCalled();
  });

  it('200 with the list', async () => {
    service.getOrganizationPermissions.mockResolvedValue([{ userId: 'u1' }]);

    const res = await request(app).get('/permissions?includeInactive=true&permissionLevel=designer');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: [{ userId: 'u1' }] });
    expect(service.getOrganizationPermissions).toHaveBeenCalledWith(ORG_ID, {
      includeInactive: true,
      permissionLevel: 'designer',
    });
  });
});
