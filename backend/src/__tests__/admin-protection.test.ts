/**
 * Regression tests for the Google Workspace self-lockout guard.
 *
 * The invariant: Helios must never suspend/delete/offboard the Google Workspace
 * admin it impersonates (gw_credentials.admin_email) — doing so severs its own
 * auth and can lock the operator out. This is the one destructive flow the
 * readiness review said must carry a permanent regression, because a silent
 * break here = a real admin account destroyed.
 */

import { jest, describe, it, expect } from '@jest/globals'
import {
  assertNotProtectedAdmin,
  ProtectedAdminError,
  type DirectoryUserLookup,
} from '../services/admin-protection.js'

const ADMIN = 'it-admin@acme.com'
const ADMIN_ID = '12345'

/** The admin account and Bob's, by id and by every address. */
const ACCOUNTS: Record<string, { id?: string; primaryEmail?: string }> = {
  [ADMIN_ID]: { id: ADMIN_ID, primaryEmail: ADMIN },
  [ADMIN]: { id: ADMIN_ID, primaryEmail: ADMIN },
  'it-desk@acme.com': { id: ADMIN_ID, primaryEmail: ADMIN },
  '999': { id: '999', primaryEmail: 'bob@acme.com' },
  'bob@acme.com': { id: '999', primaryEmail: 'bob@acme.com' },
}

/** A fake Directory client whose users.get resolves a key to an account, or throws. */
function fakeAdmin(
  accounts: Record<string, { id?: string; primaryEmail?: string }> = ACCOUNTS,
  opts: { throwOnGet?: boolean } = {},
): DirectoryUserLookup {
  return {
    users: {
      get: jest.fn(async (params: { userKey: string }) => {
        if (opts.throwOnGet) throw new Error('backend error (lookup failed)')
        const u = accounts[params.userKey.toLowerCase()]
        if (!u) throw new Error('Resource Not Found: userKey')
        return { data: u }
      }) as any,
    },
  }
}

describe('assertNotProtectedAdmin — Google Workspace self-lockout guard', () => {
  it('refuses a destructive action targeting the admin by email (case-insensitive, no lookup)', async () => {
    const admin = fakeAdmin()
    await expect(
      assertNotProtectedAdmin(admin, 'IT-Admin@ACME.com', ADMIN, 'suspend'),
    ).rejects.toBeInstanceOf(ProtectedAdminError)
    expect(admin.users.get).not.toHaveBeenCalled() // already an email → no API call
  })

  it.each([
    ['its Google id', ADMIN_ID, ADMIN],
    ['an alias of it', 'it-desk@acme.com', ADMIN],
    ['an alias in capitals', 'IT-Desk@ACME.com', ADMIN],
    ['its primary address, when the stored admin email is an alias', ADMIN, 'it-desk@acme.com'],
    ['its Google id, when the stored admin email is an alias', ADMIN_ID, 'IT-Desk@acme.com'],
  ])('refuses the admin account named by %s', async (_how, target, adminEmail) => {
    await expect(assertNotProtectedAdmin(fakeAdmin(), target, adminEmail, 'delete'))
      .rejects.toThrow(/Google Workspace admin Helios uses/)
  })

  it.each([
    ['the admin', 'bob@acme.com', ['bob@acme.com', '999']],
    ['the target', 'bob@acme.com', [ADMIN]],
  ])('refuses when %s cannot be looked up', async (_which, target, known) => {
    const some = Object.fromEntries(known.map((k) => [k, ACCOUNTS[k]!]))
    await expect(assertNotProtectedAdmin(fakeAdmin(some), target, ADMIN, 'offboard')).rejects.toThrow(/could not verify/)
  })

  it('refuses when Google answers without an account id', async () => {
    const admin = fakeAdmin({ ...ACCOUNTS, [ADMIN]: { primaryEmail: ADMIN } })
    await expect(assertNotProtectedAdmin(admin, '999', ADMIN, 'offboard')).rejects.toThrow(/could not verify/)
  })

  it('allows a destructive action on a normal user (by email)', async () => {
    await expect(
      assertNotProtectedAdmin(fakeAdmin(), 'bob@acme.com', ADMIN, 'suspend'),
    ).resolves.toBeUndefined()
  })

  it('allows a destructive action on a normal user (by id)', async () => {
    const admin = fakeAdmin()
    await expect(
      assertNotProtectedAdmin(admin, '999', ADMIN, 'offboard'),
    ).resolves.toBeUndefined()
  })

  it('FAILS SAFE: refuses when the id lookup throws (cannot prove target is not the admin)', async () => {
    const admin = fakeAdmin({}, { throwOnGet: true })
    await expect(
      assertNotProtectedAdmin(admin, '777', ADMIN, 'offboard'),
    ).rejects.toBeInstanceOf(ProtectedAdminError)
  })

  it('is a no-op when no admin email is configured (nothing to protect)', async () => {
    const admin = fakeAdmin()
    await expect(assertNotProtectedAdmin(admin, 'anyone@acme.com', '', 'delete')).resolves.toBeUndefined()
    await expect(
      assertNotProtectedAdmin(admin, 'anyone@acme.com', undefined, 'delete'),
    ).resolves.toBeUndefined()
    expect(admin.users.get).not.toHaveBeenCalled()
  })

  it('with no directory client, still refuses the admin passed by email', async () => {
    await expect(
      assertNotProtectedAdmin(null, ADMIN, ADMIN, 'offboard'),
    ).rejects.toBeInstanceOf(ProtectedAdminError)
  })

  it('with no directory client, refuses anyone: the accounts cannot be compared', async () => {
    await expect(
      assertNotProtectedAdmin(null, 'bob@acme.com', ADMIN, 'offboard'),
    ).rejects.toThrow(/could not verify/)
  })

  it('with no directory client and a bare id, fails safe (cannot resolve)', async () => {
    await expect(
      assertNotProtectedAdmin(null, '12345', ADMIN, 'offboard'),
    ).rejects.toBeInstanceOf(ProtectedAdminError)
  })

  it('produces a ProtectedAdminError that names the action and account', async () => {
    let err: any
    try {
      await assertNotProtectedAdmin(fakeAdmin(), ADMIN, ADMIN, 'suspend')
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ProtectedAdminError)
    expect((err as ProtectedAdminError).code).toBe('PROTECTED_ADMIN')
    expect(err.message).toMatch(/suspend/i)
    expect(err.message).toContain(ADMIN)
  })
})
