import { describe, expect, it } from 'vitest';
import { fromGraphLicense } from './graphUser';

describe('the seat counts of a live Microsoft licence', () => {
  const seats = (enabled: number, consumed: number) =>
    fromGraphLicense({ prepaidUnits: { enabled }, consumedUnits: consumed }); // vocabulary-allow: Microsoft Graph subscribedSku field

  it('counts the seats left, and none (never a negative) when more are assigned', () => {
    expect(seats(10, 4)).toEqual({ seat_count: 10, seats_assigned: 4, seats_available: 6 });
    expect(seats(10, 12)).toEqual({ seat_count: 10, seats_assigned: 12, seats_available: 0 });
  });
});
