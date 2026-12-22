/**
 * Route Guards Test Suite (TASK-AUS-T04)
 * Tests for the permission guard and the employee guard
 */
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import request from 'supertest';
import express, { Express, Request, Response, NextFunction } from 'express';
import { sessionCookie, sessionFromHeaders, gateRowFor } from './helpers/session-cookie.js';

// Every signed-in request asks whether the person may still have a session
// (account-state-gate.test.ts pins that); here everyone is an active person.
jest.unstable_mockModule('../database/connection.js', () => ({
  db: {
    query: jest.fn(async (_sql: string, params?: unknown[]) => ({
      rows: [gateRowFor(String(params?.[0]))],
    })),
  },
}));

// A session is the cookie from helpers/session-cookie.ts.
jest.unstable_mockModule('../lib/auth.js', () => ({ auth: { api: { getSession: sessionFromHeaders } } }));

// The actual middleware (not mocked for these tests)
const { requireAuth, requireEmployee } = await import('../middleware/auth.js');
const { requirePermission } = await import('../middleware/require-permission.js');
// The admin console's own guard: admin:full (owners and administrators).
const requireAdmin = requirePermission('admin:full');

// Mock logger to suppress output
jest.mock('../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  },
}));

/** The session cookie of a signed-in person. */
function sessionFor(payload: {
  userId: string;
  email: string;
  role: string;
  organizationId: string;
  isExternalAdmin?: boolean;
}) {
  return sessionCookie(payload);
}

