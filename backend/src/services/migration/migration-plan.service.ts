import crypto from 'crypto';
import { db } from '../../database/connection.js';
import { logger } from '../../utils/logger.js';
import { googleWorkspaceService } from '../google-workspace.service.js';
import { microsoftGraphService } from '../microsoft-graph.service.js';
import { purposeFromMicrosoft, type AccountPurpose } from '../../lib/account-purpose.js';
import { linkDirectoryAccount } from '../../lib/directory-link.js';
import { createdGoogleAccount, type GoogleAccount } from '../../lib/vendor-account.js';
import { mailDelegate } from '../../lib/mailbox-account.js';
import { retiredPlanName } from '../../lib/platform-names.js';

/**
 * Cross-cloud migration destination mapping (M365 -> Google Workspace).
 *
 * A migration PLAN pairs each M365 source user with a chosen Google destination
 * account. The destination may be a DIFFERENT user than the source (migrate a
 * departing user's mailbox into a manager's account, consolidate two M365 users
 * into one Google account, etc.). The default destination is a SAME-IDENTITY
 * proposal: the same email address, when either a Google account already exists
 * at it OR the source's domain is a verified domain of the bound Google
 * workspace (so the address can be provisioned there). Sources whose domain is
 * NOT in the workspace — external guests, *.onmicrosoft.com tenant admins — are
 * left unmapped for an explicit choice, since they cannot be recreated as-is.
 *
 * Persistence reuses the existing organization_settings key/value store — no new
 * table. The plan's target list maps 1:1 onto the source->destination CSV that
 * Google's native Data Migration ingests, so a reviewed/overridden plan drives
 * the actual transfer. Helios does not move mail or files itself.
 */

export interface MigrateWhat {
  mail: boolean;
  drive: boolean;
  calendar: boolean;
  contacts: boolean;
}

export interface MigrationTarget {
  source_microsoft_365_id: string;
  source_upn: string | null;
  source_email: string;
  source_name: string;
  /** Destination Google email — MAY be a different user than the source. null = unmapped. */
  target_google_email: string | null;
  /** Whether a Google account with target_google_email is known in the directory. */
  target_exists: boolean;
  transfer: MigrateWhat;
  /**
   * Destination strategy. Regular users -> 'mailbox' (a licensed Google account).
   * A SHARED mailbox has a choice: 'group' = a free Google Group, or 'delegated' = a
   * licensed Google mailbox with delegation to the team, which costs a Google seat
   * (Google has no free shared-mailbox equivalent).
   *
   * History into a Group: Google's Data Migration Service does not do it, but the
   * separate Groups Migration API does, into the group's ARCHIVE. Proven live
   * 2026-09-12 (see groups-migration-contract.test.ts): original dates, threading,
   * senders outside the tenant and UTF-8 all survive; members read the archive and
   * nothing reaches their inboxes; 25 MB a message; the archive cannot be aged out by
   * a retention policy. Helios does NOT do this import yet — reading a mailbox needs a
   * broad Gmail scope we do not ask for.
   */
  destination_type: 'mailbox' | 'group' | 'delegated';
  /**
   * What Microsoft says the source mailbox is for, read when the plan is built.
   * A SUGGESTION, not a fact: Exchange also reports 'shared' for a person's
   * mailbox once their licence is removed (seen live on 2026-09-11, where five
   * unlicensed people's mailboxes all reported 'shared'), so the admin confirms it.
   * null when the connection lacks MailboxSettings.Read or the account has no mailbox.
   */
  source_mailbox_purpose?: AccountPurpose | null;
  /** For 'delegated' = who gets mailbox access; for 'group' = members. */
  delegates?: string[];
  status: 'unmapped' | 'ready';
}

export interface MigrationPlan {
  organization_id: string;
  generated_at: string;
  targets: MigrationTarget[];
}

const SETTINGS_KEY = 'migration.plan';

