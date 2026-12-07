import { describe, it, expect } from 'vitest';
import { readOffboardAnswer } from './offboardOutcome';

describe('reading the offboarding answer', () => {
  it('a clean run is clean and not refused', () => {
    const o = readOffboardAnswer({ success: true, data: { stepsCompleted: ['suspend_account', 'remove_from_groups'], stepsFailed: [], stepsSkipped: ['wipe_devices'] } });
    expect(o.refused).toBe(false);
    expect(o.clean).toBe(true);
    expect(o.run.completed).toHaveLength(2);
    expect(o.reasons).toEqual([]);
  });

  it('a run the server refused before its first step is refused, with the reason', () => {
    const reason = 'pat@example.com has no reporting manager, but the template sends calendar transfer to the manager. Set a manager first or pick a template with a named target.';
    const o = readOffboardAnswer({ success: false, data: { stepsCompleted: [], stepsFailed: [], stepsSkipped: [] }, errors: [reason] });
    expect(o.refused).toBe(true);
    expect(o.clean).toBe(false);
    expect(o.reasons).toEqual([reason]);
  });

  it('a refusal reported as a failed validation step is still a refusal', () => {
    const o = readOffboardAnswer({ success: false, data: { stepsCompleted: [], stepsFailed: ['validate_config'], stepsSkipped: [] }, errors: ['Template not found'] });
    expect(o.refused).toBe(true);
    expect(o.reasons).toEqual(['Template not found']);
  });

  it('a refusal with no reason still says nothing was changed', () => {
    const o = readOffboardAnswer({ success: false, data: { stepsCompleted: [], stepsFailed: [], stepsSkipped: [] } });
    expect(o.refused).toBe(true);
    expect(o.reasons).toHaveLength(1);
    expect(o.reasons[0]).toMatch(/Nothing was changed/);
  });

  it('a run with failed steps happened: not refused, not clean, errors kept', () => {
    const o = readOffboardAnswer({ success: false, data: { stepsCompleted: ['suspend_account'], stepsFailed: ['transfer_drive'], stepsSkipped: [] }, errors: ['Drive transfer failed'] });
    expect(o.refused).toBe(false);
    expect(o.clean).toBe(false);
    expect(o.run.failed).toEqual(['transfer_drive']);
    expect(o.reasons).toEqual(['Drive transfer failed']);
  });

  it('a run whose first real step failed happened too', () => {
    const o = readOffboardAnswer({ success: false, data: { stepsCompleted: [], stepsFailed: ['suspend_account'], stepsSkipped: [] }, errors: ['Suspend failed'] });
    expect(o.refused).toBe(false);
    expect(o.clean).toBe(false);
  });

  it('a run that succeeded with a note is clean, and keeps the note', () => {
    const note = 'Shared drives: Removing shared-drive membership is not implemented yet. The person was NOT removed from any shared drive; remove them in the Google Admin console.';
    const o = readOffboardAnswer({ success: true, data: { stepsCompleted: ['suspend_account'], stepsFailed: [], stepsSkipped: ['remove_from_shared_drives'] }, errors: [note] });
    expect(o.refused).toBe(false);
    expect(o.clean).toBe(true);
    expect(o.run.errors).toEqual([note]);
  });

  it('a scheduled offboarding (no step lists) is clean', () => {
    const o = readOffboardAnswer({ success: true, data: { id: 'a1', actionType: 'offboard' }, message: 'Offboarding scheduled for 2027-01-04' });
    expect(o.refused).toBe(false);
    expect(o.clean).toBe(true);
  });

  it('an unreadable answer is not treated as a refusal', () => {
    expect(readOffboardAnswer({}).refused).toBe(false);
    expect(readOffboardAnswer(null).refused).toBe(false);
  });
});
