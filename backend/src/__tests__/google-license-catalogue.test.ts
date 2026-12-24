/**
 * Google's SKU ids and names live in config/google-license-skus.ts and nowhere
 * else in the shipped code. A second list goes stale and names a licence wrongly.
 */
import { describe, it, expect } from '@jest/globals';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { GOOGLE_LICENSE_PRODUCTS, SEAT_TOTAL_SKUS, productOfSku, skuName } from '../config/google-license-skus.js';

const REPO = existsSync(join(process.cwd(), 'backend/src')) ? process.cwd() : join(process.cwd(), '..');
const CATALOGUE = 'backend/src/config/google-license-skus.ts';
const skus = GOOGLE_LICENSE_PRODUCTS.flatMap((p) => Object.entries(p.skus).map(([skuId, s]) => ({ productId: p.productId, skuId, ...s })));
// "Google Vault" is also the product's plain name, used in help text; its id is checked as an id.
const NAMES = skus.map((s) => s.name).filter((n) => n !== 'Google Vault');
// Ids in quotes or in a path: a bare product word like Google-Vault is allowed in prose.
const IDS = skus.map((s) => s.skuId).filter((id) => id !== 'Google-Vault');

function* sources(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '__tests__' || e.name === 'dist') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* sources(p);
    else if (/\.(ts|tsx|js|mjs|json|sql)$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name)) yield p;
  }
}

describe('the Google licence catalogue', () => {
  it('is the only place that holds a SKU id or a SKU name', () => {
    const found: string[] = [];
    let files = 0;
    for (const root of ['backend/src', 'frontend/src', 'backend/database']) {
      for (const file of sources(join(REPO, root))) {
        const rel = relative(REPO, file).replace(/\\/g, '/');
        if (rel === CATALOGUE) continue;
        files++;
        const text = readFileSync(file, 'utf8');
        for (const word of [...IDS, ...NAMES]) if (text.includes(word)) found.push(`${rel}: ${word}`);
      }
    }
    expect(files).toBeGreaterThan(500);
    expect(found).toEqual([]);
  });

  it('holds each SKU id once', () => {
    expect(new Set(skus.map((s) => s.skuId)).size).toBe(skus.length);
  });

  it("maps a seat total only to the four parameters Google's list names", () => {
    expect(SEAT_TOTAL_SKUS).toEqual([
      { productId: 'Google-Apps', skuId: '1010020020', parameter: 'gsuite_enterprise_total_licenses' },
      { productId: 'Google-Apps', skuId: 'Google-Apps-For-Business', parameter: 'gsuite_basic_total_licenses' },
      { productId: 'Google-Apps', skuId: 'Google-Apps-Unlimited', parameter: 'gsuite_unlimited_total_licenses' },
      { productId: 'Google-Vault', skuId: 'Google-Vault', parameter: 'vault_total_licenses' },
    ]);
  });

  it('names a SKU it does not know as Google does, else by its id, never by a guess', () => {
    expect(skuName('1010020025', 'something else')).toBe('Google Workspace Business Plus');
    expect(skuName('9999', 'A new edition')).toBe('A new edition');
    expect(skuName('9999')).toBe('9999');
    expect(productOfSku('9999')).toBeNull();
    expect(productOfSku('toString')).toBeNull();
    expect(productOfSku('1010340003')).toBe('101034');
  });
});