/**
 * The saved plan was written by an earlier build, under field names Helios no
 * longer reads. Its choices (who goes where, who is left out) cannot be taken
 * from it, and a fresh default plan in its place could create accounts the
 * admin had left out. So nothing acts until an admin saves the plan again.
 */
export class OutdatedMigrationPlanError extends Error {
  constructor() {
    super('The saved migration plan is from an earlier version of Helios and can no longer be read. Open Migration, check every destination and save the plan again.');
    this.name = 'OutdatedMigrationPlanError';
  }
}
const DEFAULT_TRANSFER: MigrateWhat = {
  mail: true,
  drive: true,
  calendar: true,
  contacts: true,
};

function targetStatus(email: string | null): MigrationTarget['status'] {
  return email ? 'ready' : 'unmapped';
}

export class MigrationPlanService {
  /**
   * The set of VERIFIED domains of the bound Google workspace (primary +
   * secondary/alias), lowercased. Used to decide which M365 sources can default
   * to a same-identity destination. Best-effort: on any lookup failure returns an
   * empty set, degrading to "only already-existing Google accounts map" (safe).
   */
  private async getVerifiedWorkspaceDomains(organizationId: string): Promise<Set<string>> {
    try {
      const res = await googleWorkspaceService.listGoogleWorkspaceDomains(organizationId);
      if (res?.success && Array.isArray(res.domains)) {
        return new Set<string>(
          res.domains
            .filter((d: any) => d?.verified !== false)
            .map((d: any) => String(d?.domainName || '').toLowerCase())
            .filter(Boolean),
        );
      }
    } catch {
      /* fall through to empty set */
    }
    return new Set<string>();
  }

  /**
   * What each M365 mailbox is for, straight from Graph. Read only when a plan is
   * built — never on the sync tick: Helios does not manage Microsoft mailboxes, it
   * reads them to plan a move. Needs the optional MailboxSettings.Read permission;
   * without it every answer is null and the admin classifies by hand.
   */
  private async readMailboxPurposes(organizationId: string, msIds: string[]): Promise<Map<string, AccountPurpose>> {
    const byId = new Map<string, AccountPurpose>();
    try {
      const ready = await microsoftGraphService.initialize(organizationId);
      if (!ready) return byId;
    } catch {
      return byId;
    }
    for (const id of msIds) {
      try {
        const r = await microsoftGraphService.getMailboxPurpose(id);
        if (r.notPermitted) {
          logger.info('Mailbox purposes not read: the Microsoft connection lacks MailboxSettings.Read', { organizationId });
          return byId;
        }
        const purpose = purposeFromMicrosoft(r.purpose);
        if (purpose) byId.set(id, purpose);
      } catch (e: any) {
        logger.debug('Mailbox purpose unavailable for one account', { error: e?.message });
      }
    }
    return byId;
  }

