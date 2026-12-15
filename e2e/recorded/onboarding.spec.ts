import { randomBytes } from 'node:crypto';
import { test, expect, signIn } from './fixtures';
import { BASE_URL, DOMAIN } from './env';
import { deleteInGoogle, findPersonRow, pickOption } from './helpers';

// A new hire through the full onboarding wizard, their first sign-in, what a
// regular user can and cannot see, and delete in Google at the end, which
// releases the licence again.

// E2E_HIRE_LOCAL lets a practice run against a used stack pick a fresh address;
// recordings always use the default.
const HIRE = { first: 'Suite', last: 'Hire', local: process.env.E2E_HIRE_LOCAL || 'suite.hire' };
const TEMPLATE = 'E2E joiner';

test('creating an onboarding template', async ({ page }) => {
  await signIn(page);
  await page.goto(`${BASE_URL}/admin/onboarding-templates`);
  await page.getByRole('button', { name: 'New Template' }).click();
  await page.getByRole('textbox', { name: 'Template Name *' }).fill(TEMPLATE);
  await page.getByRole('textbox', { name: 'Description' }).fill('Recorded browser tests: all staff group, default template.');
  await page.getByRole('checkbox', { name: 'Set as default template' }).check();
  await page.getByRole('button', { name: 'Group Memberships' }).click();
  await page.getByRole('checkbox', { name: new RegExp(`^All staff all-staff@`) }).check();
  await page.getByRole('button', { name: 'Create Template' }).last().click();
  await expect(page.getByText(TEMPLATE).first()).toBeVisible({ timeout: 30_000 });
});

test('a new hire: full onboarding, first sign-in, the regular-user views, delete in Google', async ({ page, browser }) => {
  test.setTimeout(420_000);
  const email = `${HIRE.local}@${DOMAIN}`;
  await signIn(page);

  // Joiner through the wizard, with the default template.
  await page.goto(`${BASE_URL}/admin/users`);
  await page.getByRole('button', { name: 'Add User' }).click();
  await page.getByRole('button', { name: /^Full Onboarding/ }).click();
  await page.getByRole('textbox', { name: 'First Name *' }).fill(HIRE.first);
  await page.getByRole('textbox', { name: 'Last Name *' }).fill(HIRE.last);
  await page.getByRole('textbox', { name: 'Work Email *' }).fill(email);
  await page.getByRole('textbox', { name: 'Job Title' }).fill('Analyst');
  await pickOption(page.getByRole('combobox', { name: 'Manager' }), 'Marcus Chen');
  await page.getByRole('button', { name: 'Next' }).click(); // template
  await expect(page.getByRole('radio').first()).toBeChecked();
  await page.getByRole('button', { name: 'Next' }).click(); // review
  await expect(page.getByRole('heading', { name: `Template: ${TEMPLATE}` })).toBeVisible();
  await page.getByRole('button', { name: 'Next' }).click(); // confirm
  await page.getByRole('button', { name: /Create User|Start Onboarding|Confirm/ }).last().click();
  await expect(page.getByRole('heading', { name: /^(User Onboarding Initiated|User created, with steps to finish)$/ })).toBeVisible({ timeout: 120_000 });

  // The first password, revealed once by the admin as the wizard says.
  const row = await findPersonRow(page, HIRE.local, /^Active [(]/);
  await row.click();
  await page.getByRole('button', { name: 'Settings', exact: true }).last().click();
  await page.getByRole('button', { name: 'Reveal Initial Password' }).click();
  const firstPassword = (await page.locator('.initial-password-reveal code').innerText()).trim();
  expect(firstPassword.length).toBeGreaterThanOrEqual(8);

  // First sign-in as the new hire, in a browser of their own.
  const hireContext = await browser.newContext();
  const hire = await hireContext.newPage();
  try {
    await hire.goto(`${BASE_URL}/`);
    await hire.getByRole('textbox', { name: 'Email Address' }).fill(email);
    await hire.getByRole('textbox', { name: 'Password' }).fill(firstPassword);
    await hire.getByRole('button', { name: 'Sign In', exact: true }).click();
    // The admin knows this password, so Helios makes the hire choose their own first.
    await expect(hire.getByRole('heading', { name: 'Choose your own password' })).toBeVisible({ timeout: 20_000 });
    const ownPassword = `S1-${randomBytes(12).toString('base64url')}`;
    await hire.getByRole('textbox', { name: 'Current Password' }).fill(firstPassword);
    await hire.getByRole('textbox', { name: 'New Password', exact: true }).fill(ownPassword);
    await hire.getByRole('textbox', { name: 'Confirm New Password' }).fill(ownPassword);
    await hire.getByRole('button', { name: 'Change Password' }).click();
    await expect(hire.getByRole('heading', { name: 'Choose your own password' })).toHaveCount(0, { timeout: 30_000 });
    await expect(hire.getByRole('button', { name: 'User menu' })).toBeVisible();
    // No way into the admin console.
    await expect(hire.getByRole('button', { name: 'Admin Console' })).toHaveCount(0);

    // What a regular user sees: home, their profile, colleagues, the org chart.
    await expect(hire.getByRole('heading', { name: 'Welcome Back' })).toBeVisible();
    await hire.goto(`${BASE_URL}/my-profile`);
    await expect(hire.getByRole('heading', { name: `${HIRE.first} ${HIRE.last}`, level: 2 })).toBeVisible({ timeout: 15_000 });
    await expect(hire.getByText(email)).toBeVisible();
    await hire.goto(`${BASE_URL}/people`);
    await expect(hire.getByRole('heading', { name: 'Marcus Chen', level: 3 })).toBeVisible({ timeout: 15_000 });
    await hire.goto(`${BASE_URL}/org-chart`);
    await hire.getByRole('button', { name: 'List View' }).click();
    await expect(hire.getByText('Marcus Chen').first()).toBeVisible({ timeout: 15_000 });

    // Admin pages opened by address are refused.
    for (const path of ['/admin/users', '/admin/settings', '/admin/external-sharing']) {
      await hire.goto(`${BASE_URL}${path}`);
      await expect(hire.getByRole('heading', { name: 'For administrators only' }), path).toBeVisible({ timeout: 15_000 });
    }

    // Next day: the hire signs in again with the password they chose, and the
    // one the admin saw no longer works.
    const signInAs = async (password: string) => {
      await hireContext.clearCookies();
      await hire.goto(`${BASE_URL}/`);
      await hire.getByRole('textbox', { name: 'Email Address' }).fill(email);
      await hire.getByRole('textbox', { name: 'Password' }).fill(password);
      await hire.getByRole('button', { name: 'Sign In', exact: true }).click();
      return hire.getByRole('button', { name: 'User menu' })
        .waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false);
    };
    expect(await signInAs(ownPassword), 'sign-in with the password the hire chose').toBe(true);
    expect(await signInAs(firstPassword), 'sign-in with the first password the admin saw').toBe(false);
  } finally {
    await hireContext.close();
  }

  // Leaver: delete in Google, which releases the licence.
  await deleteInGoogle(page, HIRE.local, /^Active [(]/);
});
