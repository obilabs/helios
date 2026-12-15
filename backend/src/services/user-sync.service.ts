import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { microsoftUserType } from '../lib/microsoft-classification.js';
import { linkDirectoryAccount } from '../lib/directory-link.js';
import type { PersonFields } from '../lib/person-store.js';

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
   * account keeps Google's filing and Google's state.
   */
  async reconcileMicrosoftUsersToOrgUsers(
    organizationId: string,
  ): Promise<{ linked: number; created: number }> {
    const msUsers = await db.query(
      `SELECT ms_id, upn, email, given_name, surname, job_title, department,
              mobile_phone, is_account_enabled, is_admin, assigned_licenses,
              raw_data->>'userType' AS ms_user_type,
              raw_data->>'creationType' AS creation_type,
              raw_data->>'externalUserState' AS external_user_state
         FROM ms_synced_users WHERE organization_id = $1`,
      [organizationId],
    );

    let linked = 0;
    let created = 0;

    await db.inTransaction(async () => {
      for (const u of msUsers.rows) {
        // Identity key: prefer the mailbox email, fall back to the UPN.
        const email = String(u.email || u.upn || '').toLowerCase();
        if (!email || !u.ms_id) continue;

        const userType = microsoftUserType({
          userType: u.ms_user_type,
          creationType: u.creation_type,
          externalUserState: u.external_user_state,
          userPrincipalName: u.upn,
        });
        // An account that exists only in Microsoft is filed the way Microsoft
        // files it: a guest is someone outside the organization.
        const filing: PersonFields = userType === 'guest'
          ? { person_type: 'contact', is_guest: true }
          : { person_type: 'staff', is_guest: false };

        const result = await linkDirectoryAccount({
          organizationId,
          source: 'microsoft_365',
          externalId: u.ms_id,
          // The platform account carries the sign-in name (UPN); the person keeps the mailbox address.
          email,
          platformEmail: u.upn || null,
          createFields: {
            first_name: u.given_name || null,
            last_name: u.surname || null,
            job_title: u.job_title || null,
            department: u.department || null,
            mobile_phone: u.mobile_phone || null,
          },
          // Google owns the address of a person it also holds.
          renames: (person) => !person.has_google,
          updateFields: (person) => (person.has_google ? null : filing),
          // A disabled Microsoft account suspends only a person Microsoft alone holds.
          platformState: (person) => (person?.has_google ? undefined : (u.is_account_enabled === false ? 'suspended' : 'active')),
        });
        if (result.created) created++;
        else if (result.personId) linked++;
      }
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
    });
    return { linked, created };
  }
}

export const userSyncService = new UserSyncService();
