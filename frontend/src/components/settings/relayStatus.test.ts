import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { relayStatus } from './relayStatus';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('API Relay card: the status line', () => {
  it('off: says requests pass through, and for administrators only', () => {
    const { tone, text } = relayStatus('off');
    expect(tone).toBe('off');
    expect(text).toMatch(/Enforcement is off/);
    expect(text).toMatch(/pass through for administrators only/);
  });

  it('switch on, relay off: says every request is refused', () => {
    const { tone, text } = relayStatus('refusing');
    expect(tone).toBe('refusing');
    expect(text).toMatch(/every request to the Google API proxy is refused/);
    // This state used to read "Enforcement is INACTIVE" while everything was refused.
    expect(text).not.toMatch(/inactive/i);
    expect(text).toMatch(/Enforcement is on/);
  });

  it('both on: says only the allow rules pass', () => {
    const { tone, text } = relayStatus('enforcing');
    expect(tone).toBe('enforcing');
    expect(text).toMatch(/only requests that match an allow rule below pass/);
  });

  it('the three states read differently', () => {
    const texts = ['off', 'refusing', 'enforcing'].map((s) => relayStatus(s).text);
    expect(new Set(texts).size).toBe(3);
  });

  it('a state it does not know is reported as unknown, not as one of the three', () => {
    for (const state of [undefined, null, '', 'active', 'inactive', 'OFF']) {
      const { tone, text } = relayStatus(state);
      expect(tone).toBe('unknown');
      expect(text).toMatch(/could not be read/);
    }
  });

  it('the card takes the state from the backend and does not work it out from the switches', () => {
    const card = readFileSync(join(HERE, 'RelayAccessSettings.tsx'), 'utf8');
    expect(card).toMatch(/relayStatus\(config\.state\)/);
    // The old line combined the two switches (through enforcement_active) to
    // choose between two messages.
    expect(card).not.toMatch(/enforcement_active/);
    expect(card).not.toMatch(/Enforcement is (ACTIVE|INACTIVE)/);
  });

  it('every tone has a style', () => {
    const css = readFileSync(join(HERE, 'RelayAccessSettings.css'), 'utf8');
    for (const tone of ['off', 'refusing', 'enforcing', 'unknown']) {
      expect(css).toContain(`.relay-status.${tone}`);
    }
  });
});
