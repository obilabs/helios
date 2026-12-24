# React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Babel](https://babeljs.io/) for Fast Refresh
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/) for Fast Refresh

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

You can also install [eslint-plugin-react-x](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

## Tests

`npm test` runs Vitest with two projects (`vitest.config.ts`):

- **unit**: `src/**/*.test.ts`, in Node. Plain functions: request builders, list helpers, reply readers.
- **screen**: `src/**/*.test.tsx`, in jsdom with Testing Library. A page is drawn and driven the way a person
  uses it. Use one whenever a page's behaviour depends on the session's permissions or on how it handles a
  failed request; a helper test cannot see what the page shows.

Run one project with `npx vitest run --project screen` (or `unit`). Screen tests are type-checked by
`npx tsc -b`; unit tests are not.

### Writing a screen test

`src/test/renderPage.tsx` draws a page inside the providers the app gives it (router, query client, toasts,
and the session's permissions) and fakes the API at `fetch`, so the real `api()` code reads the replies.
See `src/pages/MediaFiles.test.tsx` for a full example.

```tsx
import { expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { MediaFiles } from './MediaFiles';
import { fakeApi, ok, page, refuse, renderPage } from '../test/renderPage';

it('lists files for a reader', async () => {
  const api = fakeApi({
    'GET /api/v1/media-files/status': ok({ is_configured: true }),
    'GET /api/v1/media-files/settings': refuse(403, 'forbidden', 'Not allowed.'),
    'GET /api/v1/media-files': page([{ id: '1', name: 'Logo', mime_type: 'image/png' }]),
    'GET /api/v1/media-files/folders': ok([]),
  });
  const { user } = renderPage(<MediaFiles organizationId="org-1" />, { permissions: ['signatures:read'] });

  await user.click(await screen.findByRole('button', { name: 'Files' }));
  expect(await screen.findByText('Logo')).toBeInTheDocument();
  expect(api.called('GET /api/v1/media-files/settings')).toBe(false);
  expect(api.unhandled).toEqual([]);
});
```

- Routes are keyed `METHOD /path`; the query string is ignored. A value can be a function of the request.
- `ok(data)`, `page(rows, nextCursor)` and `refuse(status, code, message)` build replies in the core shapes.
- A request with no fake answers 404 and lands in `api.unhandled`; the setup file then fails the test, so every request a page makes must be faked.
- `permissions` are core names (`signatures:read`, `admin:full`, ...), as the session carries them.
- Query the page by role and visible text (`findByRole`, `findByText`), not by class names.
- Check a test bites: put the bug back, watch it fail, then restore the fix.
