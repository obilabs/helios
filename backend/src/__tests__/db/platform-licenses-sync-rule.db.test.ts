/**
 * `platform_licenses` is filled by sync only, enforced by the database
 * (platform_licenses_sync_rule() in init.sql), and the Microsoft 365 sync
 * keeps it equal to what the tenant reports. Real database (CI "Seed Schema
 * Contract" job); skipped unless HELIOS_DB_TESTS=1 and DB_* name that
 * database.
 *
 * A sync names itself for one transaction with
 * `SET LOCAL helios.sync_source = '<integration>'`; with nothing set the
 * writer is `manual`.
 *
 *   - outside a sync, an insert, update or delete is refused;
 *   - a sync adds only rows of its own source, and changes or removes only
 *     its own rows (Google's sync cannot touch a Microsoft row);
 *   - source and organization never change; a writer name that is not an integration name is refused;
 *   - the Microsoft sync stores the tenant's SKUs with the seat fields, and a
 *     SKU the tenant dropped is removed on the next sync; another source's and
 *     another organization's rows stay; a Graph failure changes nothing;
 *   - the routes answer the rows in the table's own field names.
 */
import { jest, describe, it, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const orgA = randomUUID();
const orgB = randomUUID();
const tag = orgA.slice(0, 8);

const session = (req: any, _res: any, next: any) => {
  req.user = { userId: randomUUID(), organizationId: orgA, role: 'user', permissions: ['platform_licenses:read'] };
  next();
};
jest.unstable_mockModule('../../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session }));

const { db } = await import('../../database/connection.js');
const { asLicenseSync } = await import('../../lib/platform-licenses.js');
const { microsoftGraphService } = await import('../../services/microsoft-graph.service.js');
const { microsoftSyncService } = await import('../../services/microsoft-sync.service.js');
const { default: licenseRoutes } = await import('../../routes/licenses.routes.js');
const { default: msRoutes } = await import('../../routes/microsoft.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization/licenses', licenseRoutes);
  a.use('/api/v1/microsoft', msRoutes);
  return a;
}

const INSERT = `INSERT INTO platform_licenses (organization_id, source, external_id, name, seat_count, seats_assigned, last_synced_at)
                VALUES ($1, $2, $3, $4, 10, 1, now()) RETURNING id`;
const REFUSED = { code: '42501' }; // insufficient_privilege

/** Run `sql` in one transaction as `writer` ('' = no sync named). */
async function as(writer: string, sql: string, params: unknown[] = []): Promise<any> {
  return db.inTransaction(async () => {
    await db.query(`SELECT set_config('helios.sync_source', $1, true)`, [writer]);
    return db.query(sql, params);
  });
}

const rowsOf = async (org: string) =>
  (await db.query(
    `SELECT source, external_id, name, sku_code, seat_count, seats_assigned, seats_available
       FROM platform_licenses WHERE organization_id = $1 ORDER BY source, external_id`,
    [org],
  )).rows;

/** A Graph subscribedSku. */
const sku = (n: number, enabled: number, consumed: number) => ({
  skuId: `sku-${n}-${tag}`,
  skuPartNumber: n === 1 ? 'ENTERPRISEPACK' : `PART_${n}_${tag}`,
  consumedUnits: consumed, // vocabulary-allow: Microsoft Graph subscribedSku field
  prepaidUnits: { enabled, suspended: 0, warning: 0 },
  servicePlans: [{ servicePlanName: 'EXCHANGE_S_ENTERPRISE' }],
});

let microsoftRow = '';
let googleRow = '';

run('platform_licenses: filled by sync only (real database)', () => {
  beforeAll(async () => {
    for (const [id, name] of [[orgA, `Licences A ${tag}`], [orgB, `Licences B ${tag}`]]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
    }
    microsoftRow = (await as('microsoft_365', INSERT, [orgA, 'microsoft_365', `ms-seed-${tag}`, 'Seeded Microsoft'])).rows[0].id;
    googleRow = (await as('google_workspace', INSERT, [orgA, 'google_workspace', `Google-Apps/1010020025`, 'Seeded Google'])).rows[0].id;
    await as('microsoft_365', INSERT, [orgB, 'microsoft_365', `sku-2-${tag}`, 'Other organization']);
  });

  afterAll(async () => {
    for (const source of ['microsoft_365', 'google_workspace']) {
      for (const org of [orgA, orgB]) {
        await as(source, 'DELETE FROM platform_licenses WHERE organization_id = $1 AND source = $2', [org, source]);
      }
    }
    await db.close();
  });

  describe('the rule', () => {
    it('outside a sync, nothing writes: insert, update and delete are refused', async () => {
      await expect(as('', INSERT, [orgA, 'microsoft_365', `manual-${tag}`, 'Typed by hand'])).rejects.toMatchObject(REFUSED);
      await expect(as('', `UPDATE platform_licenses SET seat_count = 99 WHERE id = $1`, [microsoftRow])).rejects.toMatchObject(REFUSED);
      await expect(as('', `DELETE FROM platform_licenses WHERE id = $1`, [microsoftRow])).rejects.toMatchObject(REFUSED);
      // Without any transaction setting at all, too.
      await expect(db.query(`UPDATE platform_licenses SET name = 'x' WHERE id = $1`, [googleRow])).rejects.toMatchObject(REFUSED);
      expect((await db.query('SELECT seat_count, name FROM platform_licenses WHERE id = $1', [microsoftRow])).rows[0])
        .toEqual({ seat_count: 10, name: 'Seeded Microsoft' });
    });

    it("a sync adds only its own source, and never changes or removes another's rows", async () => {
      await expect(as('google_workspace', INSERT, [orgA, 'microsoft_365', `cross-${tag}`, 'Wrong source'])).rejects.toMatchObject(REFUSED);
      await expect(as('google_workspace', `UPDATE platform_licenses SET seat_count = 1 WHERE id = $1`, [microsoftRow])).rejects.toMatchObject(REFUSED);
      await expect(as('google_workspace', `DELETE FROM platform_licenses WHERE id = $1`, [microsoftRow])).rejects.toMatchObject(REFUSED);
      await expect(as('microsoft_365', `DELETE FROM platform_licenses WHERE id = $1`, [googleRow])).rejects.toMatchObject(REFUSED);
      // An integration Helios has no licences from is still not the row's source.
      await expect(as('slack', `UPDATE platform_licenses SET name = 'x' WHERE id = $1`, [microsoftRow])).rejects.toMatchObject(REFUSED);
    });

    it('a sync changes its own rows, but never their source', async () => {
      const r = await as('microsoft_365', `UPDATE platform_licenses SET seats_assigned = 4 WHERE id = $1`, [microsoftRow]);
      expect(r.rowCount).toBe(1);
      await expect(as('microsoft_365', `UPDATE platform_licenses SET source = 'google_workspace' WHERE id = $1`, [microsoftRow]))
        .rejects.toMatchObject(REFUSED);
    });

    it('a sync never moves a row to another organization', async () => {
      await expect(as('microsoft_365', `UPDATE platform_licenses SET organization_id = $2 WHERE id = $1`, [microsoftRow, orgB]))
        .rejects.toMatchObject(REFUSED);
      expect((await db.query('SELECT organization_id FROM platform_licenses WHERE id = $1', [microsoftRow])).rows[0].organization_id)
        .toBe(orgA);
    });

    it('a writer that is not an integration name is refused', async () => {
      await expect(as('Not A Name!', `UPDATE platform_licenses SET name = 'x' WHERE id = $1`, [microsoftRow]))
        .rejects.toMatchObject({ code: '22023' }); // invalid_parameter_value
    });

    it('seats left are never negative', async () => {
      await expect(as('microsoft_365', `UPDATE platform_licenses SET seats_available = -1 WHERE id = $1`, [microsoftRow]))
        .rejects.toMatchObject({ code: '23514', constraint: 'platform_licenses_seats_available_check' });
    });

    it('the source is one of the two platforms', async () => {
      await expect(as('slack', INSERT, [orgA, 'slack', `slack-${tag}`, 'Slack Pro'])).rejects.toMatchObject({ code: '23514' }); // check_violation
    });

    it('asLicenseSync names the writer for its own transaction only', async () => {
      await asLicenseSync('microsoft_365', async () => {
        await db.query(`UPDATE platform_licenses SET seats_assigned = 5 WHERE id = $1`, [microsoftRow]);
      });
      const after = await db.query(`SELECT current_setting('helios.sync_source', true) AS w`);
      expect(after.rows[0].w ?? '').toBe('');
      await expect(db.query(`UPDATE platform_licenses SET seats_assigned = 6 WHERE id = $1`, [microsoftRow])).rejects.toMatchObject(REFUSED);
    });
  });

  describe('the Microsoft 365 sync', () => {
    let skus: any[] = [];
    beforeEach(() => {
      jest.restoreAllMocks();
      jest.spyOn(microsoftGraphService, 'getSubscribedSkus').mockImplementation(async () => skus);
    });

    it("stores the tenant's SKUs with the seat fields, and removes a SKU the tenant dropped", async () => {
      skus = [sku(1, 25, 20), sku(2, 5, 7)];
      expect(await microsoftSyncService.syncLicenses(orgA)).toEqual({ synced: 2, removed: 1 }); // the seeded row is not reported
      expect(await rowsOf(orgA)).toEqual([
        { source: 'google_workspace', external_id: 'Google-Apps/1010020025', name: 'Seeded Google', sku_code: null, seat_count: 10, seats_assigned: 1, seats_available: null },
        { source: 'microsoft_365', external_id: `sku-1-${tag}`, name: 'Microsoft 365 E3', sku_code: 'ENTERPRISEPACK', seat_count: 25, seats_assigned: 20, seats_available: 5 },
        { source: 'microsoft_365', external_id: `sku-2-${tag}`, name: `PART_2_${tag}`, sku_code: `PART_2_${tag}`, seat_count: 5, seats_assigned: 7, seats_available: 0 },
      ]);

      // The tenant drops SKU 2 and SKU 1 changes.
      skus = [sku(1, 30, 21)];
      expect(await microsoftSyncService.syncLicenses(orgA)).toEqual({ synced: 1, removed: 1 });
      const after = await rowsOf(orgA);
      expect(after.map((r: any) => r.external_id)).toEqual(['Google-Apps/1010020025', `sku-1-${tag}`]);
      expect(after[1]).toMatchObject({ seat_count: 30, seats_assigned: 21, seats_available: 9 });

      // Organization B's copy of the same SKU id is untouched.
      expect((await rowsOf(orgB)).map((r: any) => r.external_id)).toEqual([`sku-2-${tag}`]);
    });

    it('a Graph failure changes nothing', async () => {
      const before = await rowsOf(orgA);
      jest.spyOn(microsoftGraphService, 'getSubscribedSkus').mockRejectedValue(new Error('Graph is down'));
      await expect(microsoftSyncService.syncLicenses(orgA)).rejects.toThrow('Graph is down');
      expect(await rowsOf(orgA)).toEqual(before);
    });

    it('a tenant with no SKUs left has no Microsoft rows', async () => {
      skus = [sku(1, 30, 21)];
      await microsoftSyncService.syncLicenses(orgA);
      skus = [];
      expect(await microsoftSyncService.syncLicenses(orgA)).toEqual({ synced: 0, removed: 1 });
      expect((await rowsOf(orgA)).map((r: any) => r.source)).toEqual(['google_workspace']);
      skus = [sku(1, 30, 21)];
      await microsoftSyncService.syncLicenses(orgA); // back for the route tests
    });
  });

  describe('the routes read the table', () => {
    it('the overview answers the stored rows in the table field names, with a summary per source', async () => {
      const res = await request(app()).get('/api/v1/organization/licenses');
      expect(res.status).toBe(200);
      const ms = res.body.data.licenses.find((l: any) => l.source === 'microsoft_365');
      expect(ms).toEqual({
        id: expect.any(String), source: 'microsoft_365', external_id: `sku-1-${tag}`, name: 'Microsoft 365 E3',
        sku_code: 'ENTERPRISEPACK', seat_unit: 'seat', seat_count: 30, seats_assigned: 21, seats_available: 9,
        seat_count_reported_on: null, last_synced_at: expect.any(String), features: ['EXCHANGE_S_ENTERPRISE'],
      });
      expect(res.body.data.summary).toEqual({ total: 2, google_workspace: 1, microsoft_365: 1 });

      const one = await request(app()).get(`/api/v1/organization/licenses/${ms.id}`);
      expect(one.status).toBe(200);
      expect(one.body.data).toMatchObject({ id: ms.id, external_id: `sku-1-${tag}`, service_plans: [{ service_plan_name: 'EXCHANGE_S_ENTERPRISE' }] });
    });

    it('the Microsoft list holds only Microsoft rows', async () => {
      const res = await request(app()).get('/api/v1/microsoft/licenses');
      expect(res.status).toBe(200);
      expect(res.body.data.map((l: any) => [l.source, l.external_id])).toEqual([['microsoft_365', `sku-1-${tag}`]]);
      expect(res.body.next_cursor).toBeNull();
    });
  });
});
