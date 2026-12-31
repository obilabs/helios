/**
 * Self-lockout protection for destructive Google Workspace actions.
 *
 * Helios authenticates to Google by impersonating ONE configured super admin
 * (the `subject` of every delegated JWT — `gw_credentials.admin_email`). If a
 * destructive action (suspend / delete / offboard) is aimed at that same
 * account, Helios would sever its own authentication — and likely lock the
 * operator out of Workspace too. Google won't stop you; Helios must.
 *
 * This is the one flow where the ObiLabs failure mode (silence indistinguishable
 * from success) is unrecoverable: a wrong destructive write to the admin can't
 * be undone. So every destructive user path routes through `assertNotProtectedAdmin`
 * before it acts, and the guard FAILS SAFE — if it can't prove the target is not
 * the protected admin, it refuses.
 *
 * Accounts are compared, not addresses: both sides are read as Google's unique
 * id, so any address of the admin account, its id, and a stored admin email
 * that is itself an alias are all recognised.
 */
import { asGoogleAccountId, type GoogleAccountReader } from '../lib/vendor-account.js'

export class ProtectedAdminError extends Error {
  /** Stable code so routes can map this to a 409/friendly message rather than a 500. */
  readonly code = 'PROTECTED_ADMIN'
  /** `unverified`: Helios could not tell whether this is the account it connects with. */
  constructor(message: string, readonly unverified = false) {
    super(message)
    this.name = 'ProtectedAdminError'
  }
}

const isTheAdmin = (adminEmail: string, action: string) => new ProtectedAdminError(
  `Refusing to ${action} ${adminEmail}: it is the Google Workspace admin Helios uses to stay ` +
    `connected. Doing this through Helios would lock Helios out of your Workspace (and likely lock ` +
    `you out too). If you truly intend to ${action} this account, do it directly in the Google Admin console.`,
)

/**
 * assertNotProtectedAdmin for an account already read from Google: `addresses`
 * is every address it answers to, so the admin's own is among them exactly
 * when it is the admin's account.
 */
export function assertAccountIsNotTheAdmin(
  account: { id: string; addresses: string[] }, adminEmail: string | null | undefined, action = 'modify',
): void {
  const configured = (adminEmail || '').trim().toLowerCase()
  if (configured && [account.id, ...account.addresses].some((name) => name.toLowerCase() === configured)) {
    throw isTheAdmin(configured, action)
  }
}

/** Minimal shape of the Directory client this guard needs (a `users.get`). */
export type DirectoryUserLookup = GoogleAccountReader

/**
 * Throw if `target` is the configured impersonation admin's account, or if
 * that cannot be told.
 *
 * @param directory   an authorised Directory v1 client
 * @param target      the user being acted on — a Google user id or any address of the account
 * @param adminEmail  the configured impersonation admin (`gw_credentials.admin_email`)
 * @param action      verb for the message, e.g. "suspend" | "delete" | "offboard"
 */
export async function assertNotProtectedAdmin(
  directory: DirectoryUserLookup | null | undefined,
  target: string,
  adminEmail: string | null | undefined,
  action = 'modify',
): Promise<void> {
  const configured = (adminEmail || '').trim()
  // Nothing configured to protect (e.g. credentials not set up yet). Don't block.
  if (!configured) return

  const named = (target || '').trim()
  const unverified = (why: string) => new ProtectedAdminError(
    `Refusing to ${action} "${named}": Helios could not verify whether it is the ` +
      `Google Workspace admin it connects with (${why}). ` +
      `Retry, or make this change directly in the Google Admin console.`,
    true,
  )

  // The same address needs no lookup.
  if (named.toLowerCase() === configured.toLowerCase()) throw isTheAdmin(configured.toLowerCase(), action)
  if (!directory) throw unverified('no directory client')

  /** The unique id of the account at this key. Anything but an id is a refusal. */
  const idOf = async (key: string): Promise<string> => {
    let id: string | null | undefined
    try {
      id = (await directory.users.get({ userKey: key, projection: 'basic' })).data?.id
    } catch (err: any) {
      throw unverified(`lookup failed: ${err?.message || 'unknown error'}`)
    }
    if (!id) throw unverified('lookup failed: Google gave no account id')
    return id
  }

  const targetId = asGoogleAccountId(named) ?? (await idOf(named))
  const adminId = await idOf(configured)
  if (targetId === adminId) throw isTheAdmin(configured.toLowerCase(), action)
}