  /**
   * Build a default plan from the reconciled directory (person_directory):
   * every M365 user is a source; the default destination is a SAME-IDENTITY
   * proposal (same email) when a Google account already exists at it OR the
   * source's domain is a verified workspace domain (provisionable). Sources whose
   * domain is not in the workspace (external / *.onmicrosoft.com) are unmapped.
   */
  async generateDefaultPlan(organizationId: string): Promise<MigrationPlan> {
    const gw = await db.query(
      `SELECT LOWER(email) AS email FROM person_directory
        WHERE organization_id = $1 AND google_workspace_id IS NOT NULL`,
      [organizationId],
    );
    const googleEmails = new Set<string>(gw.rows.map((r: any) => r.email));
    const workspaceDomains = await this.getVerifiedWorkspaceDomains(organizationId);

    const ms = await db.query(
      `SELECT microsoft_365_id,
              microsoft_365_upn,
              account_purpose,
              LOWER(email) AS email,
              COALESCE(NULLIF(TRIM(CONCAT(first_name, ' ', last_name)), ''), email) AS name
         FROM person_directory
        WHERE organization_id = $1 AND microsoft_365_id IS NOT NULL AND deleted_at IS NULL
        ORDER BY email`,
      [organizationId],
    );

    const mailboxPurposes = await this.readMailboxPurposes(
      organizationId,
      ms.rows.map((r: any) => r.microsoft_365_id).filter(Boolean),
    );

    const targets: MigrationTarget[] = ms.rows.map((r: any) => {
      const sameEmailExists = googleEmails.has(r.email);
      const srcDomain = r.email.includes('@') ? r.email.split('@').pop()! : '';
      // Same-identity: use the same address if a Google account already exists at
      // it, or if its domain is a verified workspace domain (then it can be
      // provisioned there). Otherwise leave unmapped for an explicit choice.
      const sameIdentityEligible = sameEmailExists || workspaceDomains.has(srcDomain);
      const targetGoogleEmail = sameIdentityEligible ? r.email : null;
      // Shared mailbox: what Microsoft reports, else what an admin recorded in
      // Helios. (It used to read the person's type as contact, which stopped meaning
      // anything in #130 — an unlicensed Microsoft member is staff now.) Default a
      // shared mailbox to a delegated licensed Google mailbox, which keeps the
      // history; the admin can switch it to a Group to save the seat.
      const mailboxPurpose = mailboxPurposes.get(r.microsoft_365_id) ?? null;
      const isShared = mailboxPurpose === 'shared_mailbox' || (!mailboxPurpose && r.account_purpose === 'shared_mailbox');
      return {
        source_microsoft_365_id: r.microsoft_365_id,
        source_upn: r.microsoft_365_upn ?? null,
        source_email: r.email,
        source_name: r.name,
        target_google_email: targetGoogleEmail,
        target_exists: sameEmailExists,
        transfer: { ...DEFAULT_TRANSFER },
        source_mailbox_purpose: mailboxPurpose ?? (r.account_purpose && r.account_purpose !== 'person' ? r.account_purpose : null),
        destination_type: isShared ? 'delegated' : 'mailbox',
        status: targetStatus(targetGoogleEmail),
      };
    });

    return {
      organization_id: organizationId,
      generated_at: new Date().toISOString(),
      targets,
    };
  }

  /**
   * Override a target's destination — supports migrating source X into a
   * DIFFERENT Google account Y. Re-checks whether Y exists in the directory so
   * the plan can warn that Y must be created + licensed before it can receive.
   */
  async setDestination(
    plan: MigrationPlan,
    sourceMicrosoft365Id: string,
    targetGoogleEmail: string | null,
    transfer?: Partial<MigrateWhat>,
  ): Promise<MigrationPlan> {
    const email = targetGoogleEmail ? targetGoogleEmail.toLowerCase() : null;

    let exists = false;
    if (email) {
      const r = await db.query(
        `SELECT 1 FROM person_directory
          WHERE organization_id = $1 AND LOWER(email) = $2 AND google_workspace_id IS NOT NULL
          LIMIT 1`,
        [plan.organization_id, email],
      );
      exists = r.rows.length > 0;
    }

    const targets = plan.targets.map((t) =>
      t.source_microsoft_365_id === sourceMicrosoft365Id
        ? {
            ...t,
            target_google_email: email,
            target_exists: exists,
            transfer: transfer ? { ...t.transfer, ...transfer } : t.transfer,
            status: targetStatus(email),
          }
        : t,
    );

    return { ...plan, targets };
  }

  /**
   * Re-derive target_exists + status for every target against the CURRENT set of
   * Google accounts. Used when persisting a client-edited plan so existence is
   * server-authoritative (client flags are not trusted).
   */
  async reconcileExistence(plan: MigrationPlan): Promise<MigrationPlan> {
    const gw = await db.query(
      `SELECT LOWER(email) AS email FROM person_directory
        WHERE organization_id = $1 AND google_workspace_id IS NOT NULL`,
      [plan.organization_id],
    );
    const googleEmails = new Set<string>(gw.rows.map((r: any) => r.email));

    const targets = plan.targets.map((t) => {
      const email = t.target_google_email ? t.target_google_email.toLowerCase() : null;
      return {
        ...t,
        target_google_email: email,
        target_exists: email ? googleEmails.has(email) : false,
        status: targetStatus(email),
      };
    });
    return { ...plan, targets };
  }

