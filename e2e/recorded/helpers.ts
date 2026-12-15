import type { APIResponse, Locator, Page } from '@playwright/test';
import { expect } from './fixtures';
import { BASE_URL } from './env';

/** Choose the option of a native select whose text contains `text`. */
export async function pickOption(combo: Locator, text: string): Promise<void> {
  const value = await combo.evaluate(
    (el: HTMLSelectElement, t: string) => [...el.options].find((o) => o.text.includes(t))?.value ?? '',
    text,
  );
  expect(value, `an option containing ${text}`).not.toBe('');
  await combo.selectOption(value);
}

/** A person's row on the Users page, optionally on one status tab. */
export async function findPersonRow(page: Page, local: string, tab?: RegExp): Promise<Locator> {
  const row = page.getByRole('row', { name: new RegExp(`${local.replace(/[.]/g, '[.]')}@`) });
  // A status change can take a moment to show; look again with a fresh load.
  await expect(async () => {
    await page.goto(`${BASE_URL}/admin/users`);
    if (tab) await page.getByRole('button', { name: tab }).click();
    await page.getByRole('textbox', { name: 'Search', exact: true }).fill(local);
    await expect(row).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 90_000 });
  return row;
}

/** Delete a person in Google from their row menu, which releases the licence. */
export async function deleteInGoogle(page: Page, local: string, tab: RegExp): Promise<void> {
  const row = await findPersonRow(page, local, tab);
  await row.locator('.btn-ellipsis').click();
  await page.getByRole('button', { name: 'Delete...' }).click();
  await page.getByText('Delete in Google (recommended)').click();
  await page.getByRole('button', { name: 'Confirm Delete' }).click();
  await findPersonRow(page, local, /^Deleted [(]/);
}

/**
 * A call through Helios's own Google proxy, as a given person (domain-wide
 * delegation). Used only to set up Google-side state no Helios screen creates,
 * such as a file shared outside the organisation.
 */
export async function googleAs(
  page: Page,
  person: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  data?: unknown,
): Promise<APIResponse> {
  const csrf = (await page.context().cookies()).find((c) => c.name === 'helios_csrf')?.value ?? '';
  return page.request.fetch(`${BASE_URL}/api/google/${path}`, {
    method,
    headers: { 'X-Impersonate-User': person, 'X-CSRF-Token': csrf },
    data,
  });
}
