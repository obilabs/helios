/**
 * Anonymise recorded Google API cassettes before they are committed.
 * =====================================================================
 *
 * One mapping is used across every entry of a run, so the same person, group,
 * file or id becomes the same stand-in everywhere: in paths, query strings,
 * request bodies, responses and page tokens. That keeps a replayed run
 * consistent.
 *
 * The real values to replace (the tenant's domains, and people's names that
 * are not test personas) come from a local options file that is never
 * committed. Everything else is replaced by pattern:
 *
 *   - email addresses: the local part is kept for listed test personas, every
 *     other address becomes userN; the domain becomes the stand-in domain;
 *   - service-account addresses become one fixed stand-in;
 *   - the real domains anywhere else (customer ids, URLs, text);
 *   - Google ids: long numbers, customer ids (C0...), and the values of id-like
 *     keys (id, fileId, driveId, parents, threadId, ...), also when they
 *     appear as path segments;
 *   - page tokens, etags, IP addresses, phone numbers, profile photo URLs;
 *   - secrets (tokens, keys, passwords) and binary payloads are removed.
 *
 * `findLeaks` checks a cassette against an allow-list, so a test can prove a
 * committed cassette holds nothing outside it without naming the real values.
 */
import type { CassetteEntry } from './google-cassette.js';

export interface AnonymizeOptions {
  /** Real domain -> stand-in domain, e.g. { "real.example": "corp.example.test" }. */
  domains: Record<string, string>;
  /** Local parts of test personas kept as-is (their domain is still replaced). */
  keepLocalParts?: string[];
  /** Real people's names to replace (not test personas), e.g. the admin's own name. */
  names?: Record<string, string>;
}

