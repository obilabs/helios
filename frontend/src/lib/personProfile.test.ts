import { describe, it, expect } from 'vitest';
import { changedProfileFields, managerDisplay, managerLabel, managerOptions } from './personProfile';

/** A person as GET /organization/users returns them (the fields the panel edits). */
const PERSON = {
  id: 'u-1',
  email: 'pat@example.test',
  firstName: 'Pat',
  lastName: 'Lee',
  role: 'user',
  jobTitle: 'Analyst',
  organizationalUnit: '/Staff',
  reportingManagerId: 'm-1',
};

const MANAGER = { id: 'm-1', email: 'boss@example.test', firstName: 'Sam', lastName: 'Okoye' };

describe('managerDisplay (overview)', () => {
  it('shows the stored manager by name once their record is read', () => {
    expect(managerDisplay(PERSON.reportingManagerId, MANAGER, 'loaded')).toBe('Sam Okoye (boss@example.test)');
  });

  it('shows "-" only when no manager is stored', () => {
    expect(managerDisplay(undefined, null, 'loaded')).toBe('-');
    expect(managerDisplay(null, null, 'loaded')).toBe('-');
    expect(managerDisplay('', null, 'loaded')).toBe('-');
  });

  it('never shows "-" for a stored manager that is still being read or could not be read', () => {
    expect(managerDisplay('m-1', null, 'loading')).toBe('Loading...');
    expect(managerDisplay('m-1', null, 'failed')).toBe('A manager is set, but their details could not be loaded');
  });

  it('does not show the previous person\'s manager while the new one is read', () => {
    expect(managerDisplay('m-2', MANAGER, 'loading')).toBe('Loading...');
  });
});

describe('managerLabel', () => {
  it('reads either spelling of the name fields', () => {
    expect(managerLabel({ id: 'm-1', email: 'boss@example.test', first_name: 'Sam', last_name: 'Okoye' })).toBe(
      'Sam Okoye (boss@example.test)'
    );
  });

  it('falls back to what the record has', () => {
    expect(managerLabel({ id: 'm-1', email: 'boss@example.test' })).toBe('boss@example.test');
    expect(managerLabel({ id: 'm-1', firstName: 'Sam' })).toBe('Sam');
    expect(managerLabel({ id: 'm-1' })).toBe('m-1');
  });
});

describe('changedProfileFields (save body)', () => {
  it('sends nothing when nothing changed, so a stored manager is not touched', () => {
    expect(changedProfileFields(PERSON, { ...PERSON })).toEqual({});
  });

  it('leaves the manager out when only another field changed', () => {
    expect(changedProfileFields(PERSON, { ...PERSON, jobTitle: 'Senior Analyst' })).toEqual({ jobTitle: 'Senior Analyst' });
  });

  it('sends changed phones as mobile_phone and work_phone, the names PUT /organization/users reads', () => {
    const body = changedProfileFields(
      { ...PERSON, mobile_phone: '555-0100', work_phone: null },
      { ...PERSON, mobile_phone: '555-0199', work_phone: '555-0101' },
    );
    expect(body).toEqual({ mobile_phone: '555-0199', work_phone: '555-0101' });
  });

  it('sends a new manager under the name the API reads and returns', () => {
    const body = changedProfileFields(PERSON, { ...PERSON, reportingManagerId: 'm-2' });
    expect(body).toEqual({ reportingManagerId: 'm-2' });
    expect(body).not.toHaveProperty('managerId');
  });

  it('sends null when the stored manager is removed ("No Manager")', () => {
    expect(changedProfileFields(PERSON, { ...PERSON, reportingManagerId: '' })).toEqual({ reportingManagerId: null });
  });

  it('sends a first manager for a person who had none', () => {
    const none = { ...PERSON, reportingManagerId: undefined };
    expect(changedProfileFields(none, { ...none, reportingManagerId: 'm-1' })).toEqual({ reportingManagerId: 'm-1' });
  });

  it('sends the organisational unit under its own name when it changes', () => {
    expect(changedProfileFields(PERSON, { ...PERSON, organizationalUnit: '/Staff/Sales' })).toEqual({
      organizationalUnit: '/Staff/Sales',
    });
  });

  it('sends an emptied text field as an empty string', () => {
    expect(changedProfileFields(PERSON, { ...PERSON, jobTitle: '' })).toEqual({ jobTitle: '' });
  });
});

describe('managerOptions (edit form)', () => {
  const OTHERS = [
    { id: 'u-1', email: 'pat@example.test', firstName: 'Pat', lastName: 'Lee' },
    { id: 'm-2', email: 'lead@example.test', firstName: 'Ada', lastName: 'Mensah' },
  ];

  it('never offers the person as their own manager', () => {
    expect(managerOptions(OTHERS, null, 'u-1').map((m) => m.id)).toEqual(['m-2']);
  });

  it('includes the stored manager when the offered list leaves them out', () => {
    expect(managerOptions(OTHERS, MANAGER, 'u-1').map((m) => m.id)).toEqual(['m-1', 'm-2']);
  });

  it('does not list the stored manager twice', () => {
    expect(managerOptions([...OTHERS, MANAGER], MANAGER, 'u-1').map((m) => m.id)).toEqual(['m-2', 'm-1']);
  });
});
