/**
 * Outgoing email: settings, sending, and the send log.
 *
 * Every email Helios sends goes through sendEmail() (or sendTestEmail() for the
 * Settings test button). Product emails reach sendEmail() through the outgoing
 * queue (services/email-queue.service.ts), which retries a failed send. This module is the only place that talks to the shared
 * @obilabs/email package, the same package Aegis and Web use, and it writes one
 * email_attempts row for every attempt, whether it worked or not.
 *
 * Storage (migration 115):
 *   email_settings  one row per organization; provider settings are encrypted
 *                   in config_envelope with the package's envelope helper under
 *                   EMAIL_ENCRYPTION_KEY (lib/email-envelope-key.ts).
 *   email_attempts  recipient, subject, purpose and outcome. Never the body,
 *                   never a credential. Kept 90 days.
 *
 * When email is not configured, sendEmail() returns
 * { success: false, error.code: 'email-not-configured' } and still records the
 * attempt, so callers can say honestly that nothing was sent.
 */
import {
  decryptConfig,
  encryptConfig,
  getProvider,
  PROVIDER_IDS,
  type EmailProvider,
  type ProviderId,
  type SendEmailInput,
  type SendEmailResult,
} from '@obilabs/email';
import { z } from 'zod';
import type { EmailSettings as CoreEmailSettings } from '@obilabs/core';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { emailEnvelopeKeys } from '../lib/email-envelope-key.js';
import { stripHtmlTags, decodeBasicEntities } from '../utils/html-text.js';

/** Provider config fields that are credentials: stored, never returned. */
export const SECRET_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  'password',
  'appPassword',
  'apiKey',
  'accessKeyId',
  'secretAccessKey',
]);

/** Send-log retention. */
const ATTEMPT_RETENTION_DAYS = 90;

/** Provider value recorded when nothing could be sent because email is not set up. */
const NOT_CONFIGURED_PROVIDER = 'none';

export const EMAIL_NOT_CONFIGURED_MESSAGE =
  'Email is not configured. An admin can set it up in Settings > Email.';

type Status = 'success' | 'failed';

interface EmailSettingsRow {
  organization_id: string;
  provider: ProviderId;
  config_envelope: string | null;
  from_address: string;
  from_name: string | null;
  reply_to: string | null;
  last_test_at: Date | null;
  last_test_status: Status | null;
  last_test_error_message: string | null;
  last_send_at: Date | null;
  last_send_status: Status | null;
  last_send_error_message: string | null;
}

/** Decrypted, ready-to-send settings. Server-side only: holds credentials. */
export interface EmailSettings {
  organizationId: string;
  provider: ProviderId;
  config: Record<string, unknown>;
  fromAddress: string;
  fromName: string | null;
  replyTo: string | null;
}

/** What the Settings screen gets. Never contains a credential. */
export interface EmailSettingsView {
  provider: ProviderId;
  configured: boolean;
  /** True when a saved config exists but cannot be decrypted (key changed). */
  configUnreadable: boolean;
  /** Non-secret provider fields (host, port, username, region, ...). */
  config: Record<string, unknown>;
  /** Which credential fields have a saved value. Values are never returned. */
  secretFields: Record<string, 'set'>;
  fromAddress: string;
  fromName: string | null;
  replyTo: string | null;
  lastTestAt: Date | null;
  lastTestStatus: Status | null;
  lastTestErrorMessage: string | null;
  lastSendAt: Date | null;
  lastSendStatus: Status | null;
  lastSendErrorMessage: string | null;
}

