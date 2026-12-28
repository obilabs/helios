import {
  MigrationPlanService,
  MigrationPlan,
  MigrationTarget,
} from '../services/migration/migration-plan.service.js';

const svc = new MigrationPlanService();

function target(over: Partial<MigrationTarget> = {}): MigrationTarget {
  return {
    source_microsoft_365_id: 'ms1',
    source_upn: 'u@old.onmicrosoft.com',
    source_email: 'u@old.com',
    source_name: 'U',
    target_google_email: null,
    target_exists: false,
    transfer: { mail: true, drive: true, calendar: true, contacts: true },
    destination_type: 'mailbox',
    status: 'unmapped',
    ...over,
  };
}

function plan(targets: MigrationTarget[]): MigrationPlan {
  return { organization_id: 'org1', generated_at: '2026-01-01T00:00:00.000Z', targets };
}

describe('MigrationPlanService.validatePlan', () => {
  it('flags unmapped targets and counts ready ones', () => {
    const v = svc.validatePlan(
      plan([
        target(),
        target({
          source_email: 'v@old.com',
          target_google_email: 'v@new.com',
          target_exists: true,
          status: 'ready',
        }),
      ]),
    );
    expect(v.unmapped).toEqual(['u@old.com']);
    expect(v.ready_count).toBe(1);
    expect(v.ok).toBe(false);
  });

  it('flags a chosen destination that does not exist yet (must be created + licensed)', () => {
    const v = svc.validatePlan(
      plan([target({ target_google_email: 'y@new.com', target_exists: false, status: 'ready' })]),
    );
    expect(v.missing_destination).toEqual(['u@old.com -> y@new.com']);
    expect(v.ok).toBe(false);
  });

  it('is ok when every target has an existing destination', () => {
    const v = svc.validatePlan(
      plan([target({ target_google_email: 'u@new.com', target_exists: true, status: 'ready' })]),
    );
    expect(v.ok).toBe(true);
    expect(v.ready_count).toBe(1);
  });
});

describe('MigrationPlanService.toGoogleMigrationCsv', () => {
  it('includes ready mailbox/delegated targets and EXCLUDES group destinations', () => {
    const csv = svc.toGoogleMigrationCsv(
      plan([
        target({ source_email: 'a@old.com', target_google_email: 'a@new.com', target_exists: true, status: 'ready', destination_type: 'mailbox' }),
        target({ source_email: 'shared@old.com', target_google_email: 'shared@new.com', target_exists: true, status: 'ready', destination_type: 'delegated' }),
        // group = no history import -> excluded from the Google import CSV
        target({ source_email: 'info@old.com', target_google_email: 'info@new.com', target_exists: true, status: 'ready', destination_type: 'group' }),
        // chosen but destination missing -> excluded (never import into a non-existent mailbox)
        target({ source_email: 'b@old.com', target_google_email: 'b@new.com', target_exists: false, status: 'ready', destination_type: 'mailbox' }),
        // unmapped -> excluded
        target({ source_email: 'z@old.com' }),
      ]),
    );
    expect(csv).toBe(
      'Source Email,Destination Email\n' +
        'a@old.com,a@new.com\n' +
        'shared@old.com,shared@new.com\n',
    );
  });

  it('supports migrating source X into a DIFFERENT user Y', () => {
    const csv = svc.toGoogleMigrationCsv(
      plan([target({ source_email: 'x@old.com', target_google_email: 'manager@new.com', target_exists: true, status: 'ready', destination_type: 'mailbox' })]),
    );
    expect(csv).toBe('Source Email,Destination Email\nx@old.com,manager@new.com\n');
  });
});
