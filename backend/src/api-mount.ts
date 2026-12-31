/**
 * Every API path Helios serves, mounted on the app in order. index.ts calls
 * mountApi(app) after the request middleware (body parsing, cookies, CSRF,
 * request id) and before the page routes and the error handler.
 *
 * Every API route is under /api/v1. The only paths outside it are the
 * sign-in library (/api/auth), the tracking pixel (/api/t) and the signature
 * asset proxy (/a). __tests__/api-mount.test.ts builds an app with this
 * function and checks that by request.
 */
import './middleware/async-errors.js';
import express, { type Express } from 'express';
import { logger } from './utils/logger.js';
import { db } from './database/connection.js';
import { dbInitializer } from './database/init.js';
import { CLIENT_IP_HEADER } from './config/public-address.js';
import { badRequest, fail, notFound, serverError } from './lib/api-reply.js';
import { onMtpPath } from './lib/mtp-surface.js';
import { twoFactorStatus } from './routes/two-factor-status.js';
import userRoutes from './routes/user.routes.js';
import authRoutes from './routes/auth.routes.js';
import GoogleWorkspaceRoutes from './routes/google-workspace.routes.js';
import microsoftRoutes from './routes/microsoft.routes.js';
import modulesRoutes from './routes/modules.routes.js';
import organizationRoutes from './routes/organization.routes.js';
import deletedPeopleRoutes from './routes/deleted-people.routes.js';
import apiKeysRoutes from './routes/api-keys.routes.js';
import labelsRoutes from './routes/labels.routes.js';
import workspacesRoutes from './routes/workspaces.routes.js';
import accessGroupsRoutes from './routes/access-groups.routes.js';
import securityEventsRoutes from './routes/security-events.routes.js';
import auditLogsRoutes from './routes/audit-logs.routes.js';
import userPreferencesRoutes from './routes/user-preferences.routes.js';
import emailSecurityRoutes from './routes/email-security.routes.js';
import orgChartRoutes from './routes/org-chart.routes.js';
import signaturesRoutes from './routes/signatures.routes.js';
import signatureAssignmentsRoutes from './routes/signature-assignments.routes.js';
import signatureSyncRoutes from './routes/signature-sync.routes.js';
import signatureCampaignsRoutes from './routes/signature-campaigns.routes.js';
import customFieldsRoutes from './routes/custom-fields.routes.js';
import dashboardRoutes from './routes/dashboard.routes.js';
import departmentsRoutes from './routes/departments.routes.js';
import locationsRoutes from './routes/locations.routes.js';
import costCentersRoutes from './routes/cost-centers.routes.js';
import jobTitlesRoutes from './routes/job-titles.routes.js';
import licensesRoutes from './routes/licenses.routes.js';
import dataQualityRoutes from './routes/data-quality.routes.js';
import meRoutes from './routes/me.routes.js';
import peopleRoutes from './routes/people.routes.js';
import bulkOperationsRoutes from './routes/bulk-operations.routes.js';
import { authenticateApiKey } from './middleware/api-key-auth.js';
import { authenticateToken } from './middleware/auth.js';
import transparentProxyRouter from './middleware/transparent-proxy.js';
import microsoftTransparentProxyRouter from './middleware/microsoft-transparent-proxy.js';
import assetProxyRoutes from './routes/asset-proxy.routes.js';
import mediaFilesRoutes from './routes/media-files.routes.js';
import lifecycleRoutes from './routes/lifecycle.routes.js';
import trainingRoutes from './routes/training.routes.js';
import trainingContractRoutes from './routes/training-contract.routes.js';
import automationRoutes from './routes/automation.routes.js';
import trackingRoutes from './routes/tracking.routes.js';
import trackingAnalyticsRoutes from './routes/tracking-analytics.routes.js';
import mcpRoutes from './routes/mcp.routes.js';
import featureFlagsRoutes from './routes/feature-flags.routes.js';
import groupScenariosRoutes from './routes/group-scenarios.routes.js';
import aiRoutes from './routes/ai.routes.js';
import helpRoutes from './routes/help.routes.js';
import externalSharingRoutes from './routes/external-sharing.routes.js';
import loginActivityRoutes from './routes/login-activity.routes.js';
import initialPasswordsRoutes from './routes/initial-passwords.routes.js';
import securityRoutes from './routes/security.routes.js';
import mtpRoutes from './routes/mtp.routes.js';
import relayRoutes from './routes/relay.routes.js';
import emailSettingsRoutes from './routes/email-settings.routes.js';
import googleSignInSettingsRoutes from './routes/google-sign-in-settings.routes.js';
import { authHandler, auth } from './lib/auth-handler.js';
import { auditMiddleware } from './middleware/audit.middleware.js';
import { signInLimits } from './middleware/sign-in-limits.js';