  /**
   * Validate before an executable run. A destination that does not yet exist in
   * the directory is flagged: you must create + license the Google account
   * (it needs a mailbox/Drive) before it can receive a transfer.
   */
  validatePlan(plan: MigrationPlan): {
    ok: boolean;
    unmapped: string[];
    missing_destination: string[];
    ready_count: number;
  } {
    const unmapped = plan.targets
      .filter((t) => !t.target_google_email)
      .map((t) => t.source_email);
    const missingDestination = plan.targets
      .filter((t) => t.target_google_email && !t.target_exists)
      .map((t) => `${t.source_email} -> ${t.target_google_email}`);
    const readyCount = plan.targets.filter(
      (t) => t.target_google_email && t.target_exists,
    ).length;
    return {
      ok: unmapped.length === 0 && missingDestination.length === 0,
      unmapped,
      missing_destination: missingDestination,
      ready_count: readyCount,
    };
  }

  /** Persist the plan into the organization_settings key/value store (no new table). */
  async savePlan(plan: MigrationPlan): Promise<void> {
    const value = JSON.stringify(plan);
    const existing = await db.query(
      'SELECT id FROM organization_settings WHERE organization_id = $1 AND key = $2',
      [plan.organization_id, SETTINGS_KEY],
    );
    if (existing.rows.length > 0) {
      await db.query(
        'UPDATE organization_settings SET value = $1, updated_at = NOW() WHERE id = $2',
        [value, existing.rows[0].id],
      );
    } else {
      await db.query(
        `INSERT INTO organization_settings (organization_id, key, value, is_sensitive, created_at, updated_at)
         VALUES ($1, $2, $3, false, NOW(), NOW())`,
        [plan.organization_id, SETTINGS_KEY, value],
      );
    }
  }

  /** The saved plan, or null when there is none. Throws OutdatedMigrationPlanError for one an earlier build saved. */
  async loadPlan(organizationId: string): Promise<MigrationPlan | null> {
    const r = await db.query(
      'SELECT value FROM organization_settings WHERE organization_id = $1 AND key = $2',
      [organizationId, SETTINGS_KEY],
    );
    const raw = r.rows?.[0]?.value;
    if (!raw) return null;
    try {
      const plan = JSON.parse(raw) as MigrationPlan;
      if (retiredPlanName(plan) !== null) throw new OutdatedMigrationPlanError();
      // Forward-compat: backfill fields added after a plan was persisted so older
      // stored plans keep working (e.g. destination_type, added for shared-mailbox
      // group-vs-delegated choice).
      plan.targets = (plan.targets || []).map((t) => ({
        destination_type: 'mailbox' as const,
        ...t,
      }));
      return plan;
    } catch (error) {
      if (error instanceof OutdatedMigrationPlanError) throw error;
      return null;
    }
  }

  /**
   * Emit the source->destination mapping as CSV for GOOGLE'S NATIVE Data
   * Migration / Data Import (Exchange Online -> Gmail, OneDrive -> Drive), which
   * ingests a source-email -> destination-Google-email mapping and REQUIRES both
   * accounts to already exist. Only READY targets (destination chosen AND known
   * to exist) are included, so the import never targets a missing mailbox. This
   * is the output: Google's native tool does the transfer (buy, not build;
   * decided 2026-08-31). Adjust the header row to match the exact columns your
   * Google import tool expects.
   */
  toGoogleMigrationCsv(plan: MigrationPlan): string {
    const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const rows: string[] = ['Source Email,Destination Email'];
    for (const t of plan.targets) {
      // 'group' destinations are excluded — a Google Group cannot receive
      // imported mail history (that source's old mail is intentionally not migrated).
      if (t.target_google_email && t.target_exists && t.destination_type !== 'group') {
        rows.push(`${esc(t.source_email)},${esc(t.target_google_email)}`);
      }
    }
    return rows.join('\n') + '\n';
  }

