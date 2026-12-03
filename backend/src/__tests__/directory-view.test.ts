import { describe, it, expect } from '@jest/globals';
import { directoryView } from '../lib/directory-view.js';

describe('directoryView', () => {
  it('keeps what a directory needs and drops private and admin fields', () => {
    const v = directoryView({
      id: 'u1', email: 'a@example.com', firstName: 'A', lastName: 'B', jobTitle: 'Lead', department: 'Ops',
      workPhone: '1', reportingManagerId: 'm1', avatarUrl: '/a.png',
      alternateEmail: 'me@personal.example', mobilePhone: '2', lastLogin: '2026-12-01', googleWorkspaceId: 'g',
      slackUserId: 's', employeeId: 'e', role: 'admin', guestInvitedBy: 'x', bio: 'b', startDate: '2026-01-01',
    });
    expect(v).toEqual({
      id: 'u1', email: 'a@example.com', firstName: 'A', lastName: 'B', jobTitle: 'Lead', department: 'Ops',
      workPhone: '1', reportingManagerId: 'm1', avatarUrl: '/a.png',
    });
  });
});
