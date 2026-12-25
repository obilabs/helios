/**
 * Mail Search (D-083, D-050).
 *
 * An admin names a message (sender, subject or message ID, optionally a date
 * range). Helios looks for it in every active mailbox and records what it found
 * as a job. The admin then moves chosen copies to Trash, or back out of Trash.
 *
 * Rules this module keeps:
 * - Only the opt-in `gmail.modify` scope is used, minted per mailbox for the
 *   Gmail messages paths only (googleScopesForPath). Never the full mail scope,
 *   so permanent delete is not possible from here.
 * - Only headers are read (From, Subject, Date, Message-ID). Bodies are never
 *   requested, shown or stored.
 * - Only copies a job found can be moved, so nothing outside a reviewed search
 *   is touched.
 * - Every search, removal and restore is written to the audit log before it
 *   happens (D-072 tier 1). If that write fails, the act is refused.
 */
import { JWT } from 'google-auth-library';
import { userClient } from '../lib/google-delegation-subject.js';
import { google } from 'googleapis';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { decodeServiceAccountKey } from './gw-credentials.js';
import { securityAudit } from './security-audit.service.js';
import { googleScopesForPath } from '../config/google-scopes.js';

export type SearchBy = 'sender' | 'subject' | 'message_id';
/** `search_by` as the column holds it: its CHECK names the Message-ID search `messageId`. */
const STORED_SEARCH_BY: Record<SearchBy, string> = { sender: 'sender', subject: 'subject', message_id: 'messageId' };

export interface SearchCriteria {
  searchBy: SearchBy;
  value: string;
  dateFrom?: string | null;
  dateTo?: string | null;
}

export interface Actor {
  userId?: string;
  email?: string;
  ip?: string;
  userAgent?: string;
}

/** The scope every Mail Search call mints, from the one scope table. */
export const MAIL_SEARCH_SCOPE = googleScopesForPath('GET', 'gmail/v1/users/me/messages').scopes[0];

/** Copies listed per mailbox for one search. More than this marks the job truncated. */
export const MAX_MATCHES_PER_MAILBOX = 50;
/** Mailboxes searched at once. */
const CONCURRENCY = 5;