export interface EmailAttempt {
  id: string;
  provider: string;
  purpose: string | null;
  to_address: string;
  subject: string | null;
  status: Status;
  error_code: string | null;
  error_message: string | null;
  attempted_at: Date;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const optionalEmail = z
  .union([z.email(), z.literal('')])
  .nullish()
  .transform((v) => (v ? v : null));

const settingsBodySchema = z.object({
  provider: z.enum(PROVIDER_IDS as unknown as [ProviderId, ...ProviderId[]]),
  config: z.record(z.string(), z.unknown()).default({}),
  from_address: z.email(),
  from_name: z
    .string()
    .max(255)
    .nullish()
    .transform((v) => (v && v.trim() ? v.trim() : null)),
  reply_to: optionalEmail,
});

export interface ValidatedEmailSettings {
  provider: ProviderId;
  config: Record<string, unknown>;
  fromAddress: string;
  fromName: string | null;
  replyTo: string | null;
}

export type ValidationResult =
  | { ok: true; value: ValidatedEmailSettings }
  | { ok: false; errors: Array<{ field: string; message: string }> };

/**
 * Validate a save request with the package's per-provider schema.
 *
 * A credential field left blank keeps the value already saved for the same
 * provider, so an admin can change the sender or host without retyping the
 * password. Switching provider never carries credentials across.
 */
export function validateEmailSettingsInput(
  body: unknown,
  stored?: { provider: ProviderId; config: Record<string, unknown> } | null,
): ValidationResult {
  const parsed = settingsBodySchema.safeParse(body ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => ({
        field: i.path.join('.') || 'body',
        message: i.message,
      })),
    };
  }
  const { provider, from_address, from_name, reply_to } = parsed.data;

  // Blank form fields mean "not given". Object.fromEntries defines own
  // properties, so a key such as "__proto__" stays an ordinary key; the
  // provider schema then drops any key it does not know.
  const config: Record<string, unknown> = Object.fromEntries(
    Object.entries(parsed.data.config).filter(([, v]) => v !== '' && v !== null && v !== undefined),
  );
  if (stored && stored.provider === provider) {
    for (const field of SECRET_CONFIG_FIELDS) {
      if (config[field] === undefined && stored.config[field] !== undefined) {
        config[field] = stored.config[field];
      }
    }
  }

  const cfg = getProvider(provider).configSchema.safeParse(config);
  if (!cfg.success) {
    return {
      ok: false,
      errors: cfg.error.issues.map((i: { path: PropertyKey[]; message: string }) => ({
        field: ['config', ...i.path.map(String)].join('.'),
        message: i.message,
      })),
    };
  }
  return {
    ok: true,
    value: {
      provider,
      config: cfg.data as Record<string, unknown>,
      fromAddress: from_address,
      fromName: from_name,
      replyTo: reply_to,
    },
  };
}

// ---------------------------------------------------------------------------
// Reading and saving settings
// ---------------------------------------------------------------------------

/**
 * Core email_settings records outcomes as 'success' | 'failure' in
 * last_*_outcome / last_*_error; Helios answers 'success' | 'failed' as
 * last_*_status / last_*_error_message.
 */
const STATUS_COLUMNS = `last_test_at,
            CASE last_test_outcome WHEN 'failure' THEN 'failed' ELSE last_test_outcome END AS last_test_status,
            last_test_error AS last_test_error_message,
            last_send_at,
            CASE last_send_outcome WHEN 'failure' THEN 'failed' ELSE last_send_outcome END AS last_send_status,
            last_send_error AS last_send_error_message`;

/** The core outcome for a Helios status. */
function outcome(status: Status): 'success' | 'failure' {
  return status === 'success' ? 'success' : 'failure';
}

async function loadRow(organizationId: string): Promise<EmailSettingsRow | null> {
  const result = await db.query(
    `SELECT organization_id, provider, config_envelope, from_address, from_name, reply_to,
            ${STATUS_COLUMNS}
       FROM email_settings
      WHERE organization_id = $1`,
    [organizationId],
  );
  if (result.rows[0]) return result.rows[0];
  // A fresh install configured with SMTP_* gets its row as soon as the
  // organization exists, without waiting for the next restart.
  if (await importLegacySmtpEnv() === 'imported') {
    const again = await db.query(
      `SELECT organization_id, provider, config_envelope, from_address, from_name, reply_to,
              ${STATUS_COLUMNS}
         FROM email_settings
        WHERE organization_id = $1`,
      [organizationId],
    );
    return again.rows[0] ?? null;
  }
  return null;
}

/** The core columns of email_settings (core emailSettings: the config is never returned). */
const CORE_EMAIL_COLUMNS = `provider, config_envelope IS NOT NULL AS has_config, from_address, from_name, reply_to,
            last_test_at, last_test_outcome, last_test_error,
            last_send_at, last_send_outcome, last_send_error,
            queue_paused_at, queue_paused_by, queue_rate_per_minute, updated_at, updated_by`;

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : new Date(value as string | Date).toISOString();
}

/**
 * The organization's email settings in core's emailSettings shape (core
 * settings.email.get), or null before the first save.
 */
