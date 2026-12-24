/**
 * The configuration of an API key: `service_config`, `vendor_config` and
 * `rate_limit_config`, stored as JSON in helios_api_key_details.
 *
 * One reading for both sides. A configuration is checked when it is sent
 * (routes/api-keys.routes.ts answers 400) and read by the same rules when the
 * key is used (middleware/api-key-auth.ts): a stored configuration with a name
 * or a value that is not listed here is not guessed at, the key is refused
 * until it is created again.
 */

type Check = { ok: (value: unknown) => boolean; expected: string };

const text: Check = { ok: (v) => typeof v === 'string', expected: 'text' };
const flag: Check = { ok: (v) => typeof v === 'boolean', expected: 'true or false' };
const count: Check = { ok: (v) => Number.isInteger(v) && (v as number) > 0, expected: 'a whole number above 0' };
const emails: Check = {
  ok: (v) => Array.isArray(v) && v.length > 0 && v.every((entry) => typeof entry === 'string' && entry.trim() !== ''),
  expected: 'a list of email addresses with at least one entry',
};

const FIELDS: Readonly<Record<string, Readonly<Record<string, Check>>>> = {
  service_config: { service_name: text, service_email: text, service_owner: text, system_name: text, purpose: text },
  vendor_config: {
    vendor_name: text, vendor_contact: text, requires_actor: flag, allowed_actors: emails, requires_client_reference: flag,
  },
  rate_limit_config: { requests_per_minute: count, requests_per_hour: count },
};

/** The configurations a key can have. */
export const KEY_CONFIGS = Object.keys(FIELDS);

export interface ConfigProblem {
  /** `vendor_config`, or `vendor_config.allowed_actors`. */
  field: string;
  message: string;
}

/** What is wrong with a key's configurations; empty when each is absent or well formed. */
export function keyConfigProblems(key: Record<string, unknown>): ConfigProblem[] {
  return KEY_CONFIGS.flatMap((name) => {
    const config = key[name];
    if (config === undefined || config === null) return [];
    if (typeof config !== 'object' || Array.isArray(config)) return [{ field: name, message: `${name} must be an object` }];
    return Object.entries(config).flatMap(([field, value]) => {
      const check = Object.hasOwn(FIELDS[name], field) ? FIELDS[name][field] : undefined;
      const path = `${name}.${field}`;
      if (!check) return [{ field: path, message: `${path} is not a known field` }];
      return check.ok(value) ? [] : [{ field: path, message: `${path} must be ${check.expected}` }];
    });
  });
}
