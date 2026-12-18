import { fileURLToPath } from 'url';
import { defineConfig } from 'vitest/config';

// Standalone Vitest config (kept separate from vite.config.ts so tests do not
// pull in the React plugin or dev-server proxy). Two projects:
//
// - unit:   `*.test.ts`, plain functions, in Node (fast, no DOM).
// - screen: `*.test.tsx`, pages drawn with Testing Library in jsdom. See
//           src/test/renderPage.tsx and the README's "Screen tests".
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          environment: 'node',
          include: ['src/**/*.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'screen',
          environment: 'jsdom',
          include: ['src/**/*.test.tsx'],
          setupFiles: ['./src/test/setup.ts'],
          // Drawing a page in jsdom is slow the first time, and slower on a
          // busy CI runner; the 5 s default fails on and off.
          testTimeout: 15000,
        },
      },
    ],
  },
});