export class MailSearchError extends Error {
  constructor(public code: 'invalid' | 'not_connected' | 'scope_not_granted' | 'not_found' | 'audit_failed', message: string) {
    super(message);
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Characters a value may never carry into a Gmail query. */
function clean(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/["\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function gmailDate(d: string): string {
  return d.replace(/-/g, '/');
}

function nextDay(d: string): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}

/**
 * Validate the admin's criteria and build the Gmail query. The value is always
 * quoted or checked character by character, so it cannot add search operators
 * of its own (for example `OR in:anywhere`).
 */
export function buildGmailQuery(c: SearchCriteria): string {
  if (!c || !['sender', 'subject', 'message_id'].includes(c.searchBy)) {
    throw new MailSearchError('invalid', 'Choose what to search by: sender, subject or message ID.');
  }
  const value = clean(String(c.value ?? ''));
  if (value.length < 3) throw new MailSearchError('invalid', 'Enter at least three characters to search for.');
  if (value.length > 200) throw new MailSearchError('invalid', 'The search value is too long (200 characters at most).');

  let q: string;
  if (c.searchBy === 'sender') {
    if (!/^[A-Za-z0-9._%+\-@]+$/.test(value) || !value.includes('.')) {
      throw new MailSearchError('invalid', 'Enter a sender address or domain, for example billing@example.com or example.com.');
    }
    q = `from:"${value}"`;
  } else if (c.searchBy === 'subject') {
    q = `subject:"${value}"`;
  } else {
    const id = value.replace(/^<|>$/g, '');
    if (!/^[^\s<>"]+@[^\s<>"]+$/.test(id)) {
      throw new MailSearchError('invalid', 'Enter the Message-ID header, for example <abc123@mail.example.com>.');
    }
    q = `rfc822msgid:${id}`;
  }

  const from = c.dateFrom || null;
  const to = c.dateTo || null;
  if (from && !DATE_RE.test(from)) throw new MailSearchError('invalid', 'The start date is not a date.');
  if (to && !DATE_RE.test(to)) throw new MailSearchError('invalid', 'The end date is not a date.');
  if (from && to && from > to) throw new MailSearchError('invalid', 'The start date is after the end date.');
  if (from) q += ` after:${gmailDate(from)}`;
  // Gmail's before: is exclusive; the admin's end date is inclusive.
  if (to) q += ` before:${gmailDate(nextDay(to))}`;
  return q;
}

// ---------------------------------------------------------------------------
// Google access, behind small interfaces so tests can replace it.
// ---------------------------------------------------------------------------

export interface Creds { client_email: string; private_key: string }

export interface MailboxClient {
  /** Gmail ids of messages matching the query, at most `max`, and whether more exist. */
  list(query: string, max: number): Promise<{ ids: string[]; more: boolean }>;
  /** The four headers Mail Search shows. Never the body. */
  headers(id: string): Promise<{ from: string | null; subject: string | null; date: string | null; messageId: string | null }>;
  trash(id: string): Promise<void>;
  untrash(id: string): Promise<void>;
}

export interface GoogleAccess {
  credentials(organizationId: string): Promise<{ creds: Creds; adminEmail: string } | null>;
  /** True when Google issues a token for the mail scope; false when it refuses (not granted). */
  scopeGranted(creds: Creds, adminEmail: string): Promise<boolean>;
  /** Primary addresses of mailboxes to search: active, not suspended or archived. */
  mailboxes(creds: Creds, adminEmail: string): Promise<string[]>;
  /** A client acting as one mailbox; refused (no token) outside the workspace's domains. */
  mailbox(organizationId: string, creds: Creds, address: string): Promise<MailboxClient>;
}

function header(headers: any[] | undefined, name: string): string | null {
  const h = (headers || []).find((x: any) => String(x?.name || '').toLowerCase() === name.toLowerCase());
  return h?.value ?? null;
}

export const googleAccess: GoogleAccess = {
  async credentials(organizationId) {
    const r = await db.query(
      'SELECT service_account_key, admin_email FROM gw_credentials WHERE organization_id = $1',
      [organizationId],
    );
    const row = r.rows[0];
    if (!row?.service_account_key || !row?.admin_email) return null;
    return { creds: decodeServiceAccountKey<Creds>(row.service_account_key), adminEmail: row.admin_email };
  },

  async scopeGranted(creds, adminEmail) {
    const jwt = new JWT({ email: creds.client_email, key: creds.private_key, scopes: [MAIL_SEARCH_SCOPE], subject: adminEmail });
    try {
      await jwt.authorize();
      return true;
    } catch (e: any) {
      const code = e?.response?.data?.error;
      if (code === 'unauthorized_client' || /unauthorized_client/i.test(String(e?.message ?? ''))) return false;
      throw e;
    }
  },

  async mailboxes(creds, adminEmail) {
    const { scopes } = googleScopesForPath('GET', 'admin/directory/v1/users');
    const auth = new JWT({ email: creds.client_email, key: creds.private_key, scopes, subject: adminEmail });
    const admin = google.admin({ version: 'directory_v1', auth });
    const out: string[] = [];
    let pageToken: string | undefined;
    do {
      const res: any = await admin.users.list({
        customer: 'my_customer',
        maxResults: 500,
        pageToken,
        fields: 'users(primaryEmail,suspended,archived),nextPageToken',
      });
      for (const u of res.data.users || []) {
        if (u.primaryEmail && !u.suspended && !u.archived) out.push(String(u.primaryEmail).toLowerCase());
      }
      pageToken = res.data.nextPageToken || undefined;
    } while (pageToken);
    return out;
  },

  async mailbox(organizationId, creds, address) {
    const auth = await userClient(organizationId, creds, address, [MAIL_SEARCH_SCOPE]);
    const gmail = google.gmail({ version: 'v1', auth });
    return {
      async list(query, max) {
        const res: any = await gmail.users.messages.list({ userId: 'me', q: query, maxResults: max });
        return { ids: (res.data.messages || []).map((m: any) => m.id), more: Boolean(res.data.nextPageToken) };
      },
      async headers(id) {
        const res: any = await gmail.users.messages.get({
          userId: 'me',
          id,
          format: 'metadata',
          metadataHeaders: ['From', 'Subject', 'Date', 'Message-ID'],
          fields: 'payload/headers',
        });
        const h = res.data.payload?.headers;
        return { from: header(h, 'From'), subject: header(h, 'Subject'), date: header(h, 'Date'), messageId: header(h, 'Message-ID') };
      },
      async trash(id) {
        await gmail.users.messages.trash({ userId: 'me', id });
      },
      async untrash(id) {
        await gmail.users.messages.untrash({ userId: 'me', id });
      },
    };
  },
};

/** Google's answer for a mailbox that has no Gmail (no licence, or Gmail turned off for that person). */
function isNoMailbox(e: any): boolean {
  const status = e?.response?.status ?? e?.code;
  const msg = String(e?.response?.data?.error?.message ?? e?.message ?? '');
  return status === 400 && /mail service not enabled|failedPrecondition/i.test(msg);
}

function shortError(e: any): string {
  return String(e?.response?.data?.error?.message ?? e?.message ?? e).slice(0, 300);
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]);
    }
  });
  await Promise.all(workers);
}

