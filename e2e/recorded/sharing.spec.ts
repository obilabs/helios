import { test, expect, signIn } from './fixtures';
import { BASE_URL } from './env';

test('a full external sharing scan runs and reports', async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  await page.goto(`${BASE_URL}/admin/external-sharing`);
  await page.getByRole('button', { name: 'Run Full Scan' }).click();
  await expect(page.getByText(/accounts? scanned|No external shares|shared with/i).first()).toBeVisible({ timeout: 150_000 });
});
