/**
 * Google DWD scope contract (Phase 02 bone, frozen 2026-09-08).
 *
 * Two guarantees, both offline:
 *
 *   1. The base scope list an admin authorises at setup is a wire contract.
 *      Its hash is pinned here. If this test fails you changed the contract:
 *      every already-connected workspace must re-authorise. Record the decision
 *      in the north-star tracker, bump SCOPE_CONTRACT_VERSION, then update the
 *      pin. Never "just fix the hash".
 *
 *   2. No call mints the full list. Every Google API path Helios uses resolves
 *      to a minimal scope set, and an unknown path falls back to the frozen
 *      contract, never to anything wider. That is what makes adding an optional
 *      scope (userschema, ediscovery) safe for existing tenants: only the path
 *      that needs it ever asks for it.
 */
import { describe, it, expect } from '@jest/globals';
import { createHash } from 'node:crypto';
import {
  REQUIRED_SCOPES,
  OPTIONAL_SCOPE_DETAILS,
  DELEGATION_SCOPES,
  SCOPE_CONTRACT_VERSION,
  ADMIN_SDK_CLIENT_SCOPES,
  PERMISSION_FEATURES,
  GOOGLE_APIS,
  GOOGLE_API_LIST,
  enableApisLink,
  googleScopesForPath,
  googleScopesForPaths,
  normaliseGooglePath,
} from '../config/google-scopes.js';

const G = 'https://www.googleapis.com/auth/';

// sha256 of REQUIRED_SCOPES joined by '\n', in declaration order.
// v1 (2026-09-08, 17 scopes): f8b3d7c07780800930e9cdb45eddff4475becc33bfb0dca560ed646464b22c24
// v2 (2026-12-01): narrowed to "Connect and sync" so any other feature can be
// left out at setup. Recorded in the north-star tracker; no install existed.
const CONTRACT_V2_SHA256 = '70a17ea10f4dd814099efb9a614063497d9ae3ab12ea96fb900e2dae42368cf7';

describe('scope contract v2 is frozen', () => {
  it('REQUIRED_SCOPES hash matches the pinned contract', () => {
    const digest = createHash('sha256').update(REQUIRED_SCOPES.join('\n')).digest('hex');
    expect(SCOPE_CONTRACT_VERSION).toBe(2);
    expect(REQUIRED_SCOPES).toEqual([
      `${G}admin.directory.user`,
      `${G}admin.directory.group`,
      `${G}admin.directory.group.member`,
      `${G}admin.directory.orgunit`,
      `${G}admin.directory.domain`,
    ]);
    expect(digest).toBe(CONTRACT_V2_SHA256);
  });

  it('optional scopes are advertised for setup but never part of the contract', () => {
    for (const { scope } of OPTIONAL_SCOPE_DETAILS) {
      expect(REQUIRED_SCOPES).not.toContain(scope);
      expect(DELEGATION_SCOPES).toContain(scope);
    }
    expect(OPTIONAL_SCOPE_DETAILS.map((s) => s.scope)).toContain(`${G}admin.directory.userschema`);
  });

  it('every scope a path can mint is exactly an advertised scope (DWD matches strings exactly)', () => {
    // A path that minted something outside the advertised set would fail on
    // every tenant, since nobody was ever asked to authorise it. That includes
    // readonly variants: `admin.directory.user.readonly` is refused by a tenant
    // that authorised `admin.directory.user`.
    const advertised = new Set(DELEGATION_SCOPES);
    const paths: Array<[string, string]> = [
      ['GET', 'admin/directory/v1/users'],
      ['POST', 'admin/directory/v1/users'],
      ['GET', 'admin/directory/v1/users/a%40b.example/tokens'],
      ['POST', 'admin/directory/v1/users/a%40b.example/signOut'],
      ['GET', 'admin/directory/v1/groups/g/members'],
      ['GET', 'admin/directory/v1/customer/my_customer/orgunits'],
      ['GET', 'admin/directory/v1/customer/my_customer/domains'],
      ['GET', 'admin/directory/v1/customer/my_customer/devices/mobile'],
      ['GET', 'admin/directory/v1/customer/my_customer/schemas'],
      ['GET', 'admin/directory/v1/customer/my_customer/resources/calendars'],
      ['POST', 'admin/directory/v1/customer/my_customer/resources/calendars'],
      ['GET', 'admin/directory/v1/customer/my_customer/resources/buildings'],
      ['GET', 'admin/reports/v1/activity/users/all/applications/admin'],
      ['GET', 'admin/reports/v1/usage/dates/2026-01-01'],
      ['POST', 'admin/datatransfer/v1/transfers'],
      ['GET', 'apps/licensing/v1/product/Google-Apps/users'],
      ['PUT', 'gmail/v1/users/me/settings/vacation'],
      ['POST', 'gmail/v1/users/me/settings/delegates'],
      ['GET', 'calendar/v3/calendars/primary/events'],
      ['GET', 'drive/v3/files'],
      ['GET', 'groups/v1/groups/team%40example.com'],
      ['PATCH', 'groups/v1/groups/team%40example.com'],
    ];
    for (const [method, path] of paths) {
      const { scopes, fellBack } = googleScopesForPath(method, path);
      expect(fellBack).toBe(false);
      for (const s of scopes) expect(advertised.has(s)).toBe(true);
    }
  });
});

