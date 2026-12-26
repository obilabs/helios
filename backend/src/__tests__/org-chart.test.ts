import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

// Mock database
const mockQuery = jest.fn<(...args: any[]) => Promise<any>>();
// The target rule is tested on its own (helpers/target-rule.ts).
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({
  db: {
    query: mockQuery,
  },
}));

// Mock authentication middleware
const signIn = (req: any, _res: any, next: any) => {
  req.user = {
    userId: 'admin-user-id',
    email: 'admin@obilabs.dev',
    organizationId: 'test-org-id',
    role: 'admin', permissions: ['admin:full'],
  };
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({
  requireAuth: signIn,
  // requirePermission (real) signs the request in through this.
  authenticateToken: signIn,
}));

// Mock the person store (manager writes go through updatePerson)
class MockPersonWriteError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'PersonWriteError';
  }
}
const mockUpdatePerson = jest.fn<(...args: any[]) => Promise<boolean>>();
jest.unstable_mockModule('../lib/person-store.js', () => ({
  updatePerson: mockUpdatePerson,
  PersonWriteError: MockPersonWriteError,
}));

// Import routes after mocking
const { default: orgChartRoutes } = await import('../routes/org-chart.routes.js');

describe('Org Chart Routes', () => {
  let app: Express;

  const testOrgId = 'test-org-id';

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api', orgChartRoutes);
    mockQuery.mockReset();
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /api/org-chart', () => {
    it('should return org chart with hierarchy structure', async () => {
      // Mock user-count guard query
      mockQuery.mockResolvedValueOnce({
        rows: [{ count: '3' }],
      });

      // Mock get_org_hierarchy function-exists check
      mockQuery.mockResolvedValueOnce({
        rows: [{ exists: true }],
      });

      // Mock hierarchy query
      mockQuery.mockResolvedValueOnce({
        rows: [
          { user_id: '1', first_name: 'Jack', last_name: 'Chen', email: 'jack@obilabs.dev', job_title_name: 'CEO', department: 'Executive', level: 0, reports_to_id: null },
          { user_id: '2', first_name: 'Sarah', last_name: 'Chen', email: 'sarah@obilabs.dev', job_title_name: 'CTO', department: 'Engineering', level: 1, reports_to_id: '1' },
          { user_id: '3', first_name: 'Michael', last_name: 'Rodriguez', email: 'michael@obilabs.dev', job_title_name: 'VP Engineering', department: 'Engineering', level: 2, reports_to_id: '2' },
        ],
      });

      // Mock orphans query
      mockQuery.mockResolvedValueOnce({
        rows: [],
      });

      // Mock stats query
      mockQuery.mockResolvedValueOnce({
        rows: [{ total_users: '3', max_depth: '2', avg_span: '1.5' }],
      });

      const response = await request(app)
        .get('/api/org-chart')
        .expect(200);

      expect(response.body.data).toBeDefined();
      expect(response.body.data).toBeDefined();
      expect(response.body.data.root).toBeDefined();
      expect(response.body.data.stats).toBeDefined();
      expect(response.body.data.stats.person_count).toBe(3);
      // Three people, one under the other, is three levels (the SQL counts from 0).
      expect(response.body.data.stats.max_depth).toBe(3);
      // A node names the job title job_title_name (the shared vocabulary), not title.
      expect(response.body.data.root.job_title_name).toBe('CEO');
      expect(response.body.data.root).not.toHaveProperty('title');
    });

    it('counts one person as one level', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ count: '1' }] });
      mockQuery.mockResolvedValueOnce({
        rows: [{ id: '1', email: 'solo@obilabs.dev', first_name: 'Solo', last_name: 'Admin', job_title_name: '', department: '', photo_data: null }],
      });

      const response = await request(app).get('/api/org-chart').expect(200);
      expect(response.body.data.stats.max_depth).toBe(1);
    });

    it('should return orphaned users separately', async () => {
      // Mock user-count guard query (2 users: 1 in hierarchy + 1 orphan)
      mockQuery.mockResolvedValueOnce({
        rows: [{ count: '2' }],
      });

      // Mock get_org_hierarchy function-exists check
      mockQuery.mockResolvedValueOnce({
        rows: [{ exists: true }],
      });

      // Mock hierarchy query
      mockQuery.mockResolvedValueOnce({
        rows: [
          { user_id: '1', first_name: 'Jack', last_name: 'Chen', email: 'jack@obilabs.dev', job_title_name: 'CEO', department: 'Executive', level: 0, reports_to_id: null },
        ],
      });

      // Mock orphans query - users with invalid manager references
      mockQuery.mockResolvedValueOnce({
        rows: [
          { user_id: '101', first_name: 'Frank', last_name: 'Thompson', email: 'frank@obilabs.dev', job_title_name: 'Security Consultant', department: 'IT', reports_to_id: 'deleted-user-id' },
        ],
      });

      // Mock stats query
      mockQuery.mockResolvedValueOnce({
        rows: [{ total_users: '2', max_depth: '0', avg_span: '0' }],
      });

      const response = await request(app)
        .get('/api/org-chart')
        .expect(200);

      expect(response.body.data).toBeDefined();
      expect(response.body.data.orphans).toBeDefined();
      expect(response.body.data.orphans).toHaveLength(1);
      expect(response.body.data.orphans[0].name).toBe('Frank Thompson');
    });

    it('should build correct tree structure with direct reports', async () => {
      // Mock user-count guard query
      mockQuery.mockResolvedValueOnce({
        rows: [{ count: '3' }],
      });

      // Mock get_org_hierarchy function-exists check
      mockQuery.mockResolvedValueOnce({
        rows: [{ exists: true }],
      });

      // Mock hierarchy with multiple levels
      mockQuery.mockResolvedValueOnce({
        rows: [
          { user_id: 'ceo', first_name: 'John', last_name: 'CEO', email: 'ceo@obilabs.dev', job_title_name: 'CEO', department: 'Executive', level: 0, reports_to_id: null },
          { user_id: 'cto', first_name: 'Jane', last_name: 'CTO', email: 'cto@obilabs.dev', job_title_name: 'CTO', department: 'Engineering', level: 1, reports_to_id: 'ceo' },
          { user_id: 'dev1', first_name: 'Dev', last_name: 'One', email: 'dev1@obilabs.dev', job_title_name: 'Developer', department: 'Engineering', level: 2, reports_to_id: 'cto' },
        ],
      });

      // Mock orphans query
      mockQuery.mockResolvedValueOnce({ rows: [] });

      // Mock stats query
      mockQuery.mockResolvedValueOnce({
        rows: [{ total_users: '3', max_depth: '2', avg_span: '1' }],
      });

      const response = await request(app)
        .get('/api/org-chart')
        .expect(200);

      const root = response.body.data.root;
      expect(root.person_id).toBe('ceo');
      expect(root.direct_reports).toHaveLength(1);
      expect(root.direct_reports[0].person_id).toBe('cto');
      expect(root.direct_reports[0].direct_reports).toHaveLength(1);
      expect(root.direct_reports[0].direct_reports[0].person_id).toBe('dev1');
    });
  });

  describe('PUT /api/users/:person_id/manager', () => {
    beforeEach(() => {
      mockUpdatePerson.mockReset();
    });

    it('should update manager relationship through the person store', async () => {
      // Mock validation query
      mockQuery.mockResolvedValueOnce({
        rows: [{ id: 'user-1' }, { id: 'manager-1' }],
      });
      mockUpdatePerson.mockResolvedValueOnce(true);
      // Mock re-read from person_directory
      mockQuery.mockResolvedValueOnce({
        rows: [{ id: 'user-1', email: 'user@obilabs.dev', first_name: 'Test', last_name: 'User', reports_to_id: 'manager-1' }],
      });

      const response = await request(app)
        .put('/api/users/user-1/manager')
        .send({ reports_to_id: 'manager-1' })
        .expect(200);

      expect(response.body.data).toBeDefined();
      expect(response.body.data.reports_to_id).toBe('manager-1');
      expect(mockUpdatePerson).toHaveBeenCalledWith('user-1', { reports_to_id: 'manager-1' });
      const sql = mockQuery.mock.calls.map((c) => String(c[0])).join('\n');
      expect(sql).not.toContain('organization_users'); // vocabulary-allow: the retired table name, asserted absent
      expect(sql).toMatch(/SELECT id, email, first_name, last_name, reports_to_id\s/);
    });

    it('should reject circular manager references', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [{ id: 'user-1' }, { id: 'manager-1' }],
      });
      mockUpdatePerson.mockRejectedValueOnce(
        new MockPersonWriteError('reports_to_loop', 'That manager reports to this person: the reporting line would loop')
      );

      const response = await request(app)
        .put('/api/users/user-1/manager')
        .send({ reports_to_id: 'manager-1' })
        .expect(400);

      expect(response.body.error.code).toEqual(expect.any(String));
      expect(response.body.error.message).toContain('circular');
    });

    it('should reject if user tries to be their own manager', async () => {
      // Both IDs (user-1 for user and user-1 for manager) resolve to same user
      mockQuery.mockResolvedValueOnce({
        rows: [{ id: 'user-1' }, { id: 'user-1' }],
      });
      mockUpdatePerson.mockRejectedValueOnce(
        new MockPersonWriteError('reports_to_loop', 'A person cannot be their own manager')
      );

      const response = await request(app)
        .put('/api/users/user-1/manager')
        .send({ reports_to_id: 'user-1' })
        .expect(400);

      expect(response.body.error.code).toEqual(expect.any(String));
      expect(response.body.error.message).toContain('own manager');
    });

    it('should allow removing manager (setting to null)', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [{ id: 'user-1' }],
      });
      mockUpdatePerson.mockResolvedValueOnce(true);
      mockQuery.mockResolvedValueOnce({
        rows: [{ id: 'user-1', email: 'user@obilabs.dev', first_name: 'Test', last_name: 'User', reports_to_id: null }],
      });

      const response = await request(app)
        .put('/api/users/user-1/manager')
        .send({ reports_to_id: null })
        .expect(200);

      expect(response.body.data).toBeDefined();
      expect(mockUpdatePerson).toHaveBeenCalledWith('user-1', { reports_to_id: null });
    });
  });

  describe('GET /api/users/:person_id/direct-reports', () => {
    it('should return direct reports for a manager', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          { user_id: 'report-1', email: 'report1@obilabs.dev', first_name: 'Report', last_name: 'One', job_title_name: 'Developer', department: 'Engineering', direct_reports_count: '0' },
          { user_id: 'report-2', email: 'report2@obilabs.dev', first_name: 'Report', last_name: 'Two', job_title_name: 'Developer', department: 'Engineering', direct_reports_count: '2' },
        ],
      });

      const response = await request(app)
        .get(`/api/users/${randomUUID()}/direct-reports`)
        .expect(200);

      expect(response.body.data).toBeDefined();
      expect(response.body.data).toHaveLength(2);
      expect(response.body.data[0].name).toBe('Report One');
      expect(response.body.data[1].direct_reports_count).toBe(2);
      expect(response.body.data[0].job_title_name).toBe('Developer');
      expect(response.body.data[0]).not.toHaveProperty('title');
    });

    it('should return empty array if no direct reports', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [],
      });

      const response = await request(app)
        .get(`/api/users/${randomUUID()}/direct-reports`)
        .expect(200);

      expect(response.body.data).toBeDefined();
      expect(response.body.data).toHaveLength(0);
    });

    it('answers 400 invalid_id for an id that is not a UUID, without a query', async () => {
      const response = await request(app).get('/api/users/not-an-id/direct-reports').expect(400);

      expect(response.body).toEqual({ error: { code: 'invalid_id', message: 'Invalid user ID' } });
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });
});

