import { describe, it, expect } from 'vitest';
import { driftSides } from './fieldDrift';

describe('driftSides', () => {
  it('labels each value with the system that holds it, Helios first', () => {
    const [helios, google] = driftSides('a@example.test', 'b@example.test');
    expect(helios).toMatchObject({ system: 'Helios', label: 'In Helios', text: 'a@example.test', isSet: true });
    expect(google).toMatchObject({ system: 'Google', label: 'In Google', text: 'b@example.test', isSet: true });
  });

  it('says "not set" for a missing or blank value instead of showing nothing', () => {
    const [helios, google] = driftSides('a@example.test', null);
    expect(google).toMatchObject({ label: 'In Google', text: 'not set', isSet: false });
    expect(helios.isSet).toBe(true);
    expect(driftSides('  ', '')[0]).toMatchObject({ text: 'not set', isSet: false });
  });
});