describe('relay enforcement scopes are advertised', () => {
  it('every scope the relay map can mint is in the delegation list', async () => {
    // The relay narrows reads to readonly tokens. Google refuses a readonly
    // variant a tenant never authorised, so each one must be advertised at setup.
    const { selectScopes } = await import('../services/relay/scopes.js');
    const advertised = new Set(DELEGATION_SCOPES);
    for (const resource of ['admin.directory.users', 'admin.directory.groups', 'admin.directory.orgunits', 'admin.directory.domains']) {
      for (const cls of ['read', 'write'] as const) {
        const scopes = selectScopes(resource, cls);
        expect(scopes.length).toBeGreaterThan(0);
        for (const s of scopes) expect(advertised.has(s)).toBe(true);
      }
    }
  });
});

describe('per-call minting', () => {
  it('strips the leading slash and the version segment', () => {
    expect(normaliseGooglePath('/admin/directory/v1/users/x')).toBe('admin/directory/users/x');
    expect(normaliseGooglePath('calendar/v3/calendars')).toBe('calendar/calendars');
    expect(normaliseGooglePath('drive/v3/files')).toBe('drive/files');
  });

  it('a directory read mints the user scope only (no readonly variant: DWD would refuse it)', () => {
    expect(googleScopesForPath('GET', 'admin/directory/v1/users')).toEqual({
      scopes: [`${G}admin.directory.user`],
      fellBack: false,
    });
  });

  it('a directory write mints the user scope only, never the whole contract', () => {
    const { scopes } = googleScopesForPath('PUT', 'admin/directory/v1/users/a%40b.example');
    expect(scopes).toEqual([`${G}admin.directory.user`]);
    expect(scopes.length).toBeLessThan(REQUIRED_SCOPES.length);
  });

  it('security sub-resources mint user.security (tokens, signOut)', () => {
    expect(googleScopesForPath('GET', 'admin/directory/v1/users/a/tokens').scopes).toEqual([`${G}admin.directory.user.security`]);
    expect(googleScopesForPath('POST', 'admin/directory/v1/users/a/signOut').scopes).toEqual([`${G}admin.directory.user.security`]);
  });

  it('schemas mint userschema and nothing else (the August 2026 breakage, contained)', () => {
    const r = googleScopesForPath('POST', 'admin/directory/v1/customer/my_customer/schemas');
    expect(r).toEqual({ scopes: [`${G}admin.directory.userschema`], fellBack: false });
    expect(REQUIRED_SCOPES).not.toContain(`${G}admin.directory.userschema`);
    // A users call in the same tenant does not carry it.
    expect(googleScopesForPath('GET', 'admin/directory/v1/users').scopes).not.toContain(`${G}admin.directory.userschema`);
  });

  it('group member calls mint the member scope; group calls the group scope', () => {
    expect(googleScopesForPath('POST', 'admin/directory/v1/groups/g/members').scopes).toEqual([`${G}admin.directory.group.member`]);
    expect(googleScopesForPath('PATCH', 'admin/directory/v1/groups/g').scopes).toEqual([`${G}admin.directory.group`]);
  });

  it('gmail sharing settings add the sharing scope; other settings do not', () => {
    expect(googleScopesForPath('POST', 'gmail/v1/users/me/settings/delegates').scopes).toEqual([`${G}gmail.settings.basic`, `${G}gmail.settings.sharing`]);
    expect(googleScopesForPath('PUT', 'gmail/v1/users/me/settings/vacation').scopes).toEqual([`${G}gmail.settings.basic`]);
  });

  // `gw forwarding set` and `gw forwarding disable` go through the proxy, which
  // mints only what this table says. Google changes auto-forwarding (on or off)
  // only with the sharing scope; with the basic scope alone it answers 403
  // "insufficient authentication scopes". Reading it needs the basic scope only.
  it('forwarding: registering an address and switching auto-forwarding on or off mint the sharing scope', () => {
    const both = [`${G}gmail.settings.basic`, `${G}gmail.settings.sharing`];
    const address = 'gmail/v1/users/someone%40example.com/settings/forwardingAddresses';
    const auto = 'gmail/v1/users/someone%40example.com/settings/autoForwarding';
    expect(googleScopesForPath('POST', address)).toEqual({ scopes: both, fellBack: false });
    expect(googleScopesForPath('GET', address)).toEqual({ scopes: both, fellBack: false });
    expect(googleScopesForPath('PUT', auto)).toEqual({ scopes: both, fellBack: false });
    expect(googleScopesForPath('GET', auto)).toEqual({ scopes: [`${G}gmail.settings.basic`], fellBack: false });
    // The leading slash and the `me` form resolve the same way.
    expect(googleScopesForPath('PUT', '/gmail/v1/users/me/settings/autoForwarding').scopes).toEqual(both);
  });

  it('forwarding asks for nothing outside the Mail settings feature, and nothing new to authorise', () => {
    const mailSettings = PERMISSION_FEATURES.find((f) => f.id === 'mail_settings')!.scopes.map((s) => s.scope);
    for (const [method, path] of [
      ['POST', 'gmail/v1/users/u/settings/forwardingAddresses'],
      ['GET', 'gmail/v1/users/u/settings/autoForwarding'],
      ['PUT', 'gmail/v1/users/u/settings/autoForwarding'],
    ]) {
      for (const s of googleScopesForPath(method, path).scopes) {
        expect(mailSettings).toContain(s);
        expect(DELEGATION_SCOPES).toContain(s);
      }
    }
  });

  it('calendar resources mint only the resource scope: readonly for reads, full for writes', () => {
    // Before 2026-09-11 this path fell back to the contract, whose `calendar`
    // scope Google does not accept for resources.calendars.list
    // (403 ACCESS_TOKEN_SCOPE_INSUFFICIENT on every tenant, verified live).
    const read = `${G}admin.directory.resource.calendar.readonly`;
    const write = `${G}admin.directory.resource.calendar`;
    const P = 'admin/directory/v1/customer/my_customer/resources';
    expect(googleScopesForPath('GET', `${P}/calendars`)).toEqual({ scopes: [read], fellBack: false });
    expect(googleScopesForPath('GET', `/${P}/calendars/room-1`)).toEqual({ scopes: [read], fellBack: false });
    expect(googleScopesForPath('GET', `${P}/buildings`).scopes).toEqual([read]);
    expect(googleScopesForPath('GET', `${P}/features`).scopes).toEqual([read]);
    expect(googleScopesForPath('POST', `${P}/calendars`).scopes).toEqual([write]);
    expect(googleScopesForPath('PATCH', `${P}/calendars/room-1`).scopes).toEqual([write]);
    expect(googleScopesForPath('DELETE', `${P}/buildings/b1`).scopes).toEqual([write]);
    // Optional, never contract: a tenant that has not authorised them loses
    // only this feature.
    expect(OPTIONAL_SCOPE_DETAILS.map((s) => s.scope)).toEqual(expect.arrayContaining([read, write]));
    expect(REQUIRED_SCOPES).not.toContain(read);
    expect(REQUIRED_SCOPES).not.toContain(write);
    // Sibling customer paths are not captured by the new rule.
    expect(googleScopesForPath('GET', 'admin/directory/v1/customer/my_customer/orgunits').scopes).toEqual([`${G}admin.directory.orgunit`]);
    expect(googleScopesForPath('GET', 'admin/directory/v1/users').scopes).not.toContain(read);
  });

  it('group settings mint only the optional apps.groups.settings scope (D-048)', () => {
    // Group scenarios apply and read back settings through the Groups Settings
    // API. The scope is optional and minted per call: a workspace that has not
    // authorised it loses that one step, and plain group creation (directory
    // scope) is untouched.
    const scope = `${G}apps.groups.settings`;
    expect(googleScopesForPath('GET', 'groups/v1/groups/team%40example.com')).toEqual({ scopes: [scope], fellBack: false });
    expect(googleScopesForPath('PATCH', '/groups/v1/groups/team%40example.com')).toEqual({ scopes: [scope], fellBack: false });
    expect(OPTIONAL_SCOPE_DETAILS.map((s) => s.scope)).toContain(scope);
    expect(REQUIRED_SCOPES).not.toContain(scope);
    // Creating the group itself still uses the contract directory scope only.
    expect(googleScopesForPath('POST', 'admin/directory/v1/groups').scopes).toEqual([`${G}admin.directory.group`]);
    // The Groups Migration upload path is a different API and is not captured.
    expect(googleScopesForPath('POST', 'upload/groups/v1/groups/x/archive').fellBack).toBe(true);
    for (const scopes of Object.values(ADMIN_SDK_CLIENT_SCOPES)) expect(scopes).not.toContain(scope);
  });

  it('the Policy API read mints only the optional read-only scope (D-076, D-079)', () => {
    // The app register reads the unconfigured-apps setting. Optional and per
    // call: a workspace that has not authorised it loses that read, nothing else.
    const scope = `${G}cloud-identity.policies.readonly`;
    expect(googleScopesForPath('GET', 'v1/policies')).toEqual({ scopes: [scope], fellBack: false });
    expect(googleScopesForPath('GET', '/v1/policies/abc')).toEqual({ scopes: [scope], fellBack: false });
    // Helios never writes policies; a write would get the read-only token, not a wider one.
    expect(googleScopesForPath('PATCH', 'v1/policies/abc').scopes).toEqual([scope]);
    expect(OPTIONAL_SCOPE_DETAILS.map((s) => s.scope)).toContain(scope);
    expect(REQUIRED_SCOPES).not.toContain(scope);
    expect(DELEGATION_SCOPES).not.toContain(`${G}cloud-identity.policies`);
    for (const scopes of Object.values(ADMIN_SDK_CLIENT_SCOPES)) expect(scopes).not.toContain(scope);
  });

  it('an unknown path falls back to the frozen contract and says so', () => {
    const r = googleScopesForPath('GET', 'chat/v1/spaces');
    expect(googleScopesForPath('GET', 'admin/directory/v1/customers/my_customer').fellBack).toBe(true);
    expect(r.fellBack).toBe(true);
    expect(r.scopes).toBe(REQUIRED_SCOPES);
  });
});

