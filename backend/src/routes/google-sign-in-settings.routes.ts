/**
 * Settings > Security > Sign in with Google (D-084). Admin only.
 *
 *   GET    /   status: on or off, where the client comes from, the redirect URI
 *              to register, and the Cloud project for the links. Never the secret.
 *   PUT    /   upload the client file Google offers for download ({ file: "<json text>" }).
 *   DELETE /   remove the client saved in Settings.
 *
 * A change takes effect at once: the sign-in library is rebuilt (reloadAuth).
 */
import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { reloadAuth } from '../lib/auth.js';
import {
  googleSignInView, saveClientFile, removeClient, GoogleSignInSettingsError,
} from '../services/google-sign-in-settings.service.js';
import { securityAudit } from '../services/security-audit.service.js';
import { logger } from '../utils/logger.js';

const router = Router();
const MAX_FILE_CHARS = 20_000;

router.get('/', requirePermission('settings:read'), async (req: Request, res: Response) => {
  try {
    return res.json({ success: true, data: await googleSignInView(req.user!.organizationId) });
  } catch (error: any) {
    logger.error('Could not read Sign in with Google settings', { error: error?.message });
    return res.status(500).json({ success: false, error: 'Could not read the Sign in with Google settings.' });
  }
});

router.put('/', requirePermission('admin:full'), async (req: Request, res: Response) => {
  const organizationId = req.user!.organizationId;
  const file = req.body?.file;
  if (typeof file !== 'string' || !file.trim() || file.length > MAX_FILE_CHARS) {
    return res.status(400).json({ success: false, error: 'Upload the JSON file Google offers to download after creating the client.' });
  }
  try {
    const { warning, clientId } = await saveClientFile(organizationId, req.user?.userId, file);
    await reloadAuth();
    await securityAudit.log({
      organizationId,
      actorId: req.user?.userId, actorEmail: req.user?.email, actorIp: req.ip,
      action: 'settings.google_sign_in.update', actionCategory: 'admin',
      targetType: 'google_sign_in', targetIdentifier: clientId,
      outcome: 'success',
      changesAfter: { clientId, redirectUriListed: !warning },
    });
    return res.json({ success: true, data: { ...(await googleSignInView(organizationId)), warning } });
  } catch (error: any) {
    if (error instanceof GoogleSignInSettingsError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    logger.error('Could not save Sign in with Google settings', { error: error?.message });
    return res.status(500).json({ success: false, error: 'The client could not be saved; nothing was changed.' });
  }
});

router.delete('/', requirePermission('admin:full'), async (req: Request, res: Response) => {
  const organizationId = req.user!.organizationId;
  try {
    const removed = await removeClient(organizationId);
    await reloadAuth();
    await securityAudit.log({
      organizationId,
      actorId: req.user?.userId, actorEmail: req.user?.email, actorIp: req.ip,
      action: 'settings.google_sign_in.delete', actionCategory: 'admin',
      targetType: 'google_sign_in',
      outcome: removed ? 'success' : 'failure',
      errorMessage: removed ? undefined : 'No client was saved in Settings',
    });
    return res.json({ success: true, data: await googleSignInView(organizationId) });
  } catch (error: any) {
    logger.error('Could not remove Sign in with Google settings', { error: error?.message });
    return res.status(500).json({ success: false, error: 'The client could not be removed.' });
  }
});

export default router;
