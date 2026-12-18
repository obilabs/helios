/**
 * Setup for the screen tests (`*.test.tsx`, jsdom). Adds the jest-dom
 * matchers (`toBeInTheDocument`, ...) and clears the page, the faked API and
 * any other stubbed global after every test.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, vi } from 'vitest';
import { takeUnansweredCalls } from './renderPage';

// findBy* waits up to 1 s by default; a busy CI runner can take longer to
// draw a page the first time.
configure({ asyncUtilTimeout: 5000 });

// jsdom has no matchMedia; the toast library asks it for the colour scheme.
if (!window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  const unanswered = takeUnansweredCalls();
  if (unanswered.length > 0) {
    throw new Error(
      `The page made requests no fake answered: ${unanswered.map((call) => call.key).join(', ')}. ` +
        'Add them to fakeApi().',
    );
  }
});