// ---------------------------------------------------------------------------

export interface MatchRow {
  id: string;
  mailbox: string;
  gmail_message_id: string;
  rfc822_message_id: string | null;
  sender: string | null;
  subject: string | null;
  message_date: string | null;
  state: 'found' | 'trashed' | 'restored';
  last_error: string | null;
  trashed_at: string | null;
  restored_at: string | null;
}

export interface JobRow {
  id: string;
  created_at: string;
  created_by_email: string | null;
  search_by: SearchBy;
  search_value: string;
  date_from: string | null;
  date_to: string | null;
  status: 'running' | 'completed' | 'partial' | 'failed';
  mailboxes_searched: number;
  mailboxes_failed: number;
  match_count: number;
  truncated: boolean;
  error_message: string | null;
}

const JOB_COLUMNS = `id, created_at, created_by_email, CASE search_by WHEN 'messageId' THEN 'message_id' ELSE search_by END AS search_by,
  search_value, to_char(date_from, 'YYYY-MM-DD') AS date_from, to_char(date_to, 'YYYY-MM-DD') AS date_to,
  status, mailboxes_searched, mailboxes_failed, match_count, truncated, error_message`;

const MATCH_COLUMNS = `id, mailbox, gmail_message_id, rfc822_message_id, sender, subject, message_date, state, last_error,
  trashed_at, restored_at`;

export class MailSearchService {
  constructor(private google: GoogleAccess = googleAccess) {}

  private async connect(organizationId: string) {
    const c = await this.google.credentials(organizationId);
    if (!c) throw new MailSearchError('not_connected', 'Google Workspace is not connected.');
    return c;
  }

  /** Whether Mail Search can run: Google connected and the opt-in mail permission granted. */
  async status(organizationId: string): Promise<{ connected: boolean; scope_granted: boolean | null; scope: string }> {
    const c = await this.google.credentials(organizationId);
    if (!c) return { connected: false, scope_granted: null, scope: MAIL_SEARCH_SCOPE };
    try {
      return { connected: true, scope_granted: await this.google.scopeGranted(c.creds, c.adminEmail), scope: MAIL_SEARCH_SCOPE };
    } catch (e) {
      logger.warn('Mail Search: could not check the mail permission', { error: shortError(e) });
      return { connected: true, scope_granted: null, scope: MAIL_SEARCH_SCOPE };
    }
  }