  /**
   * SOURCE-ONLY CSV for Google import steps that take a SCOPE list rather than a
   * source→destination map — e.g. the OneDrive import's "Step 2: Set data import
   * scope" (a single "Source OneDrive User" column; the target mapping is supplied
   * separately in Step 3, for which `toGoogleMigrationCsv` is the drop-in — Google's
   * own sample columns are literally "Source Email,Destination Email"). Same READY
   * targets as the mapping CSV. The header is configurable because Google labels the
   * column differently per import type.
   */
  toGoogleScopeCsv(plan: MigrationPlan, header = 'Source OneDrive User'): string {
    const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const rows: string[] = [header];
    for (const t of plan.targets) {
      if (t.target_google_email && t.target_exists && t.destination_type !== 'group') {
        rows.push(esc(t.source_email));
      }
    }
    return rows.join('\n') + '\n';
  }

  /**
   * Write-through: reflect a freshly provisioned Google account in the Helios
   * directory IMMEDIATELY, so a provisioned user appears without waiting for the
   * next sync (lib/directory-link.ts, the same rule the sync uses). A person
   * already at this email with no Google account (the common same-identity
   * case: the M365 source person) is linked in place (becomes dual-sourced);
   * otherwise a new person is made. No Helios account is made. Best-effort: a
   * failure never fails provisioning, since the next sync reconciles it anyway.
   */
  private async writeThroughProvisionedUser(
    organizationId: string,
    email: string,
    googleUserId: string,
    sourceName: string,
    destinationType: MigrationTarget['destination_type'],
  ): Promise<void> {
    const lower = email.toLowerCase();
    try {
      const parts = (sourceName || '').trim().split(/\s+/).filter(Boolean);
      const firstName = parts[0] || lower.split('@')[0];
      const lastName = parts.slice(1).join(' ') || '';
      await linkDirectoryAccount({
        organizationId,
        source: 'google_workspace',
        externalId: googleUserId,
        email: lower,
        // A shared-mailbox destination is a contact and its account is marked a
        // shared mailbox, so a later sync does not file it as staff.
        accountPurpose: destinationType === 'mailbox' ? undefined : 'shared_mailbox',
        createFields: {
          first_name: firstName,
          last_name: lastName,
          person_type: destinationType === 'mailbox' ? 'staff' : 'contact',
        },
        platformState: 'active',
      });
    } catch (e: any) {
      logger.warn('Provisioning write-through to the directory failed (sync will reconcile)', {
        organizationId,
        email: lower,
        error: e?.message,
      });
    }
  }

  /**
   * Gives the plan's delegates access to a mailbox that was just made. Each is
   * someone in Helios with a linked account, as everywhere a delegate is added.
   * Answers who was not given access, and why.
   */
  private async giveMailbox(organizationId: string, mailbox: GoogleAccount | null, delegates: string[]): Promise<string[]> {
    const notGiven: string[] = [];
    for (const named of delegates) {
      let why: string | null = null;
      if (!mailbox) {
        why = 'Google did not give the id of the new account.';
      } else {
        try {
          const delegate = await mailDelegate(organizationId, named, mailbox.id);
          if (delegate.ok === false) {
            why = delegate.message;
          } else {
            const added = await googleWorkspaceService.addGmailDelegate(organizationId, mailbox.primaryEmail, delegate.address);
            if (!added.success) why = added.error || 'Google did not add the delegate.';
          }
        } catch {
          why = 'The delegate could not be added.';
        }
      }
      if (why) notGiven.push(`${named}: ${why}`);
    }
    if (notGiven.length > 0) logger.warn('Delegates of a new mailbox not added', { organizationId, count: notGiven.length });
    return notGiven;
  }

