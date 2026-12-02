/**
 * Audit action names come from route words, never from ids, addresses or
 * usernames in the URL. The audit log's action filter listed ":id.delete",
 * "PassCheck194750.delete" and an email address (trial, 2026-12-01).
 */
import { jest, describe, it, expect } from '@jest/globals';

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: jest.fn() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { getActionName } = await import('../middleware/audit.middleware.js');

describe('audit action names', () => {
  it('skips a trailing uuid', () => {
    expect(getActionName('DELETE', '/api/v1/signatures/templates/3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b')).toBe('templates.delete');
  });
  it('skips an email address, encoded or not', () => {
    expect(getActionName('DELETE', '/api/v1/google-workspace/groups/passcheck-194750%40example.org')).toBe('groups.delete');
    expect(getActionName('PATCH', '/api/v1/google-workspace/groups/passcheck@example.org')).toBe('groups.update');
  });
  it('skips a username or Google id', () => {
    expect(getActionName('DELETE', '/api/v1/google-workspace/groups/PassCheck194750')).toBe('groups.delete');
  });
  it('keeps a plain trailing route word', () => {
    expect(getActionName('POST', '/api/v1/lifecycle/requests/3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b/approve')).toBe('approve.create');
  });
});
