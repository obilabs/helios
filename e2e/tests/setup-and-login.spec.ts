import { test, expect, Page } from '@playwright/test';
import { dismissViewOnboarding } from './utils/test-helpers';
import { readSetupTokenFromLogs } from './utils/setup-token';
import { createHmac } from 'crypto';

/**
 * First-run UI coverage: the setup wizard and the login form.
 *
 * These two screens are the ONLY parts of the auth surface our headless/autonomous
 * runs never exercise, because those runs authenticate over the API, skipping
 * both screens. This spec drives them for real, in a browser.
 *
 * Preconditions (handled by global-setup.auth-flows.ts):
 *   - The DB has been reset to a fresh-install state (no organization), so the
 *     app serves the setup wizard.
 *
 * Ordering: the tests are SERIAL and state-dependent. Test 1 (wizard) creates
 * the organization + admin that Test 2 (login) then signs in as. Each test still
 * gets its own fresh browser context (Playwright's default), so Test 2 proves a
 * genuine cold login, not a carried-over session.
 *
 * Filling the password field here is legitimate test automation with a fixture
 * password (below) — not an interactive agent typing a real secret.
 */

const ORG = {
  name: 'E2E First-Run Org',
  domain: 'e2e-firstrun.test',
};

// The organization name the settings test saves through the UI.
const RENAMED_ORG = 'E2E Renamed Org';

const ADMIN = {
  firstName: 'Ada',
  lastName: 'Setup',
  email: 'e2e-admin@e2e-firstrun.test',
  // Throwaway fixture password for a disposable DB — NOT a real credential.
  // Overridable via env; the default is a lowercase fixture string (>= 8 chars,
  // satisfies the wizard + better-auth) that the committed-credential gate
  // recognises as a fixture rather than a secret (scripts/check-no-secrets.mjs).
  password: process.env.E2E_ADMIN_PASSWORD || 'e2e_first_run_pw_2026',
};

// Suppress the internal-admin "ViewOnboarding" modal so it never overlays the
// dashboard assertions. It gates purely on this localStorage key
// (ViewOnboarding.tsx: ONBOARDING_STORAGE_KEY), and addInitScript sets it before
// any app code runs, on every navigation in the context.
async function suppressViewOnboarding(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('helios_view_onboarding_completed', 'true');
    localStorage.setItem('helios_view_preference', 'admin');
  });
}

// The authenticated shell is considered "loaded" when the login/setup form is
// gone and the admin dashboard is visible.
async function expectDashboard(page: Page): Promise<void> {
  await dismissViewOnboarding(page);
  await expect(page.locator('.dashboard-content')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('heading', { level: 1, name: 'Home' })).toBeVisible();
}

// Cold sign-in through the login form (fresh context, session cookie only).
async function signInViaForm(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('input[type="email"]')).toBeVisible({ timeout: 20_000 });
  await page.fill('input[type="email"]', ADMIN.email);
  await page.fill('input[type="password"]', ADMIN.password);
  await page.click('button[type="submit"]');
  await page.waitForSelector('input[type="email"]', { state: 'hidden', timeout: 20_000 });
  await expectDashboard(page);
}

/** RFC 6238 code for an otpauth:// URI, as an authenticator app would show it. */
function totpCode(otpauthUri: string, at = Date.now()): string {
  const secret = new URL(otpauthUri.replace('otpauth://', 'http://')).searchParams.get('secret')!;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret.toUpperCase().replace(/=+$/, '')) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.alloc(Math.floor(bits.length / 8));
  for (let i = 0; i < key.length; i++) key[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const counter = Buffer.alloc(8);
  counter.writeUInt32BE(Math.floor(at / 30_000), 4);
  const h = createHmac('sha1', key).update(counter).digest();
  const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function openMyAccount(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('button', { name: 'My Account' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'My Account' })).toBeVisible({ timeout: 20_000 });
}

test.describe.configure({ mode: 'serial' });

