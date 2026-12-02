import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import crypto from 'crypto';
import { sendEmail } from './email-delivery.service.js';
import { appUrl } from '../config/public-address.js';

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
   * Create a password setup token for a user
   */
  static async createPasswordSetupToken(
    userId: string,
    expiryHours: number = 48,
    createdBy?: string
  ): Promise<string> {
    try {
      const token = this.generateToken();
      const expiresAt = new Date(Date.now() + expiryHours * 60 * 60 * 1000);

      await db.query(
        `INSERT INTO password_setup_tokens (user_id, token, expires_at, created_by)
         VALUES ($1, $2, $3, $4)`,
        [userId, token, expiresAt, createdBy || null]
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
   * Verify a password setup token
   */
  static async verifyToken(token: string): Promise<{ valid: boolean; userId?: string; error?: string }> {
    try {
      const result = await db.query(
        `SELECT id, user_id, expires_at, used
         FROM password_setup_tokens
         WHERE token = $1`,
        [token]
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
         WHERE token = $1`,
        [token]
      );

      logger.info('Password setup token marked as used', { token: token.substring(0, 10) + '...' });

    } catch (error: any) {
      logger.error('Failed to mark token as used', { error: error.message });
      throw error;
    }
  }

  /**
   * Send password setup email
   */
  static async sendPasswordSetupEmail(
    userId: string,
    organizationId: string,
    alternateEmail: string,
    expiryHours: number = 48
  ): Promise<boolean> {
    try {
      // Get user info
      const userResult = await db.query(
        'SELECT email, first_name FROM organization_users WHERE id = $1',
        [userId]
      );

      if (userResult.rows.length === 0) {
        throw new Error('User not found');
      }

      const user = userResult.rows[0];

      // Create token
      const token = await this.createPasswordSetupToken(userId, expiryHours);

      // Build setup link
      const baseUrl = appUrl() || 'http://localhost:3000';
      const setupLink = `${baseUrl}/setup-password?token=${token}`;

      // Send email (records an email_attempts row either way). When email is
      // not configured this returns false and the caller says so.
      const message = await this.buildPasswordSetupEmail(
        organizationId,
        user.first_name,
        setupLink,
        expiryHours
      );
      const result = await sendEmail({
        organizationId,
        to: alternateEmail,
        subject: message.subject,
        html: message.html,
        text: message.text,
        purpose: 'password_setup',
      });

      if (result.success) {
        logger.info('Password setup email sent', { userId });
      } else {
        logger.warn('Password setup email not sent', { userId, code: result.error?.code });
      }

      return result.success;

    } catch (error: any) {
      logger.error('Failed to send password setup email', {
        error: error.message,
        userId
      });
      return false;
    }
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