describe('Route Guards', () => {
  let app: Express;

  const testOrgId = 'test-org-id';

  // Test user configurations
  const internalAdmin = {
    userId: 'internal-admin-id',
    email: 'admin@example.com',
    role: 'admin',
    organizationId: testOrgId,
    isExternalAdmin: false,
  };

  const externalAdmin = {
    userId: 'external-admin-id',
    email: 'external@consultant.com',
    role: 'admin',
    organizationId: testOrgId,
    isExternalAdmin: true,
  };

  const regularUser = {
    userId: 'regular-user-id',
    email: 'user@example.com',
    role: 'user',
    organizationId: testOrgId,
    isExternalAdmin: false,
  };

  beforeEach(() => {
    app = express();
    app.use(express.json());
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('requireAuth middleware', () => {
    beforeEach(() => {
      // Set up a test route that requires authentication
      app.get('/api/test/auth', requireAuth, (req: Request, res: Response) => {
        res.json({
          success: true,
          user: req.user,
        });
      });
    });

    it('should reject requests without a session', async () => {
      const response = await request(app)
        .get('/api/test/auth')
        .expect(401);

      expect(typeof response.body.error?.code).toBe('string');
      expect(response.body.error.code).toBe('unauthorized');
    });

    it('should reject requests with an empty session cookie', async () => {
      const response = await request(app)
        .get('/api/test/auth')
        .set('Cookie', 'helios.session_token=')
        .expect(401);

      expect(typeof response.body.error?.code).toBe('string');
      // The auth middleware returns a uniform 'Authentication required' for both
      // missing AND invalid tokens (it deliberately does not disclose which),
      // so the rejection is what matters here, not a token-specific message.
      expect(response.body.error.code).toBe('unauthorized');
    });

    it('should accept valid token and attach user to request', async () => {
      const token = sessionFor(internalAdmin);

      const response = await request(app)
        .get('/api/test/auth')
        .set('Cookie', token)
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.user).toBeDefined();
      expect(response.body.user.email).toBe(internalAdmin.email);
      expect(response.body.user.isAdmin).toBe(true);
      expect(response.body.user.isEmployee).toBe(true);
    });

    it('should set isEmployee=false for external admin', async () => {
      const token = sessionFor(externalAdmin);

      const response = await request(app)
        .get('/api/test/auth')
        .set('Cookie', token)
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.user.isAdmin).toBe(true);
      expect(response.body.user.isEmployee).toBe(false);
    });

    it('should set isAdmin=false for regular user', async () => {
      const token = sessionFor(regularUser);

      const response = await request(app)
        .get('/api/test/auth')
        .set('Cookie', token)
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.user.isAdmin).toBe(false);
      expect(response.body.user.isEmployee).toBe(true);
    });
  });

  describe('requirePermission(\'admin:full\')', () => {
    beforeEach(() => {
      // Set up a test route that requires admin access
      app.get('/api/test/admin', requireAuth, requireAdmin, (req: Request, res: Response) => {
        res.json({
          success: true,
          message: 'Admin access granted',
        });
      });
    });

    it('should allow internal admin access', async () => {
      const token = sessionFor(internalAdmin);

      const response = await request(app)
        .get('/api/test/admin')
        .set('Cookie', token)
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.message).toBe('Admin access granted');
    });

    it('should allow external admin access', async () => {
      const token = sessionFor(externalAdmin);

      const response = await request(app)
        .get('/api/test/admin')
        .set('Cookie', token)
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.message).toBe('Admin access granted');
    });

    it('should deny regular user access', async () => {
      const token = sessionFor(regularUser);

      const response = await request(app)
        .get('/api/test/admin')
        .set('Cookie', token)
        .expect(403);

      expect(typeof response.body.error?.code).toBe('string');
      expect(response.body.error.code).toBe('forbidden');
      expect(response.body.error.message).toBe("The 'admin:full' permission is required.");
      expect(response.body.error.details).toEqual({ permission: 'admin:full' });
    });

    it('should deny unauthenticated access', async () => {
      const response = await request(app)
        .get('/api/test/admin')
        .expect(401);

      expect(typeof response.body.error?.code).toBe('string');
    });
  });

  describe('requireEmployee middleware', () => {
    beforeEach(() => {
      // Set up a test route that requires employee access
      app.get('/api/test/employee', requireAuth, requireEmployee, (req: Request, res: Response) => {
        res.json({
          success: true,
          message: 'Employee access granted',
        });
      });
    });

    it('should allow internal admin access (internal admins are employees)', async () => {
      const token = sessionFor(internalAdmin);

      const response = await request(app)
        .get('/api/test/employee')
        .set('Cookie', token)
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.message).toBe('Employee access granted');
    });

    it('should allow regular user access (regular users are employees)', async () => {
      const token = sessionFor(regularUser);

      const response = await request(app)
        .get('/api/test/employee')
        .set('Cookie', token)
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.message).toBe('Employee access granted');
    });

    it('should deny external admin access (external admins are NOT employees)', async () => {
      const token = sessionFor(externalAdmin);

      const response = await request(app)
        .get('/api/test/employee')
        .set('Cookie', token)
        .expect(403);

      expect(typeof response.body.error?.code).toBe('string');
      expect(response.body.error.code).toBe('forbidden');
      expect(response.body.error.message).toContain('Employee access required');
    });

    it('should deny unauthenticated access', async () => {
      const response = await request(app)
        .get('/api/test/employee')
        .expect(401);

      expect(typeof response.body.error?.code).toBe('string');
    });
  });

  describe('Combined middleware scenarios', () => {
    beforeEach(() => {
      // Admin-only route
      app.get('/api/test/admin-users', requireAuth, requireAdmin, (req: Request, res: Response) => {
        res.json({ success: true, route: 'admin-users' });
      });

      // Employee-only route (like People Directory)
      app.get('/api/people', requireAuth, requireEmployee, (req: Request, res: Response) => {
        res.json({ success: true, route: 'people' });
      });

      // Mixed route (admin can access, but employee-specific data)
      app.get('/api/me/profile', requireAuth, requireEmployee, (req: Request, res: Response) => {
        res.json({ success: true, route: 'my-profile' });
      });
    });

    it('internal admin can access both admin and employee routes', async () => {
      const token = sessionFor(internalAdmin);

      // Can access admin route
      let response = await request(app)
        .get('/api/test/admin-users')
        .set('Cookie', token)
        .expect(200);
      expect(response.body.route).toBe('admin-users');

      // Can access employee route
      response = await request(app)
        .get('/api/people')
        .set('Cookie', token)
        .expect(200);
      expect(response.body.route).toBe('people');

      // Can access my-profile route
      response = await request(app)
        .get('/api/me/profile')
        .set('Cookie', token)
        .expect(200);
      expect(response.body.route).toBe('my-profile');
    });

    it('external admin can access admin routes but NOT employee routes', async () => {
      const token = sessionFor(externalAdmin);

      // Can access admin route
      let response = await request(app)
        .get('/api/test/admin-users')
        .set('Cookie', token)
        .expect(200);
      expect(response.body.route).toBe('admin-users');

      // CANNOT access employee route (People Directory)
      response = await request(app)
        .get('/api/people')
        .set('Cookie', token)
        .expect(403);
      expect(typeof response.body.error?.code).toBe('string');

      // CANNOT access my-profile route
      response = await request(app)
        .get('/api/me/profile')
        .set('Cookie', token)
        .expect(403);
      expect(typeof response.body.error?.code).toBe('string');
    });

    it('regular user can access employee routes but NOT admin routes', async () => {
      const token = sessionFor(regularUser);

      // CANNOT access admin route
      let response = await request(app)
        .get('/api/test/admin-users')
        .set('Cookie', token)
        .expect(403);
      expect(typeof response.body.error?.code).toBe('string');

      // Can access employee route (People Directory)
      response = await request(app)
        .get('/api/people')
        .set('Cookie', token)
        .expect(200);
      expect(response.body.route).toBe('people');

      // Can access my-profile route
      response = await request(app)
        .get('/api/me/profile')
        .set('Cookie', token)
        .expect(200);
      expect(response.body.route).toBe('my-profile');
    });
  });

  describe('Session edge cases', () => {
    beforeEach(() => {
      app.get('/api/test', requireAuth, (req: Request, res: Response) => {
        res.json({ success: true });
      });
    });

    it('an Authorization header is not a sign-in, whatever its scheme', async () => {
      for (const header of ['Bearer anything', 'Basic abc', 'anything']) {
        const response = await request(app).get('/api/test').set('Authorization', header).expect(401);
        expect(typeof response.body.error?.code).toBe('string');
      }
    });

    it('a session without isExternalAdmin counts as an employee', async () => {
      app.get('/api/legacy-test', requireAuth, requireEmployee, (req: Request, res: Response) => {
        res.json({ success: true, isEmployee: req.user?.isEmployee });
      });

      const response = await request(app)
        .get('/api/legacy-test')
        .set('Cookie', sessionFor({ userId: 'legacy-user-id', email: 'legacy@example.com', role: 'admin', organizationId: testOrgId }))
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.isEmployee).toBe(true);
    });
  });
});
