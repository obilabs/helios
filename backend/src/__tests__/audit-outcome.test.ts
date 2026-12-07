/**
 * What outcome a request is recorded with, and who it names.
 *
 * Some routes answer 2xx with `success: false` in the body. A lifecycle run
 * answers 207 when it did not go cleanly, including a run the server refused
 * before its first step; recording that as "success" made the audit log say an
 * offboarding happened when nothing did. The row for such a request also named
 * nobody a person could search for.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { auditMiddleware, auditOutcome, enrichAuditLog } = await import('../middleware/audit.middleware.js');

describe('auditOutcome', () => {
  it('a plain 2xx answer is a success', () => {
    expect(auditOutcome(200, { success: true, data: {} })).toEqual({ outcome: 'success', errorMessage: null });
    expect(auditOutcome(201, null)).toEqual({ outcome: 'success', errorMessage: null });
    expect(auditOutcome(204, undefined)).toEqual({ outcome: 'success', errorMessage: null });
  });

  it('a run refused before its first step is a failure, with the reason', () => {
    const reason = 'pat@example.com has no reporting manager, but the template sends calendar transfer to the manager.';
    expect(
      auditOutcome(207, { success: false, data: { stepsCompleted: [], stepsFailed: [], stepsSkipped: [] }, errors: [reason] })
    ).toEqual({ outcome: 'failure', errorMessage: reason });
  });

  it('a run where some steps completed and some failed is partial', () => {
    expect(
      auditOutcome(207, {
        success: false,
        data: { stepsCompleted: ['suspend_account'], stepsFailed: ['transfer_drive'], stepsSkipped: [] },
        errors: ['Drive transfer failed', 'Calendar transfer failed'],
      })
    ).toEqual({ outcome: 'partial', errorMessage: 'Drive transfer failed; Calendar transfer failed' });
  });

  it('success: false with a plain error string keeps the string', () => {
    expect(auditOutcome(200, { success: false, error: 'Nothing to do' })).toEqual({
      outcome: 'failure',
      errorMessage: 'Nothing to do',
    });
  });

  it('an HTTP error is a failure, as before', () => {
    expect(auditOutcome(400, { success: false, error: 'User ID is required' })).toEqual({
      outcome: 'failure',
      errorMessage: null,
    });
    expect(auditOutcome(500, { error: { message: 'boom' } })).toEqual({ outcome: 'failure', errorMessage: 'boom' });
  });

  it('a body that is not an object does not change a 2xx', () => {
    expect(auditOutcome(200, 'ok')).toEqual({ outcome: 'success', errorMessage: null });
    expect(auditOutcome(200, [])).toEqual({ outcome: 'success', errorMessage: null });
  });
});

describe('the recorded row', () => {
  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [] });
  });

  /** Run one request through the middleware and return the INSERT's values. */
  async function record(status: number, body: unknown, enrich?: (req: any) => void) {
    const handlers: Record<string, () => Promise<void>> = {};
    const req: any = {
      method: 'POST',
      originalUrl: '/api/v1/lifecycle/offboard',
      path: '/lifecycle/offboard',
      params: {},
      body: { userId: '6f1c3a52-6a1e-4f0e-9c59-0d1f3a2b4c5d', templateId: 't1' },
      headers: {},
      get: (): undefined => undefined,
      ip: '127.0.0.1',
      socket: {},
      user: { userId: 'a0000000-0000-4000-8000-000000000001', email: 'admin@example.com', organizationId: 'o1' },
    };
    const res: any = {
      statusCode: 200,
      getHeader: (): undefined => undefined,
      on: (event: string, fn: () => Promise<void>) => { handlers[event] = fn; },
      end: () => res,
    };
    await auditMiddleware(req, res, () => undefined);
    if (enrich) enrich(req);
    res.statusCode = status;
    res.end(JSON.stringify(body));
    await handlers.finish();
    const insert = query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO security_audit_logs'));
    expect(insert).toBeDefined();
    return insert![1] as any[];
  }

  it('records a refused run as a failure that names the person', async () => {
    const reason = 'pat@example.com has no reporting manager, but the template sends calendar transfer to the manager.';
    const values = await record(
      207,
      { success: false, data: { stepsCompleted: [], stepsFailed: [], stepsSkipped: [] }, errors: [reason] },
      (req) => enrichAuditLog(req, { targetIdentifier: 'pat@example.com' })
    );
    // $8 target_identifier, $10 outcome, $11 error_message, $15 changes_after
    expect(values[7]).toBe('pat@example.com');
    expect(values[9]).toBe('failure');
    expect(values[10]).toBe(reason);
    expect(JSON.parse(values[14]).target).toBe('pat@example.com');
    expect(JSON.parse(values[14]).response_status).toBe(207);
  });

  it('records a clean run as a success and leaves the identifier empty when the route gave none', async () => {
    const values = await record(200, { success: true, data: { stepsCompleted: ['suspend_account'], stepsFailed: [], stepsSkipped: [] } });
    expect(values[7]).toBeNull();
    expect(values[9]).toBe('success');
    expect(values[10]).toBeNull();
    expect(JSON.parse(values[14])).not.toHaveProperty('target');
  });
});