describe('Admin SDK client scopes come from this module', () => {
  it('each service client keeps exactly the set it used to hard-code', () => {
    // The audit log has its own client; the default directory client never
    // needed the reports scope, and carrying it would break user and group
    // calls on a workspace that left "Activity and audit log" out.
    expect(ADMIN_SDK_CLIENT_SCOPES.workspace).toEqual([
      `${G}admin.directory.user`,
      `${G}admin.directory.group`,
      `${G}admin.directory.orgunit`,
      `${G}admin.directory.domain`,
    ]);
    expect(ADMIN_SDK_CLIENT_SCOPES.onboarding).toEqual([
      `${G}admin.directory.user`,
      `${G}admin.directory.group`,
      `${G}admin.directory.orgunit`,
    ]);
    // Offboarding has no shared bundle any more: each step mints its own paths.
    expect(Object.keys(ADMIN_SDK_CLIENT_SCOPES).sort()).toEqual(['onboarding', 'workspace']);
  });

  it('default clients carry contract scopes only (an optional one would fail every call on some tenants)', () => {
    for (const scopes of Object.values(ADMIN_SDK_CLIENT_SCOPES)) {
      for (const s of scopes) expect(REQUIRED_SCOPES).toContain(s);
    }
  });

  it('a client declared with an unmapped path throws rather than widening to the contract', () => {
    expect(() => googleScopesForPaths('GET', ['admin/directory/v1/users', 'chat/v1/spaces'])).toThrow(/no PATH_SCOPES rule/);
  });
});

