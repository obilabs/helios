import { describe, it, expect } from 'vitest';
import { toCampaignView, campaignDates, campaignAudience, campaignActions, campaignStatusLabel } from './campaignView';

// What GET /signatures/campaigns?include_details=true sends for one campaign.
const FROM_SERVER = {
  id: 'c-1',
  organization_id: 'org-1',
  name: 'Winter event',
  template_id: 't-1',
  template_name: 'Standard',
  start_date: '2026-12-07T00:00:00.000Z',
  end_date: '2026-12-14T00:00:00.000Z',
  timezone: 'UTC',
  tracking_enabled: true,
  status: 'scheduled',
  auto_revert: true,
  assignment_count: 2,
  enrolled_person_count: 4,
  banner_url: 'https://img.example.test/b.png',
  banner_link: 'https://example.test',
  banner_alt_text: 'Winter',
};

describe('campaign view', () => {
  it('reads the fields the server sends', () => {
    expect(toCampaignView(FROM_SERVER)).toMatchObject({
      id: 'c-1',
      name: 'Winter event',
      description: '',
      status: 'scheduled',
      templateId: 't-1',
      templateName: 'Standard',
      startDate: '2026-12-07T00:00:00.000Z',
      endDate: '2026-12-14T00:00:00.000Z',
      assignmentCount: 2,
      enrolledCount: 4,
      bannerUrl: 'https://img.example.test/b.png',
      bannerLink: 'https://example.test',
      bannerAltText: 'Winter',
      trackingEnabled: true,
      autoRevert: true,
    });
  });

  it('never yields an invalid date or a missing count', () => {
    const view = toCampaignView({ id: 'c-2', name: 'Bare', status: 'draft', template_id: 't-1', start_date: 'not a date' });
    expect(view.startDate).toBeNull();
    expect(view.endDate).toBeNull();
    expect(view.assignmentCount).toBe(0);
    expect(view.enrolledCount).toBe(0);
    expect(view.templateName).toBe('');
  });

  it('treats an unknown status as a draft and survives a non-object', () => {
    expect(toCampaignView({ status: 'pending_approval' }).status).toBe('draft');
    expect(toCampaignView(null).id).toBe('');
  });

  it('words the dates without "Invalid Date"', () => {
    expect(campaignDates(toCampaignView(FROM_SERVER), 'en-GB')).toBe('7 Dec 2026 to 14 Dec 2026');
    expect(campaignDates({ startDate: null, endDate: null })).toBe('No dates set');
    expect(campaignDates({ startDate: '2026-12-07T00:00:00.000Z', endDate: null }, 'en-GB')).toBe('From 7 Dec 2026, no end date');
    expect(campaignDates({ startDate: null, endDate: '2026-12-14T00:00:00.000Z' }, 'en-GB')).toBe('Until 14 Dec 2026, no start date');
  });

  it('words who the campaign applies to', () => {
    expect(campaignAudience({ assignmentCount: 0 })).toBe('Nobody yet');
    expect(campaignAudience({ assignmentCount: 1 })).toBe('1 assignment');
    expect(campaignAudience({ assignmentCount: 3 })).toBe('3 assignments');
  });

  it('labels a status', () => {
    expect(campaignStatusLabel('scheduled')).toBe('Scheduled');
  });
});

describe('campaign actions', () => {
  it('a draft can be launched or deleted', () => {
    expect(campaignActions('draft')).toEqual({ launch: true, pause: false, resume: false, cancel: false, remove: true });
  });

  it('a scheduled campaign can be cancelled or deleted', () => {
    expect(campaignActions('scheduled')).toEqual({ launch: false, pause: false, resume: false, cancel: true, remove: true });
  });

  it('an active campaign can be paused or cancelled, not deleted', () => {
    expect(campaignActions('active')).toEqual({ launch: false, pause: true, resume: false, cancel: true, remove: false });
  });

  it('a paused campaign can be resumed, cancelled or deleted', () => {
    expect(campaignActions('paused')).toEqual({ launch: false, pause: false, resume: true, cancel: true, remove: true });
  });

  it('a finished campaign can only be deleted', () => {
    for (const status of ['completed', 'cancelled'] as const) {
      expect(campaignActions(status)).toEqual({ launch: false, pause: false, resume: false, cancel: false, remove: true });
    }
  });
});