export async function getEmailSettingsCore(organizationId: string): Promise<CoreEmailSettings | null> {
  // loadRow also imports SMTP_* settings on a fresh install.
  if (!(await loadRow(organizationId))) return null;
  const result = await db.query(
    `SELECT ${CORE_EMAIL_COLUMNS} FROM email_settings WHERE organization_id = $1`,
    [organizationId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    provider: row.provider,
    has_config: Boolean(row.has_config),
    from_address: row.from_address,
    from_name: row.from_name ?? null,
    reply_to: row.reply_to ?? null,
    last_test_at: isoOrNull(row.last_test_at),
    last_test_outcome: row.last_test_outcome ?? null,
    last_test_error: row.last_test_error ?? null,
    last_send_at: isoOrNull(row.last_send_at),
    last_send_outcome: row.last_send_outcome ?? null,
    last_send_error: row.last_send_error ?? null,
    queue_paused_at: isoOrNull(row.queue_paused_at),
    queue_paused_by: row.queue_paused_by ?? null,
    queue_rate_per_minute: Number(row.queue_rate_per_minute),
    updated_at: new Date(row.updated_at).toISOString(),
    updated_by: row.updated_by ?? null,
  };
}

function decryptRow(row: EmailSettingsRow): Record<string, unknown> | null {
  if (!row.config_envelope) return null;
  try {
    const config = decryptConfig(row.config_envelope, emailEnvelopeKeys());
    return config && typeof config === 'object' ? (config as Record<string, unknown>) : null;
  } catch (error: any) {
    logger.error('Email settings could not be decrypted', {
      organizationId: row.organization_id,
      error: error?.message,
    });
    return null;
  }
}

/** Decrypted settings, or null when email is not configured. Never throws. */
export async function getEmailSettings(organizationId: string): Promise<EmailSettings | null> {
  try {
    const row = await loadRow(organizationId);
    if (!row) return null;
    const config = decryptRow(row);
    if (!config) return null;
    return {
      organizationId: row.organization_id,
      provider: row.provider,
      config,
      fromAddress: row.from_address,
      fromName: row.from_name,
      replyTo: row.reply_to,
    };
  } catch (error: any) {
    logger.error('Failed to load email settings', { organizationId, error: error?.message });
    return null;
  }
}

export async function isEmailConfigured(organizationId: string): Promise<boolean> {
  return (await getEmailSettings(organizationId)) !== null;
}

/** Settings for the admin screen, with every credential removed. */
export async function getEmailSettingsView(organizationId: string): Promise<EmailSettingsView> {
  const row = await loadRow(organizationId);
  if (!row) {
    return {
      provider: 'gmail-relay',
      configured: false,
      configUnreadable: false,
      config: {},
      secretFields: {},
      fromAddress: '',
      fromName: null,
      replyTo: null,
      lastTestAt: null,
      lastTestStatus: null,
      lastTestErrorMessage: null,
      lastSendAt: null,
      lastSendStatus: null,
      lastSendErrorMessage: null,
    };
  }
  const decrypted = decryptRow(row);
  const config: Record<string, unknown> = {};
  const secretFields: Record<string, 'set'> = {};
  for (const [k, v] of Object.entries(decrypted ?? {})) {
    if (SECRET_CONFIG_FIELDS.has(k)) {
      if (v !== undefined && v !== null && v !== '') secretFields[k] = 'set';
    } else {
      config[k] = v;
    }
  }
  return {
    provider: row.provider,
    configured: decrypted !== null,
    configUnreadable: row.config_envelope !== null && decrypted === null,
    config,
    secretFields,
    fromAddress: row.from_address,
    fromName: row.from_name,
    replyTo: row.reply_to,
    lastTestAt: row.last_test_at,
    lastTestStatus: row.last_test_status,
    lastTestErrorMessage: row.last_test_error_message,
    lastSendAt: row.last_send_at,
    lastSendStatus: row.last_send_status,
    lastSendErrorMessage: row.last_send_error_message,
  };
}

/** The stored provider and decrypted config, for merging blank credential fields. */
export async function getStoredConfig(
  organizationId: string,
): Promise<{ provider: ProviderId; config: Record<string, unknown> } | null> {
  const settings = await getEmailSettings(organizationId);
  return settings ? { provider: settings.provider, config: settings.config } : null;
}

/** Encrypt and save validated settings (insert or update the organization's row). */
export async function saveEmailSettings(
  organizationId: string,
  value: ValidatedEmailSettings,
  updatedBy: string | null = null,
): Promise<void> {
  const envelope = encryptConfig(value.config, emailEnvelopeKeys());
  await db.query(
    `INSERT INTO email_settings (
       organization_id, provider, config_envelope, from_address, from_name, reply_to, updated_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (organization_id) DO UPDATE SET
       provider = EXCLUDED.provider,
       config_envelope = EXCLUDED.config_envelope,
       from_address = EXCLUDED.from_address,
       from_name = EXCLUDED.from_name,
       reply_to = EXCLUDED.reply_to,
       updated_by = EXCLUDED.updated_by`,
    [organizationId, value.provider, envelope, value.fromAddress, value.fromName, value.replyTo, updatedBy],
  );
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export interface SendEmailRequest {
  organizationId: string;
  to: string;
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string;
  /** What the message is, for the send log: password_setup, lifecycle_notification, ... */
  purpose: string;
  /** The queue job this attempt is for, kept in the send log (queue_job_id). */
  queueItemId?: string;
}

function htmlToText(html: string): string {
  return decodeBasicEntities(stripHtmlTags(html)).trim();
}

async function deliver(
  request: SendEmailRequest,
  kind: 'send' | 'test',
): Promise<SendEmailResult> {
  const settings = await getEmailSettings(request.organizationId);
  if (!settings) {
    const result: SendEmailResult = {
      success: false,
      error: { code: 'email-not-configured', message: EMAIL_NOT_CONFIGURED_MESSAGE },
    };
    await recordAttempt(request, NOT_CONFIGURED_PROVIDER, result, kind);
    return result;
  }

  const provider = getProvider(settings.provider) as EmailProvider<unknown>;
  const input: SendEmailInput = {
    to: request.to,
    subject: request.subject,
    html: request.html,
    text: request.text ?? (request.html ? htmlToText(request.html) : undefined),
    from: { address: settings.fromAddress, name: settings.fromName ?? undefined },
    replyTo: request.replyTo ?? settings.replyTo ?? undefined,
  };

  let result: SendEmailResult;
  try {
    result = await provider.sendEmail(input, settings.config);
  } catch (error: any) {
    // Providers must not throw; record it as a failure if one does.
    result = { success: false, error: { code: 'provider-threw', message: String(error?.message ?? error) } };
  }

  await recordAttempt(request, settings.provider, result, kind);
  if (result.success) {
    logger.info('Email sent', {
      organizationId: request.organizationId,
      purpose: request.purpose,
      provider: settings.provider,
    });
  } else {
    logger.warn('Email not sent', {
      organizationId: request.organizationId,
      purpose: request.purpose,
      provider: settings.provider,
      code: result.error?.code,
    });
  }
  return result;
}

/**
 * Send one email through the organization's configured provider and record the
 * attempt. Never throws.
 */
export async function sendEmail(request: SendEmailRequest): Promise<SendEmailResult> {
  try {
    return await deliver(request, 'send');
  } catch (error: any) {
    logger.error('Email send failed unexpectedly', {
      organizationId: request.organizationId,
      purpose: request.purpose,
      error: error?.message,
    });
    return { success: false, error: { code: 'send-error', message: 'The email could not be sent.' } };
  }
}

/**
 * Settings > Email > Send test email. Recorded in the send log and in
 * last_test_*, and never changes last_send_* (which reflects real traffic).
 */
export async function sendTestEmail(organizationId: string, to: string): Promise<SendEmailResult> {
  const settings = await getEmailSettings(organizationId);
  const via = settings ? `${settings.fromAddress} via ${settings.provider}` : 'Helios';
  const result = await deliver(
    {
      organizationId,
      to,
      purpose: 'test',
      subject: 'Helios email test',
      text:
        `This is a test email sent from ${via}.\n\n` +
        'If you received it, Helios can send email. There is nothing else to do.',
    },
    'test',
  );
  try {
    await db.query(
      `UPDATE email_settings
          SET last_test_at = NOW(),
              last_test_outcome = $2,
              last_test_error = $3
        WHERE organization_id = $1`,
      [organizationId, result.success ? 'success' : 'failure', result.error?.message ?? null],
    );
  } catch (error: any) {
    logger.error('Failed to record email test result', { organizationId, error: error?.message });
  }
  return result;
}

async function recordAttempt(
  request: SendEmailRequest,
  provider: string,
  result: SendEmailResult,
  kind: 'send' | 'test',
): Promise<void> {
  const status: Status = result.success ? 'success' : 'failed';
  try {
    await db.query(
      `INSERT INTO email_attempts (
         organization_id, provider, purpose, to_address, subject, status,
         error_code, error_message, provider_message_id, queue_job_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        request.organizationId,
        provider,
        request.purpose,
        request.to,
        request.subject,
        status,
        result.error?.code ?? null,
        result.error?.message ?? null,
        result.providerMessageId ?? null,
        request.queueItemId ?? null,
      ],
    );
    if (kind === 'send') {
      await db.query(
        `UPDATE email_settings
            SET last_send_at = NOW(),
                last_send_outcome = $2,
                last_send_error = $3
          WHERE organization_id = $1`,
        [request.organizationId, outcome(status), result.error?.message ?? null],
      );
    }
    await db.query(
      `DELETE FROM email_attempts
        WHERE organization_id = $1
          AND attempted_at < NOW() - ($2 || ' days')::interval`,
      [request.organizationId, String(ATTEMPT_RETENTION_DAYS)],
    );
  } catch (error: any) {
    // The send itself already happened (or failed); a log write failure must
    // not change what the caller is told.
    logger.error('Failed to record email attempt', {
      organizationId: request.organizationId,
      purpose: request.purpose,
      error: error?.message,
    });
  }
}

/** Most recent attempts first, for Settings > Email. */
export async function listRecentAttempts(organizationId: string, limit = 25): Promise<EmailAttempt[]> {
  const capped = Math.min(Math.max(Math.trunc(limit) || 25, 1), 100);
  const result = await db.query(
    `SELECT id, provider, purpose, to_address, subject, status, error_code, error_message, attempted_at
       FROM email_attempts
      WHERE organization_id = $1
      ORDER BY attempted_at DESC
      LIMIT $2`,
    [organizationId, capped],
  );
  return result.rows.map((r: any) => ({
    id: r.id,
    provider: r.provider,
    purpose: r.purpose,
    to_address: r.to_address,
    subject: r.subject,
    status: r.status,
    error_code: r.error_code,
    error_message: r.error_message,
    attempted_at: r.attempted_at,
  }));
}

// ---------------------------------------------------------------------------
// One-time import of SMTP_* environment settings
// ---------------------------------------------------------------------------

export type LegacyImportOutcome =
  | 'imported'
  | 'skipped-no-env'
  | 'skipped-no-organization'
  | 'skipped-exists'
  | 'skipped-invalid';

let importDone = false;

/**
 * Before migration 115, Helios sent email with SMTP_* environment values. On
 * the first start after upgrading (and only while no email_settings row
 * exists) those values become the organization's saved "Custom SMTP" settings,
 * encrypted like any other. After that the environment is not read again.
 */
export async function importLegacySmtpEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<LegacyImportOutcome> {
  if (importDone) return 'skipped-exists';
  const host = env.SMTP_HOST?.trim();
  if (!host) {
    importDone = true;
    return 'skipped-no-env';
  }

  const org = await db.query('SELECT id, domain FROM organizations ORDER BY created_at LIMIT 1');
  const organization = org.rows[0];
  if (!organization) return 'skipped-no-organization';

  const existing = await db.query('SELECT 1 FROM email_settings WHERE organization_id = $1', [
    organization.id,
  ]);
  if (existing.rows.length > 0) {
    importDone = true;
    return 'skipped-exists';
  }

  const fromAddress =
    env.SMTP_FROM?.trim() || (organization.domain ? `noreply@${organization.domain}` : '');
  const validated = validateEmailSettingsInput({
    provider: 'smtp',
    config: {
      host,
      port: Number(env.SMTP_PORT || 587),
      secure: env.SMTP_SECURE === 'true',
      username: env.SMTP_USER?.trim() || undefined,
      password: env.SMTP_PASS || undefined,
    },
    from_address: fromAddress,
    from_name: env.SMTP_FROM_NAME?.trim() || null,
  });
  importDone = true;
  if (validated.ok === false) {
    logger.warn('SMTP_* environment settings were not imported: they are incomplete or invalid. Set up email in Settings > Email.', {
      fields: validated.errors.map((e) => e.field),
    });
    return 'skipped-invalid';
  }

  const envelope = encryptConfig(validated.value.config, emailEnvelopeKeys());
  const inserted = await db.query(
    `INSERT INTO email_settings (organization_id, provider, config_envelope, from_address, from_name)
     VALUES ($1, 'smtp', $2, $3, $4)
     ON CONFLICT (organization_id) DO NOTHING
     RETURNING organization_id`,
    [organization.id, envelope, validated.value.fromAddress, validated.value.fromName],
  );
  if (inserted.rows.length === 0) return 'skipped-exists';
  logger.info(
    'Imported the SMTP_* environment settings into Settings > Email. They are now stored encrypted in the database; ' +
      'change them in Settings > Email. The SMTP_* variables are no longer read and can be removed.',
    { host },
  );
  return 'imported';
}

/** Test hook: forget that the import already ran in this process. */
export function resetLegacyImportForTests(): void {
  importDone = false;
}
