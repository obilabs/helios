import { describe, it, expect } from 'vitest';
import { restoreNotice } from './restoreNotice';

const EMAIL = 'pat@example.test';

describe('restoreNotice', () => {
  it('passes on what the API says when only the Helios record was restored', () => {
    const message = `${EMAIL} is restored in Helios. Their Google account was not deleted, so nothing was changed in Google.`;
    expect(
      restoreNotice(EMAIL, { message, data: { heliosOnly: true }, recreated: null })
    ).toBe(message);
  });

  it('says nothing extra for an ordinary restore', () => {
    expect(restoreNotice(EMAIL, { message: 'User restored successfully', data: { heliosOnly: false }, recreated: null })).toBeNull();
    expect(restoreNotice(EMAIL, { message: 'User restored successfully' })).toBeNull();
    expect(restoreNotice(EMAIL, {})).toBeNull();
    expect(restoreNotice(EMAIL, null)).toBeNull();
  });

  it('describes an account re-created from a snapshot', () => {
    expect(
      restoreNotice(EMAIL, {
        message: 'User restored successfully',
        data: { heliosOnly: false },
        recreated: { takenAt: '2026-11-20T08:00:00.000Z', restored: { groups: 2, licenses: 1 }, failures: ['aliases'] },
      })
    ).toBe(
      `${EMAIL} was re-created in Google from the snapshot taken 2026-11-20. 2 group(s) and 1 licence(s) restored. not restored: aliases. The user signs in with a one-time password set by an admin.`
    );
  });

  it('leaves out the parts a re-create did not report', () => {
    expect(restoreNotice(EMAIL, { recreated: { takenAt: '2026-11-20T08:00:00.000Z', failures: [] } })).toBe(
      `${EMAIL} was re-created in Google from the snapshot taken 2026-11-20. The user signs in with a one-time password set by an admin.`
    );
  });
});
