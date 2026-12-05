/**
 * The one place that decides what an audit record may keep.
 *
 * Audit rows hold copies of what was sent: the audit middleware keeps the
 * request body (on the hash-chained security log, where a row cannot be edited
 * later), the Google and Microsoft proxies keep request and response bodies,
 * and the console route keeps the command a person typed. Every writer passes
 * that content through here first, so a secret is hidden before it is stored,
 * whether it arrives as a JSON field or as text such as `--password=...`.
 */

/** Keys whose values are always hidden (matched case-insensitively, as substrings). */
export const REDACTED_FIELDS = [
  'password',
  'passwordHash',
  'password_hash',
  'confirmPassword',
  'confirm_password',
  'currentPassword',
  'newPassword',
  'token',
  'accessToken',
  'refreshToken',
  'access_token',
  'refresh_token',
  'serviceAccountKey',
  'service_account_key',
  'apiKey',
  'api_key',
  'secret',
  'privateKey',
  'private_key',
];

export const REDACTED = '[REDACTED]';

const SECRET_WORD = String.raw`(?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key|private[-_]?key)`;

// A command-line flag whose name contains a secret word, followed by its value:
// --password=x, --password "x y", --new-password 'x', --client-secret=x.
const FLAG = new RegExp(
  // The flag starts a word, so the command name `reset-password <email>` is not read as a flag.
  String.raw`(?<=^|\s)(--?[\w-]*${SECRET_WORD}[\w-]*)(=|\s+)("[^"]*"|'[^']*'|[^\s"']+)`,
  'gi',
);

// A JSON-style "key": "value" pair inside text, where the key names a secret.
const JSON_PAIR = new RegExp(String.raw`("[\w-]*${SECRET_WORD}[\w-]*"\s*:\s*)"(?:[^"\\]|\\.)*"`, 'gi');

// Values that name no secret: `--password=auto` asks Helios to generate one.
const NOT_A_SECRET = new Set(['auto']);

/** Hide secrets written into free text, such as a console command or an error message. */
export function redactSecretsInText(text: string): string {
  if (!text) return text;
  return text
    .replace(FLAG, (match, flag: string, sep: string, value: string) => {
      const bare = value.replace(/^["']|["']$/g, '');
      if (NOT_A_SECRET.has(bare.toLowerCase())) return match;
      // A flag with no value followed by the next flag (`--token --next`) is not a pair.
      if (bare.startsWith('--')) return match;
      return `${flag}${sep}${REDACTED}`;
    })
    .replace(JSON_PAIR, `$1"${REDACTED}"`);
}

/**
 * Copy a value with secrets hidden: any key that names a secret has its value
 * replaced, and every string is passed through redactSecretsInText.
 */
export function redactSensitiveData(obj: any, depth = 0): any {
  if (depth > 10) return '[MAX_DEPTH]';
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') return redactSecretsInText(obj);
  if (typeof obj !== 'object') return obj;

  if (Array.isArray(obj)) {
    return obj.map((item) => redactSensitiveData(item, depth + 1));
  }

  // Object.fromEntries defines own properties, so a body key such as
  // "__proto__" stays an ordinary key instead of changing the copy's prototype.
  return Object.fromEntries(
    Object.entries(obj).map(([key, value]) => {
      if (REDACTED_FIELDS.some((field) => key.toLowerCase().includes(field.toLowerCase()))) {
        // Keep flags such as changePasswordAtNextLogin readable: only values that could hold a secret are hidden.
        if (typeof value === 'boolean' || typeof value === 'number' || value === null) return [key, value];
        return [key, REDACTED];
      }
      return [key, redactSensitiveData(value, depth + 1)];
    }),
  );
}
