import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * After a key is created, the API keys list in Settings > Advanced must load
 * it without a page reload. The list fetches in an effect, so the parent hands
 * it a counter that changes when a key is created. The frontend tests run
 * without a DOM, so this checks the wiring in the source.
 */
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('API key list reloads after a key is created', () => {
  it('ApiKeyList refetches when refreshKey changes', () => {
    const list = read('./ApiKeyList.tsx');
    expect(list).toMatch(/refreshKey\??:\s*number/);
    expect(list).toMatch(/\}, \[organizationId, filter, typeFilter, refreshKey\]\);/);
  });

  it('Settings passes a counter and bumps it when the wizard creates a key', () => {
    const settings = read('../Settings.tsx');
    const list = settings.match(/<ApiKeyList[\s\S]*?\/>/)?.[0] ?? '';
    expect(list).toMatch(/refreshKey=\{(\w+)\}/);
    const counter = list.match(/refreshKey=\{(\w+)\}/)![1];
    const setter = `set${counter.charAt(0).toUpperCase()}${counter.slice(1)}`;
    const wizard = settings.match(/<ApiKeyWizard[\s\S]*?\/>/)?.[0] ?? '';
    expect(wizard).toContain(`${setter}(`);
  });
});
