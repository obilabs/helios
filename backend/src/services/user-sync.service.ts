import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { isMicrosoftGuest, microsoftProxyAddresses } from '../lib/microsoft-graph-user.js';
import { correctStaleCopies } from '../lib/account-address.js';
import { linkDirectoryAccount } from '../lib/directory-link.js';

/**
 * Files Microsoft 365 accounts into the directory. (The Google Workspace
 * directory sync is the sync scheduler's; the older copy that lived here had no
 * callers and was removed.)
 */
export class UserSyncService {
  /**
   * Reconcile already-synced Microsoft 365 users (ms_synced_users) into the
   * directory: a person and their Microsoft 365 platform account each
   * (lib/directory-link.ts). Matched on the Microsoft id first, then by email
   * to a person with no Microsoft account yet (for example a Google person with
   * the same address: one person, both platforms). An unmatched Microsoft user
   * becomes a new person (a migration candidate). No Helios account is made.
   * Linking never changes what Google owns: a person who also has a Google
   * account keeps Google's address and Google's state.
   *
   * Whether Microsoft reports the account as a guest is written on the
   * Microsoft account of every person, those with a Google account too; the
   * person is then filed from all their accounts (a person whose only accounts
   * are guest accounts is a contact; see filePersonByPlatformAccounts).
   */
  async reconcileMicrosoftUsersToOrgUsers(
    organizationId: string,
  ): Promise<{ linked: number; created: number; not_linked: string[] }> {
    const msUsers = await db.query(
      `SELECT ms_id, upn, email, given_name, surname, job_title_name, department,
              mobile_phone, is_account_enabled, is_admin, assigned_licenses, raw_data
         FROM ms_synced_users WHERE organization_id = $1`,
      [organizationId],
    );

    let linked = 0;
    let created = 0;
    // Accounts whose addresses belong to more than one person, or whose person has another one.
    const notLinked: string[] = [];

    await db.inTransaction(async () => {
      for (const u of msUsers.rows) {
        // Identity key: prefer the mailbox email, fall back to the UPN.
        const email = String(u.email || u.upn || '').toLowerCase();
        if (!email || !u.ms_id) continue;

        // raw_data is the account as Graph sent it (empty for one Helios made since the last sync).
        const isGuestAccount = isMicrosoftGuest({ ...u.raw_data, userPrincipalName: u.upn });

        const result = await linkDirectoryAccount({
          organizationId,
          source: 'microsoft_365',
          externalId: u.ms_id,
          // The platform account carries the sign-in name (UPN); the person keeps the mailbox address.
          email,
          otherAddresses: [u.upn, ...microsoftProxyAddresses(u.raw_data)],
          platformEmail: u.upn || null,
          createFields: {
            first_name: u.given_name || null,
            last_name: u.surname || null,
            job_title_name: u.job_title_name || null,
            department: u.department || null,
            mobile_phone: u.mobile_phone || null,
          },
          // Google owns the address of a person it also holds.
          renames: (person) => !person.has_google,
          isGuestAccount,
          // A disabled Microsoft account suspends only a person Microsoft alone holds.
          platformState: (person) => (person?.has_google ? undefined : (u.is_account_enabled === false ? 'suspended' : 'active')),
        });
        if (result.skipped === 'several_people' || result.skipped === 'person_has_another') notLinked.push(email);
        if (result.created) created++;
        else if (result.personId) linked++;
      }
      await correctStaleCopies(organizationId, 'microsoft_365');
    }).catch((error: any) => {
      logger.error('Failed to reconcile Microsoft 365 users into the directory', {
        organizationId,
        error: error.message,
      });
      throw error;
    });

    logger.info('Reconciled Microsoft 365 users into the directory', {
      organizationId,
      linked,
      created,
      notLinked: notLinked.length,
    });
    return { linked, created, not_linked: notLinked };
  }
}

export const userSyncService = new UserSyncService();
