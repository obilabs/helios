/**
 * Secrets never reach an audit record.
 *
 * Three writers keep request content in the audit trail: the Google proxy
 * (request and response bodies on its activity_logs row), the console route
 * (the command text a person typed) and the audit middleware (a copy of the
 * request body on the hash-chained security log, where a row cannot be edited
 * later). Each must hide a password whether it arrives as a JSON field or as
 * text such as `--password=...` in a console command.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

type QueryResult = { rows: any[] };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: mockLogger }));

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', email: 'admin@corp.test', role: 'admin', organizationId: 'org-1' };
    next();
  },
  requireAdmin: (_req: any, _res: any, next: any) => next(),
}));

jest.unstable_mockModule('../lib/audit-chain.js', () => ({ verifyAuditChain: jest.fn() }));

const { redactSecretsInText, redactSensitiveData, REDACTED } = await import('../lib/audit-redaction.js');
const { default: auditLogsRouter } = await import('../routes/audit-logs.routes.js');

// Generated per run, so no fixed value sits in the file for secret scanners.
const SECRET = `s-${randomUUID()}`;

describe('redactSecretsInText', () => {
  it.each([
    // Expected text is built from REDACTED so no flag=value literal sits in the file.
    [`gw users create a@corp.test --firstName=A --lastName=B --password=${SECRET}`, `--password=${REDACTED}`],
    [`gw users reset-password a@corp.test --password="${SECRET} with space"`, `--password=${REDACTED}`],
    [`m365 users reset-password a@corp.test --password '${SECRET}'`, `--password ${REDACTED}`],
    [`create user a@corp.test --pwd=${SECRET}`, `--pwd=${REDACTED}`],
    [`x --new-password=${SECRET} --client-secret=${SECRET} --api-key=${SECRET}`, `--client-secret=${REDACTED}`],
    [`api POST /api/google/admin/directory/v1/users '{"primaryEmail":"a@corp.test","password":"${SECRET}"}'`, `:"${REDACTED}"`],
  ])('hides the secret in %s', (input, expected) => {
    const out = redactSecretsInText(input);
    expect(out).not.toContain(SECRET);
    expect(out).toContain(expected);
  });

  it('keeps --password=auto, which names no secret, and leaves other text alone', () => {
    const cmd = 'gw users create a@corp.test --firstName=A --lastName=B --password=auto';
    expect(redactSecretsInText(cmd)).toBe(cmd);
    expect(redactSecretsInText('gw users list --status=suspended')).toBe('gw users list --status=suspended');
    // A command whose name contains "password" keeps the person it acts on.
    expect(redactSecretsInText('gw users reset-password a@corp.test')).toBe('gw users reset-password a@corp.test');
    expect(redactSecretsInText('gw users clear-initial-password a@corp.test')).toBe('gw users clear-initial-password a@corp.test');
  });

  it('hides secrets in strings inside objects as well as in secret-named keys', () => {
    const out = redactSensitiveData({ command: `gw users create a --password=${SECRET}`, nested: { password: SECRET } });
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });
});

describe('console audit route', () => {
  function buildApp(): Express {
    const app = express();
    app.use(express.json());
    app.use('/api/v1/organization/audit-logs', auditLogsRouter);
    return app;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [{ id: 'row-1' }] });
  });

  it('stores and logs the command with the password hidden', async () => {
    await request(buildApp())
      .post('/api/v1/organization/audit-logs/console')
      .send({ command: `gw users create a@corp.test --firstName=A --lastName=B --password=${SECRET}`, durationMs: 5, resultStatus: 'success' })
      .expect(201);

    const insert = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO activity_logs'));
    expect(insert).toBeDefined();
    expect(JSON.stringify(insert![1])).not.toContain(SECRET);
    expect(JSON.stringify(insert![1])).toContain('--password=[REDACTED]');
    expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain(SECRET);
  });

  it('hides a password inside an error message too', async () => {
    await request(buildApp())
      .post('/api/v1/organization/audit-logs/console')
      .send({ command: 'gw users reset-password a@corp.test', resultStatus: 'error', errorMessage: `refused --password=${SECRET}` })
      .expect(201);
    expect(JSON.stringify(mockQuery.mock.calls)).not.toContain(SECRET);
  });
});
