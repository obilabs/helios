/**
 * A campaign change that the campaign's state or its fields do not allow,
 * such as launching a finished campaign or ending it before it starts.
 *
 * The campaign service throws it; the campaign routes answer it as a 4xx with
 * its `code` and fixed `message` (never a 500). Anything else a service throws
 * is a real failure and stays a 500.
 *
 *   400 validation_failed   a field breaks a rule; `field` names it
 *   409 invalid_status      the campaign's status does not allow the change
 *   409 campaign_active     an active campaign has to be cancelled before it is deleted
 *   409 campaign_ended      a paused campaign whose end date has passed cannot resume
 *   409 assignment_exists   the target is already in the campaign
 *
 * Kept out of the service module so a test that replaces the service still
 * gets the real class.
 */
export class CampaignRefusal extends Error {
  constructor(
    readonly status: 400 | 409,
    readonly code: string,
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'CampaignRefusal';
  }
}

export const isCampaignRefusal = (error: unknown): error is CampaignRefusal => error instanceof CampaignRefusal;

/** The end date is not after the start date. */
export const endBeforeStart = (): CampaignRefusal =>
  new CampaignRefusal(400, 'validation_failed', 'The end date must be after the start date.', 'end_date');

/** The template is not one of the organization's. */
export const noSuchTemplate = (): CampaignRefusal =>
  new CampaignRefusal(400, 'validation_failed', 'The template was not found in this organization.', 'template_id');

/** The campaign's status does not allow the change; `message` says which status does. */
export const wrongStatus = (message: string): CampaignRefusal => new CampaignRefusal(409, 'invalid_status', message);