test.describe('First-run: setup wizard and login form', () => {
  test.beforeEach(async ({ page }) => {
    test.setTimeout(90_000);
    await suppressViewOnboarding(page);
  });

  test('setup wizard creates the organization and admin, then lands on the dashboard', async ({
    page,
  }) => {
    await page.goto('/');

    // Fresh DB -> setup wizard (not login).
    await expect(page.locator('.account-setup-container')).toBeVisible({ timeout: 20_000 });
    await expect(
      page.getByRole('heading', { name: /Welcome to Helios Admin Portal/i }),
    ).toBeVisible();

    // --- Step 1: Organization ---
    await expect(page.getByRole('heading', { name: 'Organization Information' })).toBeVisible();
    // The one-time setup token is only available from the backend log.
    await page.fill('input[placeholder="Paste the one-time setup token"]', readSetupTokenFromLogs());
    await page.fill('input[placeholder="Acme Corporation"]', ORG.name);
    await page.fill('input[placeholder="acme.com"]', ORG.domain);
    await page.getByRole('button', { name: 'Next', exact: true }).click();

    // --- Step 2: Admin Account ---
    await expect(page.getByRole('heading', { name: 'Create Admin Account' })).toBeVisible();
    await page.fill('input[placeholder="John"]', ADMIN.firstName);
    await page.fill('input[placeholder="Doe"]', ADMIN.lastName);
    await page.fill('input[placeholder="admin@acme.com"]', ADMIN.email);
    await page.fill('input[placeholder="Minimum 8 characters"]', ADMIN.password);
    await page.fill('input[placeholder="Re-enter your password"]', ADMIN.password);
    await page.getByRole('button', { name: 'Next', exact: true }).click();

    // --- Step 3: Theme (default selection is fine) ---
    await expect(page.getByRole('heading', { name: 'Choose Your Theme' })).toBeVisible();
    await page.getByRole('button', { name: /Complete Setup/i }).click();

    // --- Auto-login to the dashboard ---
    await expectDashboard(page);

    // Setup's auto-login side-effects (App.tsx onComplete stores these).
    const storedOrg = await page.evaluate(() => localStorage.getItem('helios_organization'));
    expect(storedOrg).toContain(ORG.name);
    // Setup signs the new admin in with a real session cookie, so a refresh
    // (or a new tab) stays signed in. A token held only by the page did not.
    const cookies = await page.context().cookies();
    expect(cookies.find((c) => /helios\.session_token/.test(c.name)), 'session cookie after setup').toBeTruthy();
    expect(await page.evaluate(() => localStorage.getItem('helios_token'))).toBeNull();
    await page.reload();
    await expectDashboard(page);
  });

  test('login form signs the seeded admin in via better-auth and reaches the dashboard', async ({
    page,
    context,
  }) => {
    // Fresh context (Playwright default) => no session/localStorage carried over
    // from the wizard test. Belt-and-suspenders clear in case of reuse.
    await context.clearCookies();

    await page.goto('/');

    // Org now exists (created by the wizard test) -> app serves the login form.
    await expect(page.locator('input[type="email"]')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('heading', { name: 'Helios', exact: true })).toBeVisible();
    // Exact match: a passkey-capable browser (Chromium) also renders a
    // "Sign in with Passkey" button, so /Sign In/i would be ambiguous.
    await expect(page.getByRole('button', { name: 'Sign In', exact: true })).toBeVisible();

    // Drive the real login form. This hits better-auth /api/auth/sign-in/email,
    // whose bcrypt verify matches the hash the setup route wrote.
    await page.fill('input[type="email"]', ADMIN.email);
    await page.fill('input[type="password"]', ADMIN.password);
    await page.click('button[type="submit"]');

    // Login form disappears on success...
    await page.waitForSelector('input[type="email"]', { state: 'hidden', timeout: 20_000 });
    // ...and the dashboard renders.
    await expectDashboard(page);

    // Login flow (LoginPage.tsx) writes these for UI display after getSession().
    const storedUser = await page.evaluate(() => localStorage.getItem('helios_user'));
    expect(storedUser).toContain(ADMIN.email);
    const storedOrg = await page.evaluate(() => localStorage.getItem('helios_organization'));
    expect(storedOrg, 'login should store helios_organization').toBeTruthy();

    // better-auth issues an httpOnly session cookie (cookiePrefix "helios").
    // In production NODE_ENV it is emitted with a `__Secure-` prefix, e.g.
    // `__Secure-helios.session_token`, so match the `helios.session` core.
    const cookies = await context.cookies();
    const sessionCookie = cookies.find((c) => /helios\.session/i.test(c.name));
    expect(
      sessionCookie,
      `expected a helios better-auth session cookie, got: ${cookies.map((c) => c.name).join(', ')}`,
    ).toBeTruthy();
  });

  test('login form rejects a wrong password', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('input[type="email"]')).toBeVisible({ timeout: 20_000 });

    await page.fill('input[type="email"]', ADMIN.email);
    await page.fill('input[type="password"]', 'definitely-the-wrong-password');
    await page.click('button[type="submit"]');

    // Stays on the login form and surfaces an error; never reaches the dashboard.
    await expect(page.locator('.login-error')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('input[type="email"]')).toBeVisible();
    await expect(page.locator('.dashboard-content')).toHaveCount(0);
  });

  test('a signed-in admin saves an organization setting through the UI, it persists, and a PUT without the CSRF token gets 403', async ({
    page,
    context,
  }) => {
    // The sign-in library allows a few sign-in attempts per address in a short
    // window; setup and the two tests above have just used them.
    await page.waitForTimeout(11_000);
    await context.clearCookies();
    await signInViaForm(page);

    // The login form authenticates with the session cookie only; no bearer token
    // is stored, so this save exercises the CSRF-token path.
    expect(await page.evaluate(() => localStorage.getItem('helios_token'))).toBeNull();

    await page.goto('/admin/settings');
    await page.getByTestId('settings-tab-organization').click();
    await expect(page.getByRole('heading', { name: 'Organization Settings' })).toBeVisible({ timeout: 20_000 });

    const nameInput = page.locator('.form-group', { hasText: 'Organization Name' }).locator('input');
    await expect(nameInput).toHaveValue(ORG.name);

    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await nameInput.fill(RENAMED_ORG);

    // Settings reloads the page itself after a successful save.
    const reloaded = page.waitForEvent('load');
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes('/api/v1/organization/settings') && r.request().method() === 'PUT',
      ),
      page.getByRole('button', { name: 'Save', exact: true }).click(),
    ]);
    const sent = await response.request().allHeaders();
    expect(sent['x-csrf-token'], 'the UI sends the CSRF token').toBeTruthy();
    expect(sent['authorization'], 'cookie session only, no bearer token').toBeUndefined();
    // The page reloads itself after a successful save, so the body is not read here;
    // the read-back below confirms what was stored.
    expect(response.status()).toBe(200);

    // Persistence: after that fresh page load, read it back from the UI and the API.
    await reloaded;
    await page.getByTestId('settings-tab-organization').click({ timeout: 20_000 });
    await expect(
      page.locator('.form-group', { hasText: 'Organization Name' }).locator('input'),
    ).toHaveValue(RENAMED_ORG, { timeout: 20_000 });

    const current = await page.request.get('/api/v1/organization/current');
    expect((await current.json()).data.name).toBe(RENAMED_ORG);

    // API level, reusing this signed-in session rather than signing in again:
    // a cookie-authenticated PUT without X-CSRF-Token is refused.
    const cookies = await context.cookies();
    expect(cookies.find((c) => /helios\.session_token/.test(c.name)), 'session cookie').toBeTruthy();
    const csrf = cookies.find((c) => c.name === 'helios_csrf');
    expect(csrf, 'CSRF cookie issued').toBeTruthy();

    // page.request shares the browser context's cookie jar (session + CSRF cookie).
    const body = { name: RENAMED_ORG, domain: ORG.domain };
    const refused = await page.request.put('/api/v1/organization/settings', { data: body });
    expect(refused.status()).toBe(403);

    // Same request with the token succeeds, so the 403 above is the CSRF check.
    const accepted = await page.request.put('/api/v1/organization/settings', {
      data: body,
      headers: { 'X-CSRF-Token': csrf!.value },
    });
    expect(accepted.status()).toBe(200);

    // The API reference and the assistant tools, as this image serves them. That
    // they are complete is backend/scripts/check-api-document.mjs.
    const document = await (await page.request.get('/api/v1/openapi.json')).json();
    expect(Object.keys(document.paths).length).toBeGreaterThan(0);
    const tools = await page.request.get('/api/v1/mcp/tools');
    expect((await tools.json()).data.length).toBeGreaterThan(0);
  });

  test('an account an admin creates with a password can sign in through the form', async ({
    page,
    context,
    browser,
  }) => {
    // The sign-in library allows a few sign-in attempts per address in a short
    // window, and the tests above have just used them from this one address.
    await page.waitForTimeout(11_000);
    await context.clearCookies();
    await signInViaForm(page);
    const csrf = (await context.cookies()).find((c) => c.name === 'helios_csrf');
    expect(csrf, 'CSRF cookie issued').toBeTruthy();

    // Throwaway fixture values for a disposable DB.
    const member = { email: 'e2e-member@e2e-firstrun.test', password: 'e2e_member_pw_2026' };
    const created = await page.request.post('/api/v1/organization/users', {
      headers: { 'X-CSRF-Token': csrf!.value },
      data: {
        email: member.email,
        first_name: 'Mem',
        last_name: 'Ber',
        role: 'user',
        password_setup_method: 'admin_set',
        password: member.password,
      },
    });
    expect(created.status(), await created.text()).toBeLessThan(300);

    // An administrator is never created directly, and the message says where to go.
    const refused = await page.request.post('/api/v1/organization/users', {
      headers: { 'X-CSRF-Token': csrf!.value },
      data: {
        email: 'e2e-second-admin@e2e-firstrun.test',
        first_name: 'Sec',
        last_name: 'Ond',
        role: 'admin',
        password_setup_method: 'admin_set',
        password: member.password,
      },
    });
    expect(refused.status()).toBeGreaterThanOrEqual(400);
    expect(await refused.text()).toContain('Roles & Admins');

    // A separate browser session: the new account signs in with that password.
    const other = await browser.newContext();
    const memberPage = await other.newPage();
    await memberPage.goto('/');
    await memberPage.fill('input[type="email"]', member.email);
    await memberPage.fill('input[type="password"]', member.password);
    await memberPage.click('button[type="submit"]');
    await memberPage.waitForSelector('input[type="email"]', { state: 'hidden', timeout: 20_000 });
    expect((await other.cookies()).find((c) => /helios\.session_token/.test(c.name)), 'session cookie').toBeTruthy();
    await other.close();
  });

  // Rule-based (dynamic) membership lives on a group's Rules tab, which shows
  // only for Helios-only groups. Until Create Group offered a Helios-only choice,
  // no screen could reach it.
  test('an admin creates a Helios-only group from Create Group and reaches its Rules tab', async ({
    page,
    context,
  }) => {
    // The sign-in library allows a few sign-in attempts per address in a short
    // window, and the tests above have just used them from this one address.
    await page.waitForTimeout(11_000);
    await context.clearCookies();
    await signInViaForm(page);

    await page.goto('/admin/groups');
    await page.getByRole('button', { name: 'Create Group' }).click();
    await page.getByTestId('create-group-platform').selectOption('manual');

    // A Helios-only group has no email address.
    await expect(page.getByPlaceholder('group@example.com')).toHaveCount(0);
    await page.getByPlaceholder('My Team').fill('E2E Rule Group');

    const [created] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().endsWith('/api/v1/organization/groups') && r.request().method() === 'POST',
      ),
      page.locator('button.btn-primary', { hasText: 'Create Group' }).last().click(),
    ]);
    expect(created.status(), await created.text()).toBe(201);
    const groupId = (await created.json()).data.id as string;

    // The new group opens; its Rules tab is there and opens.
    const panel = page.locator('.group-slideout');
    await expect(panel.getByRole('heading', { level: 2, name: 'E2E Rule Group' })).toBeVisible({ timeout: 20_000 });
    await panel.locator('.slideout-tab', { hasText: 'Rules' }).click();
    await expect(panel.getByRole('heading', { name: 'Membership Rules' })).toBeVisible();
    // Both ways to switch on rules: the tab header button and the static-group prompt.
    await expect(panel.getByRole('button', { name: 'Enable Dynamic', exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Enable Dynamic Membership', exact: true })).toBeVisible();

    // Stored as a Helios-only group: no email, nothing in Google or Microsoft 365.
    // The group is core's item; Helios's own fields (group_type) are on /details.
    const read = await page.request.get(`/api/v1/organization/groups/${groupId}`);
    const group = (await read.json()).data;
    const details = await page.request.get('/api/v1/organization/groups/details');
    const mine = ((await details.json()).data as Array<{ id: string; group_type: string }>).find((d) => d.id === groupId);
    expect(group.external_source).toBeNull();
    expect(mine?.group_type).toBe('helios');
    expect(group.membership_type).toBe('assigned');
    expect(group.email).toBeNull();
    expect(group.external_id).toBeNull();
  });

  // My Account (F179): released builds had no screen for two-factor sign-in.
  // Goes through the bundled nginx on purpose: confirming a code answers with
  // several cookies at once, which nginx's default header buffer refused (F195).
  test('My Account turns two-factor on, sign-in then asks for a code, and it turns off again', async ({ page, context }) => {
    test.setTimeout(150_000);
    await context.clearCookies();
    await signInViaForm(page);
    await openMyAccount(page);
    const section = page.locator('.two-factor');
    await expect(section.getByText('Off', { exact: true })).toBeVisible();

    await section.getByRole('button', { name: 'Turn on', exact: true }).click();
    await page.locator('#tf-password').fill(ADMIN.password);
    const [enabled] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/auth/two-factor/enable')),
      page.getByRole('button', { name: 'Continue', exact: true }).click(),
    ]);
    expect(enabled.status()).toBe(200);
    const uri = (await enabled.json()).totpURI as string;
    expect(uri).toMatch(/^otpauth:\/\/totp\//);

    await page.locator('#tf-code').fill(totpCode(uri));
    const [verified] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/auth/two-factor/verify-totp')),
      page.getByRole('dialog').getByRole('button', { name: 'Turn on', exact: true }).click(),
    ]);
    expect(verified.status(), 'nginx must pass the answer through (F195)').toBe(200);
    await expect(page.getByText('Two-factor authentication is on.')).toBeVisible();
    await expect(page.locator('.two-factor-codes code')).toHaveCount(10);
    await page.getByRole('button', { name: 'Done', exact: true }).click();

    // Still on after a reload: read from where better-auth records it (F196).
    await page.reload();
    await expect(page.locator('.two-factor').getByText('On', { exact: true })).toBeVisible({ timeout: 20_000 });

    // A cold sign-in now asks for a code after the password.
    await context.clearCookies();
    await page.evaluate(() => localStorage.clear());
    await page.goto('/');
    await page.fill('input[type="email"]', ADMIN.email);
    await page.fill('input[type="password"]', ADMIN.password);
    await page.click('button[type="submit"]');
    const codeField = page.getByPlaceholder('000000');
    await expect(codeField).toBeVisible({ timeout: 20_000 });
    await codeField.fill(totpCode(uri));
    await page.getByRole('button', { name: 'Verify', exact: true }).click();
    await page.waitForSelector('input[type="email"]', { state: 'hidden', timeout: 20_000 });
    await expectDashboard(page);

    // Turn it off again, so later runs and tests sign in with a password only.
    await openMyAccount(page);
    await page.locator('.two-factor').getByRole('button', { name: 'Turn off', exact: true }).click();
    await page.locator('#tf-password').fill(ADMIN.password);
    await page.getByRole('dialog').getByRole('button', { name: 'Turn off', exact: true }).click();
    await expect(page.locator('.two-factor').getByText('Off', { exact: true })).toBeVisible({ timeout: 20_000 });
  });

  // Passkeys, with Chrome's virtual authenticator standing in for a fingerprint
  // reader or security key. Passkeys are expected to work in every ObiLabs product.
  test('My Account adds a passkey, it signs in without a password, and a removed one is refused', async ({ page, context }) => {
    test.setTimeout(150_000);
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
    });

    // The sign-in library allows a few password sign-ins per address every ten
    // seconds, and the test before this one has just used them.
    await page.waitForTimeout(11_000);
    await context.clearCookies();
    await signInViaForm(page);
    await openMyAccount(page);
    await expect(page.getByText('No passkeys yet.')).toBeVisible({ timeout: 20_000 });

    await page.getByRole('button', { name: 'Add a passkey' }).click();
    await page.locator('#pk-name').fill('E2E key');
    await page.getByRole('button', { name: 'Add passkey', exact: true }).click();
    const item = page.locator('.two-factor-passkey-list li');
    await expect(item).toHaveCount(1, { timeout: 20_000 });
    await expect(item).toContainText('E2E key');
    expect((await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials).toHaveLength(1);

    // Signed out, then in with the passkey alone. The same page keeps the
    // virtual authenticator, so clear the session instead of opening a new one.
    await context.clearCookies();
    await page.evaluate(() => localStorage.clear());
    await page.goto('/');
    await page.getByRole('button', { name: 'Sign in with Passkey' }).click();
    await page.waitForSelector('input[type="email"]', { state: 'hidden', timeout: 20_000 });
    await expectDashboard(page);
    expect(await page.evaluate(() => localStorage.getItem('helios_user'))).toContain(ADMIN.email);

    // Removed, it no longer signs anyone in.
    await openMyAccount(page);
    await page.getByRole('button', { name: 'Remove E2E key' }).click();
    await expect(page.getByText('No passkeys yet.')).toBeVisible({ timeout: 20_000 });
    await context.clearCookies();
    await page.evaluate(() => localStorage.clear());
    await page.goto('/');
    await page.getByRole('button', { name: 'Sign in with Passkey' }).click();
    await expect(page.getByText('Passkey not found')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('input[type="email"]')).toBeVisible();
  });
});
