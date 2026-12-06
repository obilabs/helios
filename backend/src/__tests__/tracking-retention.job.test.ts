/**
 * The signature tracking retention job.
 *
 * signature_tracking_events has no organization_id: an event belongs to the
 * organisation of the person whose signature was opened. The job used to
 * select events by a column the table does not have, so every run failed and
 * nothing was ever removed.
 *
 * The database is replaced with a recorder here, and a recorder accepts any
 * text, so the SQL checks below are checks on text. The proof that the
 * statements run and remove the right rows is
 * backend/database/tests/tracking-retention.integration.test.sql, which CI
 * runs against Postgres. The last test ties the two together.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const query = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>>();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { triggerTrackingRetention, getRetentionStatus } = await import('../jobs/tracking-retention.job.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const INTEGRATION_TEST = join(HERE, '..', '..', 'database', 'tests', 'tracking-retention.integration.test.sql');

const ORG = 'org-1';
const NOW = new Date('2026-12-06T12:00:00.000Z');

/** The cut-off for a retention period, by the calendar arithmetic the job uses. */
const daysAgo = (days: number) => {
  const cutoff = new Date(NOW);
  cutoff.setDate(cutoff.getDate() - days);
  return cutoff.toISOString();
};

const flat = (sql: string) => sql.replace(/\s+/g, ' ').trim();
const sent = () => query.mock.calls.map(([text]) => flat(text));
const callsStarting = (prefix: string) => query.mock.calls.filter(([text]) => flat(text).startsWith(prefix));

/** Answer each statement the job sends. `deleted` is the row count of each purge batch in turn. */
function database({ setting, deleted = [0], pending = 0 }: { setting?: string; deleted?: number[]; pending?: number }) {
  const batches = [...deleted];
  query.mockReset().mockImplementation(async (text: string) => {
    const sql = flat(text);
    if (sql.startsWith('SELECT id, name FROM organizations')) {
      return { rows: [{ id: ORG, name: 'Example Org' }], rowCount: 1 };
    }
    if (sql.startsWith('SELECT value FROM organization_settings')) {
      return setting === undefined ? { rows: [], rowCount: 0 } : { rows: [{ value: setting }], rowCount: 1 };
    }
    if (sql.startsWith('DELETE FROM signature_tracking_events')) {
      return { rows: [], rowCount: batches.shift() ?? 0 };
    }
    if (sql.startsWith('SELECT COUNT(*)')) {
      return { rows: [{ count: pending }], rowCount: 1 };
    }
    throw new Error(`unexpected statement: ${sql}`);
  });
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ['setTimeout', 'setInterval', 'setImmediate', 'nextTick'] });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('which events the job removes', () => {
  it('finds an organisation\'s events through the person, not through a column the table lacks', async () => {
    database({});
    await triggerTrackingRetention(ORG);
    const [[purge]] = callsStarting('DELETE FROM signature_tracking_events');
    const sql = flat(purge);

    expect(sql).toContain('JOIN organization_users ou ON ou.id = ste.user_id');
    expect(sql).toContain('WHERE ou.organization_id = $1');
    // signature_tracking_events has no organization_id.
    expect(sql).not.toMatch(/(?<![.\w])organization_id\b/);
    expect(sql).not.toMatch(/\bste\.organization_id\b/);
  });

  it('counts the events waiting to be removed the same way', async () => {
    database({ pending: 7 });
    const status = await getRetentionStatus();
    const [[count, params]] = callsStarting('SELECT COUNT(*)');
    const sql = flat(count);

    expect(sql).toContain('JOIN organization_users ou ON ou.id = ste.user_id');
    expect(sql).not.toMatch(/(?<![.\w])organization_id\b/);
    expect(params).toEqual([ORG, daysAgo(90)]);
    expect(status.organizations).toEqual([{ id: ORG, name: 'Example Org', retentionDays: 90, pendingPurge: 7 }]);
  });
});

describe('the retention setting', () => {
  it('keeps 90 days when no setting is saved', async () => {
    database({});
    const result = await triggerTrackingRetention(ORG);
    const [[, params]] = callsStarting('DELETE FROM signature_tracking_events');

    expect(params).toEqual([ORG, daysAgo(90), 1000]);
    expect(result).toMatchObject({ organizationId: ORG, retentionDays: 90, deletedCount: 0 });
  });

  it('keeps the number of days an admin saved', async () => {
    database({ setting: '30', deleted: [12] });
    const result = await triggerTrackingRetention(ORG);
    const [[, params]] = callsStarting('DELETE FROM signature_tracking_events');

    expect(params).toEqual([ORG, daysAgo(30), 1000]);
    expect(result).toMatchObject({ retentionDays: 30, deletedCount: 12 });
  });

  it.each(['3', '4000', 'soon'])('falls back to 90 days for a saved value of %s', async (setting) => {
    database({ setting });
    const result = await triggerTrackingRetention(ORG);
    expect(result).toMatchObject({ retentionDays: 90 });
  });
});

describe('batches', () => {
  it('keeps removing until a batch comes back short, and reports the total', async () => {
    database({ deleted: [1000, 1000, 40] });
    const result = await triggerTrackingRetention(ORG);

    expect(callsStarting('DELETE FROM signature_tracking_events')).toHaveLength(3);
    expect(result).toMatchObject({ deletedCount: 2040 });
  });

  it('reports each organisation when run for all of them', async () => {
    database({ deleted: [5] });
    const result = await triggerTrackingRetention();

    expect(result).toEqual({
      totalOrganizations: 1,
      totalDeleted: 5,
      results: [{ organizationId: ORG, organizationName: 'Example Org', retentionDays: 90, deletedCount: 5 }],
    });
  });
});

describe('every statement is one CI runs against Postgres', () => {
  it('is in tracking-retention.integration.test.sql word for word', async () => {
    database({});
    await triggerTrackingRetention(ORG);
    await triggerTrackingRetention();
    await getRetentionStatus();

    const statements = [...new Set(sent())];
    // every organisation, one organisation, the setting, a purge batch, the pending count
    expect(statements).toHaveLength(5);

    const integrationTest = flat(readFileSync(INTEGRATION_TEST, 'utf8'));
    const missing = statements.filter((sql) => !integrationTest.includes(`AS ${sql};`));
    expect(missing).toEqual([]);
  });
});
