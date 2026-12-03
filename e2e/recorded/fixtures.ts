import { test as base, expect, type APIRequestContext, type Page } from '@playwright/test';
import { appendFileSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ADMIN, BASE_URL, MODE } from './env';
import { dismissViewOnboarding } from '../tests/utils/test-helpers';

/** A cassette name from the test's file and title: lower-case words joined by hyphens. */
export function cassetteName(file: string, title: string): string {
  const base = basename(file).replace(/\.spec\.ts$/, '');
  return `${base}-${title}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
}

async function serverTime(request: APIRequestContext): Promise<string> {
  const res = await request.get(`${BASE_URL}/api/v1/auth/methods`);
  const date = res.headers()['date'];
  return new Date(date ?? Date.now()).toISOString();
}

export async function signIn(page: Page): Promise<void> {
  await page.goto(BASE_URL + '/');
  await page.getByRole('textbox', { name: 'Email Address' }).fill(ADMIN.email);
  await page.getByRole('textbox', { name: 'Password' }).fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await expect(page.getByRole('button', { name: 'User menu' })).toBeVisible({ timeout: 20_000 });
  // A first sign-in shows the view tour; choose the default, as a person would.
  await dismissViewOnboarding(page);
}

/**
 * Every recorded test gets its cassette loaded (replay) or its time window
 * marked (live), and in replay fails if any Google call had no recording.
 */
export const test = base.extend<{ cassette: string }>({
  cassette: [
    async ({ request }, use, testInfo) => {
      const name = cassetteName(testInfo.file, testInfo.title);
      if (MODE === 'replay') {
        const res = await request.post(`${BASE_URL}/api/v1/__test/cassette`, { data: { name } });
        expect(res.ok(), `cassette ${name} must exist: record it in live mode first`).toBeTruthy();
        await use(name);
        const status = await (await request.get(`${BASE_URL}/api/v1/__test/cassette`)).json();
        expect(status.data.misses, 'Google calls with no recording').toEqual([]);
      } else {
        // One second either side covers the server clock's whole-second Date header.
        const start = new Date(Date.parse(await serverTime(request)) - 1000).toISOString();
        await use(name);
        const end = new Date(Date.parse(await serverTime(request)) + 1000).toISOString();
        const dir = join(__dirname, '..', 'cassettes', 'raw');
        mkdirSync(dir, { recursive: true });
        appendFileSync(join(dir, `markers-${process.env.E2E_RUN ?? 'run'}.jsonl`), JSON.stringify({ name, start, end }) + '\n');
      }
    },
    { auto: true },
  ],
});

export { expect };