const SECRET_KEY = /^(access_token|refresh_token|id_token|token|private_key|private_key_id|client_secret|password|passwordHash|hashFunction|assertion|secret|api_key|apiKey)$/i;
const ID_KEYS = new Set([
  'id', 'fileId', 'driveId', 'teamDriveId', 'parents', 'threadId', 'historyId', 'messageId',
  'permissionId', 'resourceId', 'customerId', 'customer', 'orgUnitId', 'parentOrgUnitId',
  'roleId', 'roleAssignmentId', 'assignedTo', 'groupId', 'memberId', 'userKey', 'uniqueQualifier',
  'resourceEmail', 'buildingId', 'ownerId', 'lastModifyingUserId', 'deviceId', 'etag', 'nextPageToken',
  'pageToken', 'nextSyncToken', 'startPageToken', 'newStartPageToken', 'channelId',
]);
// Google's own fixed words that sit where ids go (`customer=my_customer`,
// `users/me`, the `anyoneWithLink` permission). They are not tenant data, and
// Helios sends them literally, so they must stay as they are.
const GOOGLE_KEYWORDS = new Set(['my_customer', 'me', 'root', 'anyoneWithLink']);
const BINARY_KEY = /^(photoData|thumbnailLink|iconLink|webContentLink|raw)$/i;
const PHONE_KEY = /^(phone|phones|phoneNumber|value)$/i;
const EMAIL = /([A-Za-z0-9._%+-]+)(@|%40)([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
// 15+ digits: Google user and object ids. Shorter numbers (epoch milliseconds,
// sizes, counts) are kept so dates and totals still make sense.
const LONG_NUMBER = /\b\d{15,25}\b/g;
const CUSTOMER_ID = /\bC0[0-9a-z]{5,10}\b/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
// With or without a scheme: Google also returns protocol-relative links (//lh3...).
const PHOTO_URL = /(?:https?:)?\/\/[a-z0-9.-]*googleusercontent\.com\/[^\s"']*/gi;

export class CassetteAnonymizer {
  private readonly emails = new Map<string, string>();
  private readonly ids = new Map<string, string>();
  private readonly numbers = new Map<string, string>();
  private readonly ips = new Map<string, string>();
  private readonly keep: Set<string>;
  private readonly domains: Array<[string, string]>;
  private readonly names: Array<[string, string]>;
  private readonly fallbackDomain: string;

  constructor(private readonly opts: AnonymizeOptions) {
    this.keep = new Set((opts.keepLocalParts ?? []).map((s) => s.toLowerCase()));
    this.domains = Object.entries(opts.domains).sort((a, b) => b[0].length - a[0].length);
    this.names = Object.entries(opts.names ?? {}).sort((a, b) => b[0].length - a[0].length);
    this.fallbackDomain = Object.values(opts.domains)[0] ?? 'corp.example.test';
  }

  private domainFor(domain: string): string {
    const d = domain.toLowerCase();
    if (d.endsWith('gserviceaccount.com')) return d;
    for (const [real, alias] of this.domains) {
      if (d === real || d.endsWith(`.${real}`)) return d.slice(0, d.length - real.length) + alias;
    }
    if (/(^|\.)google\.com$|googleapis\.com$|googlegroups\.com$/.test(d)) return d;
    if (/(^|\.)example\.(com|org|net|test)$|\.test$|\.invalid$|\.example$/.test(d)) return d;
    return 'outside.example.com';
  }

  private email(local: string, domain: string): string {
    const key = `${local}@${domain}`.toLowerCase();
    const hit = this.emails.get(key);
    if (hit) return hit;
    let out: string;
    if (domain.toLowerCase().endsWith('gserviceaccount.com')) {
      out = 'helios-sa@example-project.iam.gserviceaccount.com';
    } else {
      const d = this.domainFor(domain);
      const keepLocal = this.keep.has(local.toLowerCase()) && d !== 'outside.example.com';
      out = `${keepLocal ? local.toLowerCase() : `user${this.emails.size + 1}`}@${d}`;
    }
    this.emails.set(key, out);
    return out;
  }

  private stableId(value: string): string {
    if (GOOGLE_KEYWORDS.has(value)) return value;
    const hit = this.ids.get(value);
    if (hit) return hit;
    const n = this.ids.size + 1;
    // Keep a hint of the shape so code that inspects ids still behaves.
    const out = /^\d+$/.test(value)
      ? `1${String(n).padStart(Math.max(value.length - 1, 6), '0')}`
      : `id${String(n).padStart(6, '0')}`;
    this.ids.set(value, out);
    return out;
  }

  private stableNumber(value: string): string {
    const hit = this.numbers.get(value) ?? this.ids.get(value);
    if (hit) return hit;
    const out = `1${String(this.numbers.size + 1).padStart(value.length - 1, '0')}`;
    this.numbers.set(value, out);
    return out;
  }

  private ip(value: string): string {
    if (value.startsWith('127.') || value.startsWith('192.0.2.') || value.startsWith('198.51.100.') || value.startsWith('203.0.113.')) return value;
    if (value.split('.').some((p) => Number(p) > 255)) return value;
    const hit = this.ips.get(value);
    if (hit) return hit;
    const out = `192.0.2.${(this.ips.size % 250) + 1}`;
    this.ips.set(value, out);
    return out;
  }

  /** Replace every sensitive value inside one string. */
  text(s: string): string {
    let out = s;
    out = out.replace(EMAIL, (_m, local: string, at: string, domain: string) => {
      const e = this.email(decodeURIComponent(local), domain);
      return at === '%40' ? e.replace('@', '%40') : e;
    });
    for (const [real, alias] of this.domains) {
      out = out.replace(new RegExp(real.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), alias);
    }
    // Names last, so a name that is also part of the domain cannot break the
    // address and domain mapping above.
    for (const [real, alias] of this.names) out = out.split(real).join(alias);
    out = out.replace(PHOTO_URL, 'https://example.invalid/photo');
    out = out.replace(CUSTOMER_ID, (m) => this.stableId(m));
    out = out.replace(LONG_NUMBER, (m) => this.stableNumber(m));
    out = out.replace(IPV4, (m) => this.ip(m));
    return out;
  }

  /** Replace path segments that are ids with the same stand-ins as in bodies. */
  path(p: string): string {
    return p
      .split('/')
      .map((seg) => {
        const decoded = (() => { try { return decodeURIComponent(seg); } catch { return seg; } })();
        if (!decoded.includes('@') && this.ids.has(decoded)) return encodeURIComponent(this.ids.get(decoded)!);
        // Opaque Google ids in paths (group ids like 00abc..., Drive ids, numeric ids).
        // A segment of 12+ id characters that contains a digit is treated as an id.
        if (!decoded.includes('@') && /^[A-Za-z0-9_-]{12,}$/.test(decoded) && /\d/.test(decoded)) {
          return this.stableId(decoded);
        }
        return this.text(seg);
      })
      .join('/');
  }

  value(v: unknown, key = ''): unknown {
    if (v == null) return v;
    if (SECRET_KEY.test(key)) return '[redacted]';
    if (BINARY_KEY.test(key)) return '[removed]';
    if (typeof v === 'string') {
      // An address under an id-like key (userKey, memberKey) is still an address.
      if (ID_KEYS.has(key) && !v.includes('@')) return this.stableId(v);
      if (PHONE_KEY.test(key) && /^\+?[\d\s().-]{7,}$/.test(v)) return '+1 555 0100';
      return this.text(v);
    }
    if (typeof v === 'number') return v;
    if (Array.isArray(v)) return v.map((x) => this.value(x, ID_KEYS.has(key) ? key : ''));
    if (typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = this.value(x, k);
      return out;
    }
    return v;
  }

  /**
   * Anonymise a run. Bodies and responses go first so ids seen there get their
   * stand-ins before the paths that reuse them.
   */
  entries(list: CassetteEntry[]): CassetteEntry[] {
    const firstPass = list.map((e) => ({
      ...e,
      body: this.value(e.body),
      data: this.value(e.data),
      headers: this.value(e.headers) as Record<string, string>,
    }));
    return firstPass.map((e) => ({
      ...e,
      path: this.path(e.path),
      query: e.query
        ? Object.fromEntries(Object.entries(e.query).map(([k, v]) => [k, String(this.value(v, k))]))
        : null,
    }));
  }
}

// ------------------------------------------------------------------ leaks ---

const ALLOWED_EMAIL_DOMAIN = /(^|\.)(example\.(com|org|net)|[a-z0-9-]+\.test|example\.invalid|google\.com|googleapis\.com|googlegroups\.com|resource\.calendar\.google\.com|gserviceaccount\.com)$/i;

/**
 * Everything in a cassette that is outside the allow-list. Empty means the
 * cassette holds no addresses, ids, IPs, photo links or secrets that were not
 * replaced.
 */
export function findLeaks(entries: CassetteEntry[]): string[] {
  const leaks = new Set<string>();
  const visit = (v: unknown, where: string, key = ''): void => {
    if (v == null) return;
    if (typeof v === 'string') {
      if (SECRET_KEY.test(key) && v !== '[redacted]') leaks.add(`${where}: secret-like key "${key}"`);
      if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|\bya29\.[A-Za-z0-9_-]{10,}|\b1\/\/[A-Za-z0-9_-]{20,}/.test(v)) leaks.add(`${where}: token or key material`);
      for (const m of v.matchAll(/[A-Za-z0-9._%+-]+(?:@|%40)([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)) {
        if (!ALLOWED_EMAIL_DOMAIN.test(m[1])) leaks.add(`${where}: address at a domain outside the allow-list`);
      }
      if (/googleusercontent\.com/i.test(v)) leaks.add(`${where}: profile photo link`);
      for (const m of v.matchAll(IPV4)) {
        const ip = m[0];
        if (ip.split('.').every((p) => Number(p) <= 255) && !/^(127\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|0\.0\.0\.0)/.test(ip)) {
          leaks.add(`${where}: IP address outside the documentation ranges`);
        }
      }
      for (const m of v.matchAll(LONG_NUMBER)) {
        if (!/^10+[1-9]\d*$/.test(m[0])) leaks.add(`${where}: long number that is not a stand-in`);
      }
      return;
    }
    if (Array.isArray(v)) { v.forEach((x) => visit(x, where, key)); return; }
    if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) visit(x, where, k);
    }
  };
  for (const e of entries) {
    // The path can itself hold an address, so the report names the call, not the path.
    const where = `#${e.seq} ${e.method} ${e.host}`;
    visit(e.path, where);
    visit(e.query, where);
    visit(e.body, where);
    visit(e.headers, where);
    visit(e.data, where);
  }
  return [...leaks];
}
