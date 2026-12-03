import { randomBytes } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { test, expect, signIn } from './fixtures';
import { BASE_URL, DOMAIN, PERSONAS } from './env';

// A joiner and a leaver, end to end, leaving the tenant as it was: the person is
// created in Google, suspended and restored, offboarded (Drive to a colleague),
// and deleted in Google, which releases the licence again.

// E2E_PERSON_LOCAL lets a practice run against a used stack pick a fresh address;
// recordings always use the default.
const PERSON = { first: 'Suite', last: 'Person', local: process.env.E2E_PERSON_LOCAL || 'suite.person' };
const TEMPLATE = 'E2E leaver';

async function pickOption(combo: Locator, text: string): Promise<void> {
  const value = await combo.evaluate(
    (el: HTMLSelectElement, t: string) => [...el.options].find((o) => o.text.includes(t))?.value ?? '',
    text,
  );
  expect(value, `an option containing ${text}`).not.toBe('');
  await combo.selectOption(value);
}

async function findPersonRow(page: Page, tab?: RegExp): Promise<Locator> {
  const row = page.getByRole('row', { name: new RegExp(`${PERSON.local.replace('.', '[.]')}@`) });
  // A status change can take a moment to show; look again with a fresh load.
  await expect(async () => {
    await page.goto(`${BASE_URL}/admin/users`);
    if (tab) await page.getByRole('button', { name: tab }).click();
    await page.getByRole('textbox', { name: 'Search', exact: true }).fill(PERSON.local);
    await expect(row).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 90_000 });
  return row;
}

test('creating an offboarding template', async ({ page }) => {
  await signIn(page);
  await page.getByRole('button', { name: 'Offboarding templates' }).click();
  await page.getByRole('button', { name: /^(New Template|Create Template)$/ }).first().click();
  await page.getByRole('textbox', { name: 'Template Name *' }).fill(TEMPLATE);
  await page.getByRole('textbox', { name: 'Description' }).fill('Recorded browser tests: Drive to a colleague, keep mailbox, suspend.');
  await page.getByRole('radio', { name: /^Transfer to specific user/ }).check();
  await pickOption(page.getByRole('combobox', { name: 'Transfer files to' }), PERSONAS.marcus);
  await page.getByRole('button', { name: 'Email Handling' }).click();
  await page.getByRole('radio', { name: /^Keep mailbox/ }).check();
  await page.getByRole('button', { name: 'Calendar Handling' }).click();
  await page.getByRole('checkbox', { name: 'Transfer ownership of meetings they organize' }).uncheck();
  await page.getByRole('button', { name: 'Create Template' }).last().click();
  await expect(page.getByText(TEMPLATE).first()).toBeVisible({ timeout: 30_000 });
});

test('a joiner and leaver: add in Google, suspend, restore, offboard, delete in Google', async ({ page }) => {
  test.setTimeout(420_000);
  const email = `${PERSON.local}@${DOMAIN}`;
  // A one-off password for an account this test deletes again; never stored.
  const password = `S1-${randomBytes(12).toString('base64url')}`;
  await signIn(page);

  // Joiner: Quick Add, created in Google.
  await page.goto(`${BASE_URL}/admin/users`);
  await page.getByRole('button', { name: 'Add User' }).click();
  await page.getByRole('button', { name: /^Quick Add/ }).click();
  await page.getByRole('textbox', { name: 'John' }).fill(PERSON.first);
  await page.getByRole('textbox', { name: 'Doe' }).fill(PERSON.last);
  await page.getByRole('textbox', { name: 'user@company.com' }).fill(email);
  await page.getByRole('radio', { name: 'Set password now' }).check();
  await page.getByRole('textbox', { name: 'Min 8 characters' }).fill(password);
  await page.getByRole('textbox', { name: 'Confirm password' }).fill(password);
  await page.getByRole('button', { name: 'Create User' }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).last().click({ timeout: 60_000 });

  let row = await findPersonRow(page, /^Active [(]/);
  // Known issue: right after creating an account Google answers "User creation
  // is not complete", and Helios's suspend/restore then changes Helios only or
  // fails without saying so. Give Google time first; remove this wait once
  // Helios waits for (or retries) Google itself.
  await page.waitForTimeout(60_000);

  // Suspend and restore from the row menu.
  await row.locator('.btn-ellipsis').click();
  await page.getByRole('button', { name: 'Suspend', exact: true }).click();
  await page.getByRole('button', { name: 'Suspend', exact: true }).last().click();
  row = await findPersonRow(page, /^Suspended [(]/);
  await row.locator('.btn-ellipsis').click();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  const confirmRestore = page.getByRole('button', { name: 'Restore', exact: true }).last();
  if (await confirmRestore.isVisible().catch(() => false)) await confirmRestore.click();
  row = await findPersonRow(page, /^Active [(]/);

  // Leaver: the offboarding wizard with the recorded template.
  await page.goto(`${BASE_URL}/admin/offboarding/user`);
  await page.getByRole('textbox', { name: 'Search by name, email, or department...' }).fill(PERSON.local);
  await page.getByRole('heading', { name: `${PERSON.first} ${PERSON.last}`, level: 3 }).click();
  await page.getByRole('button', { name: 'Next' }).click(); // direct reports
  await page.getByRole('button', { name: 'Next' }).click(); // template
  await page.getByRole('heading', { name: TEMPLATE, level: 3 }).click();
  await page.getByRole('button', { name: 'Next' }).click(); // schedule
  await expect(page.getByRole('radio', { name: /^Execute immediately/ })).toBeChecked();
  await page.getByRole('button', { name: 'Next' }).click(); // confirm
  await page.getByRole('button', { name: 'Confirm Offboarding' }).click();
  await expect(page.getByRole('heading', { name: 'Offboarding Initiated' })).toBeVisible({ timeout: 240_000 });
  await expect(page.getByText(/\d+ completed, 0 failed/)).toBeVisible();

  // Delete in Google, which releases the licence.
  row = await findPersonRow(page, /^Suspended [(]/);
  await row.locator('.btn-ellipsis').click();
  await page.getByRole('button', { name: 'Delete...' }).click();
  await page.getByText('Delete in Google (recommended)').click();
  await page.getByRole('button', { name: 'Confirm Delete' }).click();
  row = await findPersonRow(page, /^Deleted [(]/);
});
