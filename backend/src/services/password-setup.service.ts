import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import crypto from 'crypto';
import { sendEmail } from './email-delivery.service.js';
import {
  enqueueEmail,
  registerEmailIntent,
  type DeliveryOutcome,
  type EmailOutcome,
  type QueueItem,
} from './email-queue.service.js';
import { dedupeKey } from '../lib/email-queue-policy.js';
import { appUrl } from '../config/public-address.js';
import { hashSetupToken, setupLinkFor, cancelUnusedSetupLinks } from '../lib/setup-link.js';
import { maySetPassword } from '../lib/session-gate.js';
import { pinnedProviderKey } from '../lib/accounts.js';

/** The queue purpose of the account setup (and reset) link email. */
export const PASSWORD_SETUP_PURPOSE = 'password_setup';

interface PasswordSetupToken {
  id: string;
  userId: string;
  token: string;
  expiresAt: Date;
  used: boolean;
}

export class PasswordSetupService {
  /**
   * Generate a secure random token
   */
  private static generateToken(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Create a password setup token for a user. Only its SHA-256 is stored
   * (lib/setup-link.ts); the token itself is returned for the link and kept
   * nowhere. createdBy is the person who sent the link.
   */
  static async createSetupLinkToken(
    userId: string,
    expiryHours: number = 48,
    createdBy?: string
  ): Promise<string> {
    try {
      const token = this.generateToken();
      const expiresAt = new Date(Date.now() + expiryHours * 60 * 60 * 1000);

      await db.query(
        `INSERT INTO password_setup_tokens (account_id, token_hash, expires_at, created_by)
         VALUES ($1, $2, $3, $4)`,
        [userId, hashSetupToken(token), expiresAt, createdBy || null]
      );

      logger.info('Password setup token created', {
        userId,
        expiresAt,
        expiryHours
      });

      return token;

    } catch (error: any) {
      logger.error('Failed to create password setup token', {
        error: error.message,
        userId
      });
      throw error;
    }
  }

  /**
   * Verify a password setup token: known, not used, not expired, and the
   * person it belongs to has not been suspended, blocked or deleted.
   */
  static async verifyToken(token: string): Promise<{ valid: boolean; userId?: string; error?: string }> {
    try {
      const result = await db.query(
        `SELECT t.account_id AS user_id, t.expires_at, t.used,
                a.status AS account_status, p.deleted_at AS person_deleted_at
         FROM password_setup_tokens t
         JOIN accounts a ON a.id = t.account_id
         JOIN people p ON p.id = a.person_id
         WHERE t.token_hash = $1`,
        [hashSetupToken(token)]
      );

      if (result.rows.length === 0) {
        return { valid: false, error: 'Invalid token' };
      }

      const tokenData = result.rows[0];

      if (tokenData.used) {
        return { valid: false, error: 'Token already used' };
      }

      if (new Date(tokenData.expires_at) < new Date()) {
        return { valid: false, error: 'Token expired' };
      }

      if (!maySetPassword(tokenData)) {
        return {
          valid: false,
          error: 'This account is not active, so this link cannot be used. Ask your administrator.',
        };
      }

      return { valid: true, userId: tokenData.user_id };

    } catch (error: any) {
      logger.error('Failed to verify token', { error: error.message });
      return { valid: false, error: 'Token verification failed' };
    }
  }

  /**
   * Mark a token as used
   */
  static async markTokenAsUsed(token: string): Promise<void> {
    try {
      await db.query(
        `UPDATE password_setup_tokens
         SET used = true, used_at = NOW()
         WHERE token_hash = $1`,
        [hashSetupToken(token)]
      );

      // No part of the token is logged.
      logger.info('Password setup token marked as used');

    } catch (error: any) {
      logger.error('Failed to mark token as used', { error: error.message });
      throw error;
    }
  }

  /**
   * Queue the password setup email for a person: a link, to the given
   * address, where they choose their own password. Nothing secret is queued:
   * the row holds the person, the address and the link's lifetime, and the
   * link itself is made when the email is sent (deliverPasswordSetupEmail).
   *
   * Returns where the email stands. Only `sent` means the provider accepted
   * it; `queued` means it has not gone yet and the queue will keep trying.
   * A second request while one is still waiting adds nothing (`duplicate`).
   * skipIfSentWithinHours also treats a link sent that recently as done, for
   * automated callers such as an onboarding run again.
   */
  static async sendPasswordSetupEmail(
    userId: string,
    organizationId: string,
    alternateEmail: string,
    expiryHours: number = 48,
    sentBy?: string,
    options: { skipIfSentWithinHours?: number } = {}
  ): Promise<EmailOutcome> {
    return enqueueEmail({
      organizationId,
      purpose: PASSWORD_SETUP_PURPOSE,
      to: alternateEmail,
      subjectUserId: userId,
      inputs: { expiryHours },
      dedupeKey: dedupeKey(PASSWORD_SETUP_PURPOSE, userId),
      priority: 'critical',
      requestedBy: sentBy ?? null,
      skipIfSentWithinHours: options.skipIfSentWithinHours,
    });
  }

  /**
   * Build and send one queued password setup email, at send time and from
   * the database as it is now. The token is minted here, so it exists only
   * in the email that goes out; only its SHA-256 is stored. If the person is
   * gone, suspended or blocked by now, nothing is sent.
   *
   * After a send that worked, the earlier links the person has not used stop
   * working. After one that failed, this attempt's link is removed and the
   * earlier links are left as they were.
   */
  static async deliverPasswordSetupEmail(item: QueueItem): Promise<DeliveryOutcome> {
    const userId = item.subjectUserId;
    if (!userId) return { cancelled: 'The person this email was for no longer exists.' };
    const userResult = await db.query(
      `SELECT email, first_name, account_status, deleted_at AS person_deleted_at
         FROM person_directory WHERE id = $1`,
      [userId]
    );
    const user = userResult.rows[0];
    if (!user) return { cancelled: 'The person this email was for no longer exists.' };
    if (!maySetPassword(user)) {
      return { cancelled: 'The person is suspended, blocked or deleted, so no setup link was sent.' };
    }
    // An account that signs in with Google never has a Helios password.
    const provider = await pinnedProviderKey(userId);
    if (provider && provider !== 'credential') {
      return { cancelled: 'The person signs in with Google, so no password setup link was sent.' };
    }

    const requested = Number(item.inputs['expiryHours']);
    const expiryHours = Number.isFinite(requested) && requested > 0 ? requested : 48;

    const token = await this.createSetupLinkToken(userId, expiryHours, item.requestedBy ?? undefined);
    const tokenHash = hashSetupToken(token);
    let result;
    try {
      // Token in the fragment: lib/setup-link.ts
      const setupLink = setupLinkFor(appUrl() || 'http://localhost:3000', token);
      const message = await this.buildPasswordSetupEmail(item.organizationId, user.first_name, setupLink, expiryHours);
      result = await sendEmail({
        organizationId: item.organizationId,
        to: item.toEmail,
        subject: message.subject,
        html: message.html,
        text: message.text,
        purpose: PASSWORD_SETUP_PURPOSE,
        queueItemId: item.id,
      });
    } catch (error: any) {
      result = { success: false, error: { code: 'send-error', message: 'The email could not be built or sent.' } };
      logger.error('Password setup email could not be built or sent', { userId, error: error?.message });
    }

    if (result.success) {
      // The person now holds this link: the earlier ones they have not used
      // stop working. The link has gone out either way, so a failure here is
      // logged and the send is still reported as sent.
      try {
        await cancelUnusedSetupLinks(userId, tokenHash);
      } catch (error: any) {
        logger.error('Earlier password setup links could not be cancelled', { userId, error: error.message });
      }
      logger.info('Password setup email sent', { userId });
      return { sent: true };
    }

    // Nobody received this link, so it is removed; the earlier links are left.
    await db.query(
      'DELETE FROM password_setup_tokens WHERE token_hash = $1 AND used IS NOT TRUE',
      [tokenHash]
    );
    logger.warn('Password setup email not sent', { userId, code: result.error?.code });
    return {
      sent: false,
      code: result.error?.code ?? 'send-failed',
      message: result.error?.message ?? 'The email could not be sent.',
    };
  }

  /**
   * Subject and body of the password setup email. An active org-specific
   * `password_setup` row in email_templates (template_key, subject, body_html)
   * overrides the built-in text. Variables: {firstName}, {setupLink},
   * {expiryHours}, {organizationName}.
   */
  static async buildPasswordSetupEmail(
    organizationId: string,
    firstName: string,
    setupLink: string,
    expiryHours: number
  ): Promise<{ subject: string; html: string; text?: string }> {
    const orgResult = await db.query('SELECT name FROM organizations WHERE id = $1', [organizationId]);
    const organizationName = orgResult.rows[0]?.name || 'Helios';

    const templateResult = await db.query(
      `SELECT subject, body_html FROM email_templates
       WHERE organization_id = $1
         AND template_key = 'password_setup'
         AND is_active = true
       LIMIT 1`,
      [organizationId]
    );

    const variables: Record<string, string> = {
      firstName: firstName || '',
      setupLink,
      expiryHours: expiryHours.toString(),
      organizationName,
    };
    const fill = (text: string, escape = false) =>
      Object.entries(variables).reduce(
        (out, [key, value]) =>
          out.split(`{${key}}`).join(escape ? escapeHtml(value) : value),
        text
      );

    if (templateResult.rows.length > 0) {
      return {
        subject: fill(templateResult.rows[0].subject),
        html: fill(templateResult.rows[0].body_html, true),
      };
    }

    const text = fill(
      [
        'Hi {firstName},',
        '',
        'Your account has been created. Open the link below to set your password:',
        '',
        '{setupLink}',
        '',
        'This link will expire in {expiryHours} hours.',
        '',
        'Best regards,',
        '{organizationName} Team',
        '',
        "If you didn't expect this account, you can ignore this email.",
      ].join('\n')
    );
    return {
      subject: fill('Set up your {organizationName} account'),
      html: passwordSetupHtml(text, setupLink),
      text,
    };
  }

  /**
   * Clean up expired tokens (should be run periodically)
   */
  static async cleanupExpiredTokens(): Promise<number> {
    try {
      const result = await db.query(
        `DELETE FROM password_setup_tokens
         WHERE expires_at < NOW() OR (used = true AND used_at < NOW() - INTERVAL '7 days')
         RETURNING id`
      );

      const deletedCount = result.rowCount || 0;

      logger.info('Cleaned up expired password setup tokens', { deletedCount });

      return deletedCount;

    } catch (error: any) {
      logger.error('Failed to cleanup expired tokens', { error: error.message });
      return 0;
    }
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** HTML part of the built-in password setup email: the text, with the link as a button. */
function passwordSetupHtml(text: string, setupLink: string): string {
  const paragraphs = text
    .split('\n')
    .map((line) =>
      line === setupLink
        ? `<p><a href="${escapeHtml(setupLink)}" style="display:inline-block;padding:12px 24px;background-color:#667eea;color:#ffffff;text-decoration:none;border-radius:6px;">Set My Password</a></p>`
        : `<p>${escapeHtml(line)}</p>`
    )
    .join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head>` +
    `<body style="font-family:Arial,sans-serif;line-height:1.6;color:#333333;">` +
    `<div style="max-width:600px;margin:0 auto;padding:20px;">${paragraphs}</div></body></html>`;
}

// The setup email is built at send time by this module, wherever it was queued.
registerEmailIntent(PASSWORD_SETUP_PURPOSE, (item) => PasswordSetupService.deliverPasswordSetupEmail(item));