describe('permissions by feature (2026-12-01)', () => {
  it('every scope belongs to exactly one feature, and only "Connect and sync" is required', () => {
    const all = PERMISSION_FEATURES.flatMap((f) => f.scopes.map((s) => s.scope));
    expect(new Set(all).size).toBe(all.length);
    expect(all).toEqual(DELEGATION_SCOPES);
    expect(PERMISSION_FEATURES.filter((f) => f.required).map((f) => f.id)).toEqual(['core']);
    expect(PERMISSION_FEATURES.find((f) => f.required)!.scopes.map((s) => s.scope)).toEqual(REQUIRED_SCOPES);
  });

  it('every feature says what it does, and every optional one what is lost without it', () => {
    const ids = PERMISSION_FEATURES.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const f of PERMISSION_FEATURES) {
      expect(f.name.length).toBeGreaterThan(0);
      expect(f.does.length).toBeGreaterThan(20);
      if (f.required) expect(f.without_it).toBeNull();
      else expect((f.without_it ?? '').length).toBeGreaterThan(10);
      for (const s of f.scopes) expect(s.reason.length).toBeGreaterThan(10);
      expect(Object.values(GOOGLE_APIS).map((a) => a.id)).toContain(f.api.id);
    }
  });

  it('one link turns on every API Helios calls', () => {
    expect(GOOGLE_API_LIST.map((a) => a.id)).toEqual([
      'admin.googleapis.com', 'cloudidentity.googleapis.com', 'licensing.googleapis.com', 'gmail.googleapis.com',
      'drive.googleapis.com', 'calendar-json.googleapis.com', 'groupssettings.googleapis.com', 'vault.googleapis.com',
    ]);
    expect(enableApisLink(['admin.googleapis.com', 'vault.googleapis.com'], 'my-project'))
      .toBe('https://console.cloud.google.com/flows/enableapi?apiid=admin.googleapis.com,vault.googleapis.com&project=my-project');
  });

  it('no path mixes two optional features in one token (one left out would stop the other)', () => {
    const featureOf = new Map(PERMISSION_FEATURES.flatMap((f) => f.scopes.map((s) => [s.scope, f] as const)));
    const paths = [
      'admin/directory/v1/users', 'admin/directory/v1/users/u/tokens', 'admin/directory/v1/users/u/signOut',
      'admin/directory/v1/groups', 'admin/directory/v1/groups/g/members', 'admin/directory/v1/customer/c/orgunits',
      'admin/directory/v1/customer/c/domains', 'admin/directory/v1/customer/c/devices/mobile',
      'admin/directory/v1/customer/c/schemas', 'admin/directory/v1/customer/c/resources/calendars',
      'admin/reports/v1/activity/users/all/applications/admin', 'admin/reports/v1/usage/dates/2026-12-01',
      'admin/datatransfer/v1/transfers', 'apps/licensing/v1/product/p/users', 'gmail/v1/users/u/settings/sendAs',
      'gmail/v1/users/u/settings/vacation', 'calendar/v3/users/me/calendarList', 'drive/v3/files',
      'groups/v1/groups/g', 'v1/policies',
    ];
    for (const method of ['GET', 'POST']) {
      for (const p of paths) {
        const optional = new Set(googleScopesForPath(method, p).scopes.map((s) => featureOf.get(s)!).filter((f) => !f.required).map((f) => f.id));
        expect([p, optional.size <= 1]).toEqual([p, true]);
      }
    }
  });
});
