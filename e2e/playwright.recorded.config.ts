import { defineConfig, devices } from '@playwright/test';

/**
 * Recorded browser tests (e2e/recorded). See recorded/env.ts for the two modes.
 * Replay mode runs against the disposable stack started by run-recorded.sh,
 * which answers Google calls from e2e/cassettes. Tests run one at a time, in
 * file order, because each one owns a cassette.
 */
export default defineConfig({
  testDir: './recorded',
  globalSetup: require.resolve('./recorded/global-setup.ts'),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['list'], ['html', { outputFolder: 'playwright-report-recorded', open: 'never' }]] : [['list']],
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