export function mountApi(app: Express): void {
  // Public Asset Proxy - NO AUTHENTICATION REQUIRED
  // This serves media assets for email signatures with direct URLs
  // Must be registered BEFORE API auth middleware
  app.use('/a', assetProxyRoutes);

  // Tracking pixel endpoints - PUBLIC (no auth required)
  // These are loaded by email clients when recipients view emails
  // Keep at /api/t (not versioned - pixel URLs should be stable)
  app.use('/api/t', trackingRoutes);

  // API Key Authentication Middleware - runs before the session routes
  // This allows API key authentication to take priority
  app.use('/api/v1', authenticateApiKey);

  // Platform setup check middleware - this is the core routing logic
  // Mounted on /api/v1, so req.path is the path below it.
  const setupCheckMiddleware = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      const normalizedPath = req.path;

      // Skip setup check for health, organization setup, auth, and other setup endpoints
      if (normalizedPath.startsWith('/health') ||
        normalizedPath.startsWith('/organization/setup') ||
        normalizedPath.startsWith('/auth') ||
        normalizedPath.startsWith('/setup') ||
        normalizedPath.startsWith('/google-workspace') ||
        normalizedPath.startsWith('/modules') ||
        normalizedPath.startsWith('/docs') ||
        normalizedPath.startsWith('/openapi')) {
        return next();
      }

      const isPlatformSetup = await dbInitializer.isPlatformSetupComplete();

      if (!isPlatformSetup) {
        // If accessing /platform/* routes without setup, allow setup process
        if (normalizedPath.startsWith('/platform/') || normalizedPath === '/setup' || normalizedPath.startsWith('/setup/')) {
          return next();
        }

        // For any other route, return setup required
        if (onMtpPath(req.path)) {
          // The MTP surface's contract is frozen: its older body.
          return res.status(503).json({
            error: 'Platform setup required',
            setupUrl: '/platform/setup',
            message: 'Please complete platform setup before accessing this resource.',
            requestId: req.requestId,
          });
        }
        return fail(res, 503, 'setup_required', 'Complete platform setup before using this.', {
          setup_url: '/platform/setup',
        });
      }

      next();
    } catch {
      logger.error('The platform setup check failed', { requestId: req.requestId });
      if (onMtpPath(req.path)) {
        res.status(500).json({
          error: 'Platform setup check failed',
          message: 'Unable to determine platform setup status.',
          requestId: req.requestId,
        });
        return;
      }
      serverError(res, 'Unable to determine platform setup status.');
    }
  };

  app.use('/api/v1', setupCheckMiddleware);

  // =============================================================================
  // Custom 2FA Status Endpoint
  // =============================================================================
  // Whether the current user has 2FA on (routes/two-factor-status.ts).
  app.get('/api/v1/auth/two-factor/status', twoFactorStatus);

  // =============================================================================
  // API Routes
  // =============================================================================
  // Every API route is served under /api/v1. The only paths outside it are the
  // sign-in library (/api/auth), the tracking pixel (/api/t) and the signature
  // asset proxy (/a); __tests__/route-location.test.ts holds to that.
  // Order matters! More specific routes first

  // =============================================================================
  // Better Auth Handler - ENABLED (2025-12-26)
  // =============================================================================
  // Better-auth provides session-based authentication with httpOnly cookies,
  // the one way a person signs in. Passwords live in auth_accounts (migration 062).
  //
  // - POST /api/auth/sign-in/email - sign in (also two-factor, passkey, Google)
  // - POST /api/auth/sign-out - sign out
  // - GET /api/auth/get-session - the current session
  //
  // Other /api/v1/auth/* paths (setup-password, verify-setup-token, methods) are
  // Helios routes in routes/auth.routes.ts.
  const betterAuthPaths = ['/sign-in', '/sign-out', '/sign-up', '/get-session', '/session', '/error', '/callback', '/two-factor', '/passkey'];

  // Refused sign-in attempts are limited per address and per account on every
  // way in (middleware/sign-in-limits.ts), before the library or Helios's own
  // auth routes see the request.
  app.use(['/api/auth', '/api/v1/auth'], signInLimits());

  // The sign-in library limits attempts per visitor address, and reads that
  // address from a header. Give it the one Express worked out from TRUST_PROXY,
  // replacing anything the client sent under this name. Without it the library
  // has no address and counts every visitor's sign-ins in one shared bucket.
  function runAuthHandler(req: express.Request, res: express.Response) {
    req.headers[CLIENT_IP_HEADER] = req.ip || req.socket.remoteAddress || '';
    // The library reads a request as method and full address, built from these
    // headers. One that cannot be read that way is refused here.
    try {
      new Request(`${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}${req.url}`, { method: req.method });
    } catch {
      return badRequest(res, 'This request cannot be read. Check its method and its Host header.');
    }
    return authHandler(req, res);
  }
  app.all('/api/v1/auth/*', async (req, res, next) => {
    // Check if this is a better-auth path
    const path = req.path.replace('/api/v1/auth', '');
    const isBetterAuthPath = betterAuthPaths.some(p => path.startsWith(p));

    if (isBetterAuthPath) {
      // Rewrite URL from /api/v1/auth/* to /api/auth/* for better-auth
      req.url = req.url.replace('/api/v1/auth/', '/api/auth/');
      await runAuthHandler(req, res);
    } else {
      // Helios's own auth routes (routes/auth.routes.ts)
      next();
    }
  });
  app.all('/api/auth/*', (req, res) => runAuthHandler(req, res));

  // =============================================================================
  // Audit Middleware - Automatic API Request Logging
  // =============================================================================
  // Logs all mutating API requests (POST, PUT, PATCH, DELETE) to core's audit_logs.
  // This provides API-level audit coverage with the signed-in actor.
  // Combined with database triggers, this gives comprehensive audit trail:
  // - Middleware: WHO did WHAT via API (with full request context)
  // - Triggers: WHAT data changed in the database (with before/after values)
  const auditEnabled = process.env['AUDIT_LOGGING_ENABLED'] !== 'false';
  if (auditEnabled) {
    // Mounted once: '/api' covers '/api/v1' and the sign-in paths.
    app.use('/api', auditMiddleware);
    logger.info('🔍 Audit middleware enabled');
  }

  // The Google and Microsoft Graph proxies (/api/v1/google/*,
  // /api/v1/microsoft/graph/*) carry their full paths. They come before the
  // API router so the Microsoft one answers before the /microsoft router's own
  // sign-in check, which would refuse an API key.
  app.use(transparentProxyRouter);
  app.use(microsoftTransparentProxyRouter);

  // Every API router is mounted on one `apiRouter`, served at /api/v1.
  // Mount routers with a direct `apiRouter.use('/path', router)` call (one line
  // per router) rather than through a helper function, so static analysis can
  // follow each router back to the app-level middleware (rate limiting) above.
  const apiRouter = express.Router();
  app.use('/api/v1', apiRouter);

  // Dashboard
  apiRouter.use('/dashboard', dashboardRoutes);

  // Organization management routes (more specific first)
  apiRouter.use('/organization/api-keys', apiKeysRoutes);
  apiRouter.use('/organization/labels', labelsRoutes);
  apiRouter.use('/organization/workspaces', workspacesRoutes);
  apiRouter.use('/organization/groups', accessGroupsRoutes);
  // The address the groups API had before: say where it went, to a signed-in script that still calls it.
  apiRouter.use('/organization/access-groups', authenticateToken, (_req: express.Request, res: express.Response) => {
    notFound(res, 'The groups API is at /api/v1/organization/groups.');
  });
  apiRouter.use('/organization/security-events', securityEventsRoutes);
  apiRouter.use('/organization/security', securityRoutes);
  apiRouter.use('/organization/audit-logs', auditLogsRoutes);
  apiRouter.use('/organization/custom-fields', customFieldsRoutes);
  apiRouter.use('/organization/departments', departmentsRoutes);
  apiRouter.use('/organization/locations', locationsRoutes);
  apiRouter.use('/organization/cost-centers', costCentersRoutes);
  apiRouter.use('/organization/job-titles', jobTitlesRoutes);
  apiRouter.use('/organization/deleted-people', deletedPeopleRoutes);
  apiRouter.use('/organization/licenses', licensesRoutes);
  apiRouter.use('/organization/data-quality', dataQualityRoutes);
  apiRouter.use('/organization', orgChartRoutes);
  apiRouter.use('/organization', organizationRoutes);

  // Email features
  apiRouter.use('/email-security', emailSecurityRoutes);
  apiRouter.use('/signatures/v2/assignments', signatureAssignmentsRoutes);
  apiRouter.use('/signatures/sync', signatureSyncRoutes);
  apiRouter.use('/signatures/campaigns', signatureCampaignsRoutes);
  apiRouter.use('/signatures', signaturesRoutes);

  // Authentication & User
  apiRouter.use('/auth', authRoutes);
  apiRouter.use('/user', userRoutes);
  apiRouter.use('/user-preferences', userPreferencesRoutes);
  apiRouter.use('/me', meRoutes);

  // People & Bulk operations
  apiRouter.use('/people', peopleRoutes);
  apiRouter.use('/bulk', bulkOperationsRoutes);

  // Integrations
  apiRouter.use('/google-workspace', GoogleWorkspaceRoutes);
  // Group scenarios (D-048): create groups from a use case, apply and verify settings.
  apiRouter.use('/group-scenarios', groupScenariosRoutes);
  apiRouter.use('/microsoft', microsoftRoutes);
  apiRouter.use('/modules', modulesRoutes);

  // Media files & Lifecycle
  apiRouter.use('/media-files', mediaFilesRoutes);
  apiRouter.use('/lifecycle', lifecycleRoutes);
  // Training contract v1 (Phase 02 bone). Mounted BEFORE the local training routes so
  // /training/v1/* is not swallowed by a :param route on the content player. Inert until
  // an admin enables it per organization.
  apiRouter.use('/training/v1', trainingContractRoutes);
  apiRouter.use('/training', trainingRoutes);

  // Automation & Rules Engine
  apiRouter.use('/automation', automationRoutes);

  // Tracking Analytics (user and admin engagement stats). Mounted once: its routes
  // carry their full paths (/tracking/my-stats, /admin/tracking/..., /settings/tracking).
  // Mounting it under /settings and /admin as well served them at doubled paths
  // (/settings/settings/tracking) and left the real ones answering 404.
  apiRouter.use(trackingAnalyticsRoutes);

  // MTP (MSP multi-tenant portal) surface — pairing-key bearer auth only
  // (OpenSpec: mtp-integration). Handshake completes the single-use bind;
  // poll returns the directory/security aggregate.
  apiRouter.use('/mtp', mtpRoutes);

  // MCP (Model Context Protocol) for AI integration
  apiRouter.use('/mcp', mcpRoutes);

  // AI Assistant
  apiRouter.use('/ai', aiRoutes);

  // Help System (context-based help, works without AI)
  apiRouter.use('/help', helpRoutes);

  // External Sharing Audit (Google Drive)
  apiRouter.use('/external-sharing', externalSharingRoutes);

  // Login Activity (security monitoring)
  apiRouter.use('/login-activity', loginActivityRoutes);

  // Initial Passwords (for newly created users)
  apiRouter.use('/initial-passwords', initialPasswordsRoutes);

  // Feature Flags
  apiRouter.use('/organization/feature-flags', featureFlagsRoutes);

  // API Relay Authorization — admin authoring surface for the least-privilege
  // gate (config toggles + allow/deny rules). Enforcement itself lives in the
  // transparent proxy behind the `api_relay` feature flag.
  apiRouter.use('/organization/relay', relayRoutes);

  // Outgoing email (Settings > Email): provider settings, test send, send log.
  apiRouter.use('/settings/email', emailSettingsRoutes);
  apiRouter.use('/settings/google-sign-in', googleSignInSettingsRoutes);

  // Any other /api path, including the old unversioned ones, is not found.
  app.use('/api', (_req: express.Request, res: express.Response) => {
    notFound(res, 'No API endpoint at this path. API routes are under /api/v1.');
  });
}
