import { test, expect, signIn } from './fixtures';
import { BASE_URL, DOMAIN, personaEmail } from './env';

test('syncing groups lists Google groups and their members', async ({ page }) => {
  await signIn(page);
  await page.goto(`${BASE_URL}/admin/groups`);
  await page.getByRole('button', { name: 'Sync Groups' }).click();
  const row = page.getByRole('row', { name: /^All staff/ });
  await expect(row).toBeVisible({ timeout: 60_000 });
  await row.click();
  await expect(page.getByRole('heading', { name: 'All staff', level: 2 })).toBeVisible();
  await page.getByRole('button', { name: 'Members', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^Group Members \(\d+\)$/ })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(personaEmail('ava'))).toBeVisible();
});

test('creating a Google group and deleting it again', async ({ page }) => {
  // Known issue: a group created in Helios is not listed until the next groups
  // sync, not even after a reload. The soft check records it; remove test.fail()
  // once the list shows a new group straight away.
  test.fail();
  const email = `e2e-suite-group@${DOMAIN}`;
  await signIn(page);
  await page.goto(`${BASE_URL}/admin/groups`);
  await page.getByRole('button', { name: 'Create Group' }).first().click();
  await expect(page.getByRole('heading', { name: 'Create New Group' })).toBeVisible();
  await page.getByRole('textbox', { name: 'group@example.com' }).fill(email);
  await page.getByRole('textbox', { name: 'My Team' }).fill('E2E suite group');
  await page.getByRole('textbox', { name: 'Group description...' }).fill('Created and deleted by the recorded browser tests.');
  await page.getByRole('button', { name: 'Create Group' }).last().click();
  await expect(page.getByRole('heading', { name: 'Create New Group' })).toBeHidden({ timeout: 60_000 });

  const row = page.getByRole('row', { name: /^E2E suite group/ });
  await expect.soft(row, 'a new group is listed straight away').toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Sync Groups' }).click();
  await expect(row).toBeVisible({ timeout: 60_000 });

  await row.click();
  await expect(page.getByRole('heading', { name: 'E2E suite group', level: 2 })).toBeVisible();
  await page.getByRole('button', { name: 'Danger', exact: true }).click();
  await page.getByRole('button', { name: 'Delete Group' }).first().click();
  await page.getByRole('button', { name: 'Delete Group' }).last().click();
  await expect(row).toHaveCount(0, { timeout: 60_000 });
});
