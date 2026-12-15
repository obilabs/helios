/**
 * The audit view keeps "partial" as its own result.
 *
 * An earlier view folded partial into success, so the Audit log page listed
 * a run with failed steps as Success. This reads the schema
 * (database/init.sql): the view must not map partial to success, must map
 * blocked to denied, and must keep the columns the page's queries read.
 */
import { describe, it, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const init = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'database', 'init.sql'),
  'utf8',
);

/** The CREATE VIEW statement itself, up to the next statement. */
const view = (() => {
  const start = init.search(/CREATE VIEW public\.audit_logs_unified\b/);
  return start < 0 ? '' : init.slice(start, init.indexOf(';', start));
})();

/** The view's column names, from the first SELECT. */
const columns = (): string[] => {
  const first = view.match(/SELECT([\s\S]*?)FROM public\.activity_logs/i);
  return first
    ? first[1].split(',').map((c) => c.trim().replace(/^activity_logs\./, '')).filter(Boolean)
    : [];
};

describe('audit_logs_unified', () => {
  it('is defined in the schema', () => {
    expect(view).not.toBe('');
  });

  it('does not turn partial into success, and shows blocked as denied', () => {
    expect(view).not.toMatch(/WHEN 'partial'/);
    expect(view).toMatch(/WHEN 'blocked'::text THEN 'denied'/);
  });

  it('keeps the columns the Audit log page reads, in order', () => {
    expect(columns()).toEqual([
      'id', 'organization_id', 'user_id', 'actor_id', 'action', 'resource_type', 'resource_id',
      'description', 'metadata', 'ip_address', 'user_agent', 'created_at', 'actor_type',
      'api_key_id', 'api_key_name', 'vendor_name', 'vendor_technician_name',
      'vendor_technician_email', 'ticket_reference', 'service_name', 'service_owner', 'result',
    ]);
  });
});
