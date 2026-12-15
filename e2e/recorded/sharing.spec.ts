import { test, expect, signIn } from './fixtures';
import { BASE_URL, personaEmail } from './env';
import { googleAs } from './helpers';

test('a full external sharing scan runs and reports', async ({ page }) => {
  test.setTimeout(180_000);
  await signIn(page);
  await page.goto(`${BASE_URL}/admin/external-sharing`);
  await page.getByRole('button', { name: 'Run Full Scan' }).click();
  await expect(page.getByText(/accounts? scanned|No external shares|shared with/i).first()).toBeVisible({ timeout: 150_000 });
});

test('a file shared with anyone with the link is found by the scan and revoked', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page);
  const owner = personaEmail('marcus');
  const name = 'E2E share check';

  // Set up in Google: Marcus makes a document and shares it with anyone with
  // the link. No Helios screen creates shares, so this goes through Helios's
  // own Google proxy; the scan and the revoke below are what is tested.
  const created = await googleAs(page, owner, 'POST', 'drive/v3/files', { name, mimeType: 'application/vnd.google-apps.document' });
  expect(created.ok(), `create file: ${created.status()}`).toBeTruthy();
  const fileId: string = (await created.json()).id;
  try {
    const shared = await googleAs(page, owner, 'POST', `drive/v3/files/${fileId}/permissions`, { type: 'anyone', role: 'reader' });
    expect(shared.ok(), `share file: ${shared.status()}`).toBeTruthy();

    // The scan finds it, as a link anyone can open.
    await page.goto(`${BASE_URL}/admin/external-sharing`);
    await page.getByRole('button', { name: 'Run Full Scan' }).click();
    const row = page.getByRole('row', { name: new RegExp(name) });
    await expect(row).toBeVisible({ timeout: 240_000 });
    await expect(row).toContainText(/anyone/i);

    // Revoke it from the row, and Google no longer has the link permission.
    await row.getByTitle('Revoke access').click();
    await page.getByRole('button', { name: 'Revoke', exact: true }).click();
    // The open dialog hides the table from the accessibility tree, so wait for
    // it to close before looking for the row.
    await expect(page.getByText('Revoke External Access')).toHaveCount(0, { timeout: 30_000 });
    await expect(row).toHaveCount(0);
    const perms = await googleAs(page, owner, 'GET', `drive/v3/files/${fileId}/permissions`);
    expect(perms.ok()).toBeTruthy();
    expect(((await perms.json()).permissions ?? []).map((p: { type: string }) => p.type)).not.toContain('anyone');
  } finally {
    // The test's own file goes again.
    await googleAs(page, owner, 'DELETE', `drive/v3/files/${fileId}`);
  }
});