  async search(organizationId: string, actor: Actor, criteria: SearchCriteria): Promise<{ job: JobRow; matches: MatchRow[] }> {
    const query = buildGmailQuery(criteria);
    const { creds, adminEmail } = await this.connect(organizationId);
    if (!(await this.google.scopeGranted(creds, adminEmail))) {
      throw new MailSearchError('scope_not_granted', 'The Mail Search permission is not granted in Google.');
    }

    const value = clean(criteria.value);
    const job = (
      await db.query(
        `INSERT INTO mail_search_jobs (organization_id, created_by, created_by_email, search_by, search_value, date_from, date_to, gmail_query)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [organizationId, actor.userId || null, actor.email || null, STORED_SEARCH_BY[criteria.searchBy], value, criteria.dateFrom || null, criteria.dateTo || null, query],
      )
    ).rows[0];

    try {
      await securityAudit.logRequired({
        organizationId,
        actorId: actor.userId, actorEmail: actor.email, actorIp: actor.ip, actorUserAgent: actor.userAgent,
        action: 'security.mail_search.search', actionCategory: 'security',
        targetType: 'mail_search_job', targetId: job.id,
        outcome: 'success',
        changesAfter: { searchBy: STORED_SEARCH_BY[criteria.searchBy], value, dateFrom: criteria.dateFrom || null, dateTo: criteria.dateTo || null, query },
      });
    } catch {
      await db.query(`UPDATE mail_search_jobs SET status = 'failed', error_message = $2, finished_at = NOW() WHERE id = $1`,
        [job.id, 'The search could not be recorded in the audit log, so it was not run.']);
      throw new MailSearchError('audit_failed', 'The search could not be recorded in the audit log, so it was not run.');
    }

    let searched = 0;
    let failed = 0;
    let found = 0;
    let truncated = false;
    let fatal: string | null = null;
    try {
      const boxes = await this.google.mailboxes(creds, adminEmail);
      await pool(boxes, CONCURRENCY, async (address) => {
        try {
          const box = await this.google.mailbox(organizationId, creds, address);
          const { ids, more } = await box.list(query, MAX_MATCHES_PER_MAILBOX);
          if (more) truncated = true;
          for (const id of ids) {
            const h = await box.headers(id);
            await db.query(
              `INSERT INTO mail_search_matches (job_id, organization_id, mailbox, gmail_message_id, rfc822_message_id, sender, subject, message_date)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (job_id, mailbox, gmail_message_id) DO NOTHING`,
              [job.id, organizationId, address, id, h.messageId, h.from, h.subject, h.date],
            );
            found++;
          }
          searched++;
        } catch (e) {
          if (isNoMailbox(e)) return; // no Gmail for this person: nothing to search
          failed++;
          logger.warn('Mail Search: a mailbox could not be searched', { jobId: job.id, error: shortError(e) });
        }
      });
    } catch (e) {
      fatal = shortError(e);
    }

    const status = fatal ? 'failed' : failed > 0 ? 'partial' : 'completed';
    await db.query(
      `UPDATE mail_search_jobs SET status = $2, mailboxes_searched = $3, mailboxes_failed = $4, match_count = $5,
         truncated = $6, error_message = $7, finished_at = NOW() WHERE id = $1`,
      [job.id, status, searched, failed, found, truncated, fatal],
    );
    await securityAudit.log({
      organizationId,
      actorId: actor.userId, actorEmail: actor.email,
      action: 'security.mail_search.search.finish', actionCategory: 'security',
      targetType: 'mail_search_job', targetId: job.id,
      outcome: status === 'completed' ? 'success' : status === 'partial' ? 'partial' : 'failure',
      errorMessage: fatal || undefined,
      changesAfter: { mailboxesSearched: searched, mailboxesFailed: failed, matches: found, truncated },
    });
    return this.get(organizationId, job.id);
  }

  async list(organizationId: string, page: { limit: number; offset: number } = { limit: 25, offset: 0 }): Promise<JobRow[]> {
    const r = await db.query(
      `SELECT ${JOB_COLUMNS} FROM mail_search_jobs WHERE organization_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
      [organizationId, page.limit, page.offset],
    );
    return r.rows;
  }

  async get(organizationId: string, jobId: string): Promise<{ job: JobRow; matches: MatchRow[] }> {
    const j = await db.query(`SELECT ${JOB_COLUMNS} FROM mail_search_jobs WHERE id = $1 AND organization_id = $2`, [jobId, organizationId]);
    if (!j.rows[0]) throw new MailSearchError('not_found', 'That search was not found.');
    const m = await db.query(`SELECT ${MATCH_COLUMNS} FROM mail_search_matches WHERE job_id = $1 ORDER BY rfc822_message_id NULLS LAST, mailbox`, [jobId]);
    return { job: j.rows[0], matches: m.rows };
  }

  /** Move chosen copies from a job to Trash. Only copies the job found, and not already in Trash. */
  trash(organizationId: string, actor: Actor, jobId: string, matchIds: string[], reason: string) {
    return this.move('trash', organizationId, actor, jobId, matchIds, reason);
  }

  /** Move chosen copies from a job back out of Trash. */
  restore(organizationId: string, actor: Actor, jobId: string, matchIds: string[], reason: string) {
    return this.move('restore', organizationId, actor, jobId, matchIds, reason);
  }

  private async move(kind: 'trash' | 'restore', organizationId: string, actor: Actor, jobId: string, matchIds: string[], reason: string) {
    const why = clean(String(reason ?? ''));
    if (why.length < 3) throw new MailSearchError('invalid', 'Say why, in a few words. It is kept in the audit log.');
    if (!Array.isArray(matchIds) || matchIds.length === 0) throw new MailSearchError('invalid', 'Choose at least one copy.');
    const { job } = await this.get(organizationId, jobId);
    const from = kind === 'trash' ? ['found', 'restored'] : ['trashed'];
    const rows = (
      await db.query(
        `SELECT id, mailbox, gmail_message_id, sender, subject FROM mail_search_matches
          WHERE job_id = $1 AND id = ANY($2::uuid[]) AND state = ANY($3::text[])`,
        [job.id, matchIds, from],
      )
    ).rows as Array<{ id: string; mailbox: string; gmail_message_id: string; sender: string | null; subject: string | null }>;
    if (rows.length === 0) {
      throw new MailSearchError('invalid', kind === 'trash' ? 'None of the chosen copies can be moved to Trash.' : 'None of the chosen copies are in Trash.');
    }

    const { creds, adminEmail } = await this.connect(organizationId);
    if (!(await this.google.scopeGranted(creds, adminEmail))) {
      throw new MailSearchError('scope_not_granted', 'The Mail Search permission is not granted in Google.');
    }

    const action = kind === 'trash' ? 'security.mail_search.trash' : 'security.mail_search.restore';
    const detail = {
      reason: why,
      copies: rows.length,
      mailboxes: [...new Set(rows.map((r) => r.mailbox))],
      senders: [...new Set(rows.map((r) => r.sender).filter(Boolean))],
      subjects: [...new Set(rows.map((r) => r.subject).filter(Boolean))],
      gmailMessageIds: rows.map((r) => `${r.mailbox}:${r.gmail_message_id}`),
    };
    try {
      await securityAudit.logRequired({
        organizationId,
        actorId: actor.userId, actorEmail: actor.email, actorIp: actor.ip, actorUserAgent: actor.userAgent,
        action, actionCategory: 'security',
        targetType: 'mail_search_job', targetId: job.id,
        outcome: 'success',
        changesAfter: detail,
      });
    } catch {
      throw new MailSearchError('audit_failed', 'This could not be recorded in the audit log, so nothing was moved.');
    }

    let done = 0;
    const failures: Array<{ id: string; mailbox: string; error: string }> = [];
    await pool(rows, CONCURRENCY, async (r) => {
      try {
        const box = await this.google.mailbox(organizationId, creds, r.mailbox);
        if (kind === 'trash') {
          await box.trash(r.gmail_message_id);
          await db.query(
            `UPDATE mail_search_matches SET state = 'trashed', trashed_at = NOW(), trashed_by = $2, last_error = NULL WHERE id = $1`,
            [r.id, actor.userId || null],
          );
        } else {
          await box.untrash(r.gmail_message_id);
          await db.query(
            `UPDATE mail_search_matches SET state = 'restored', restored_at = NOW(), restored_by = $2, last_error = NULL WHERE id = $1`,
            [r.id, actor.userId || null],
          );
        }
        done++;
      } catch (e) {
        const error = shortError(e);
        failures.push({ id: r.id, mailbox: r.mailbox, error });
        await db.query('UPDATE mail_search_matches SET last_error = $2 WHERE id = $1', [r.id, error]);
      }
    });

    await securityAudit.log({
      organizationId,
      actorId: actor.userId, actorEmail: actor.email,
      action: `${action}.finish`, actionCategory: 'security',
      targetType: 'mail_search_job', targetId: job.id,
      outcome: failures.length === 0 ? 'success' : done > 0 ? 'partial' : 'failure',
      changesAfter: { moved: done, failed: failures.length, failures: failures.map((f) => ({ mailbox: f.mailbox, error: f.error })) },
    });
    return { moved: done, failed: failures, ...(await this.get(organizationId, job.id)) };
  }
}

export const mailSearchService = new MailSearchService();