describe('Org Chart Data Integrity', () => {
  describe('Hierarchy Validation', () => {
    it('should have single root (CEO) at level 0', () => {
      const hierarchy = [
        { user_id: '1', job_title_name: 'CEO', level: 0, reports_to_id: null },
        { user_id: '2', job_title_name: 'CTO', level: 1, reports_to_id: '1' },
        { user_id: '3', job_title_name: 'CFO', level: 1, reports_to_id: '1' },
      ];

      const rootNodes = hierarchy.filter(u => u.reports_to_id === null);
      expect(rootNodes).toHaveLength(1);
      expect(rootNodes[0].level).toBe(0);
    });

    it('should have C-Suite at level 1', () => {
      const hierarchy = [
        { user_id: '1', job_title_name: 'CEO', level: 0, reports_to_id: null },
        { user_id: '2', job_title_name: 'CTO', level: 1, reports_to_id: '1' },
        { user_id: '3', job_title_name: 'CFO', level: 1, reports_to_id: '1' },
        { user_id: '4', job_title_name: 'CMO', level: 1, reports_to_id: '1' },
        { user_id: '5', job_title_name: 'COO', level: 1, reports_to_id: '1' },
      ];

      const cSuite = hierarchy.filter(u => u.level === 1);
      expect(cSuite.length).toBeGreaterThanOrEqual(4);

      const cSuiteTitles = cSuite.map(u => u.job_title_name);
      expect(cSuiteTitles).toContain('CTO');
      expect(cSuiteTitles).toContain('CFO');
      expect(cSuiteTitles).toContain('CMO');
      expect(cSuiteTitles).toContain('COO');
    });

    it('should have VPs at level 2', () => {
      const hierarchy = [
        { user_id: '1', job_title_name: 'CEO', level: 0 },
        { user_id: '2', job_title_name: 'CTO', level: 1 },
        { user_id: '3', job_title_name: 'VP Engineering', level: 2 },
        { user_id: '4', job_title_name: 'VP Product', level: 2 },
      ];

      const vps = hierarchy.filter(u => u.level === 2 && u.job_title_name.includes('VP'));
      expect(vps.length).toBeGreaterThanOrEqual(2);
    });

    it('should have no circular references', () => {
      const hierarchy = [
        { user_id: '1', job_title_name: 'CEO', reports_to_id: null },
        { user_id: '2', job_title_name: 'CTO', reports_to_id: '1' },
        { user_id: '3', job_title_name: 'VP', reports_to_id: '2' },
      ];

      // Check that no user's manager chain leads back to themselves
      const checkCircular = (userId: string, visited: Set<string>): boolean => {
        if (visited.has(userId)) return true; // Circular detected
        visited.add(userId);

        const user = hierarchy.find(u => u.user_id === userId);
        if (!user || !user.reports_to_id) return false;

        return checkCircular(user.reports_to_id, visited);
      };

      hierarchy.forEach(user => {
        const hasCircular = checkCircular(user.user_id, new Set());
        expect(hasCircular).toBe(false);
      });
    });
  });

  describe('Orphan Detection', () => {
    it('should identify users without managers (excluding CEO)', () => {
      const users = [
        { user_id: '1', job_title_name: 'CEO', reports_to_id: null },
        { user_id: '2', job_title_name: 'CTO', reports_to_id: '1' },
        { user_id: '3', job_title_name: 'Contractor', reports_to_id: null }, // Orphan
        { user_id: '4', job_title_name: 'New Hire', reports_to_id: null }, // Orphan
      ];

      const orphans = users.filter(
        u => u.reports_to_id === null &&
             !u.job_title_name.includes('CEO') &&
             !u.job_title_name.includes('Chief Executive')
      );

      expect(orphans).toHaveLength(2);
      expect(orphans.map(o => o.job_title_name)).toContain('Contractor');
      expect(orphans.map(o => o.job_title_name)).toContain('New Hire');
    });

    it('should identify users with invalid manager references', () => {
      const users = [
        { user_id: '1', job_title_name: 'CEO', reports_to_id: null },
        { user_id: '2', job_title_name: 'Employee', reports_to_id: 'deleted-user' },
      ];

      const validUserIds = users.map(u => u.user_id);

      const invalidRefs = users.filter(
        u => u.reports_to_id !== null &&
             !validUserIds.includes(u.reports_to_id)
      );

      expect(invalidRefs).toHaveLength(1);
      expect(invalidRefs[0].job_title_name).toBe('Employee');
    });
  });
});