  /**
   * Provision the Google DESTINATIONS the plan needs. Google's native importer
   * NEVER creates accounts, so for each target whose chosen Google address does
   * not exist yet, create the account (name carried from the M365 source; the
   * new account auto-consumes a license so it can receive mail/Drive — note that
   * shared mailboxes therefore cost a Google seat, there is no free equivalent).
   * DRY-RUN by default: execute=false only lists what WOULD be created.
   * Requires the destination domain to already be added to the Google workspace.
   */
  async provisionMigrationDestinations(
    organizationId: string,
    execute = false,
  ): Promise<{
    execute: boolean;
    created: number;
    would_create: number;
    results: Array<{ source: string; target?: string; action: string; error?: string }>;
  }> {
    const base =
      (await this.loadPlan(organizationId)) ??
      (await this.generateDefaultPlan(organizationId));
    const plan = await this.reconcileExistence(base);
    const results: Array<{ source: string; target?: string; action: string; error?: string }> = [];

    for (const t of plan.targets) {
      if (!t.target_google_email) {
        results.push({ source: t.source_email, action: 'skipped-unmapped' });
        continue;
      }
      if (t.target_exists) {
        results.push({ source: t.source_email, target: t.target_google_email, action: 'exists' });
        continue;
      }
      if (!execute) {
        results.push({
          source: t.source_email,
          target: t.target_google_email,
          action: `would-create-${t.destination_type}`,
        });
        continue;
      }

      if (t.destination_type === 'group') {
        // A Google Group — free, receives NEW mail only (no history import).
        const gres = await googleWorkspaceService.createGroup(
          organizationId,
          t.target_google_email,
          t.source_name || t.target_google_email,
          `Migrated shared mailbox (${t.source_email})`,
        );
        const ok = gres && gres.success !== false;
        if (ok) {
          for (const m of t.delegates || []) {
            try {
              await googleWorkspaceService.addGroupMember(organizationId, t.target_google_email, m);
            } catch { /* best-effort membership */ }
          }
        }
        results.push({
          source: t.source_email,
          target: t.target_google_email,
          action: ok ? 'created-group' : 'error',
          ...(ok ? {} : { error: gres?.error || 'group create failed' }),
        });
        continue;
      }

      // 'mailbox' or 'delegated' — a licensed Google account.
      const parts = (t.source_name || '').trim().split(/\s+/).filter(Boolean);
      const firstName = parts[0] || t.source_email.split('@')[0];
      const lastName = parts.slice(1).join(' ') || firstName;
      const res = await googleWorkspaceService.createUser(organizationId, {
        email: t.target_google_email,
        firstName,
        lastName,
        // Strong random temp password (meets Google complexity); force reset.
        password: crypto.randomBytes(18).toString('base64') + 'Aa1!',
        changePasswordAtNextLogin: true,
      });
      let notGiven: string[] = [];
      if (res.success) {
        // Write-through: surface the new account in the Helios directory now,
        // rather than only after the next sync.
        if (res.userId) {
          await this.writeThroughProvisionedUser(
            organizationId,
            t.target_google_email,
            res.userId,
            t.source_name,
            t.destination_type,
          );
        }
        if (t.destination_type === 'delegated') {
          notGiven = await this.giveMailbox(organizationId, createdGoogleAccount(res.userId, t.target_google_email), t.delegates || []);
        }
      }
      results.push({
        source: t.source_email,
        target: t.target_google_email,
        action: res.success
          ? t.destination_type === 'delegated'
            ? 'created-delegated'
            : 'created'
          : 'error',
        ...(res.error ? { error: res.error } : {}),
        ...(notGiven.length > 0 ? { error: `The mailbox was created, but not everyone was given access. ${notGiven.join(' ')}` } : {}),
      });
    }

    return {
      execute,
      created: results.filter((r) => r.action.startsWith('created')).length,
      would_create: results.filter((r) => r.action.startsWith('would-create')).length,
      results,
    };
  }
}

export const migrationPlanService = new MigrationPlanService();
