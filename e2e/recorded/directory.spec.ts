import { test, expect, signIn } from './fixtures';
import { BASE_URL, personaEmail } from './env';

test('a manual sync lists the people in Google', async ({ page }) => {
  // Known issue: after "Sync now" the user list keeps its old contents until
  // the page is reloaded, so a fresh install shows only the admin. The soft
  // check records it; remove test.fail() once the list refreshes by itself.
  test.fail();
  await signIn(page);
  await page.goto(`${BASE_URL}/admin/users`);
  await page.getByRole('button', { name: /^Google Workspace ·/ }).click();
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect.soft(page.getByText(personaEmail('ava')), 'the list refreshes after a sync').toBeVisible({ timeout: 20_000 });

  await page.reload();
  await expect(page.getByText(personaEmail('ava'))).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(personaEmail('marcus'))).toBeVisible();
});
