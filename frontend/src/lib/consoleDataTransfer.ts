/**
 * Starting a Google data transfer from the Developer Console.
 *
 * `gw transfer drive`, `gw transfer calendar` and `gw transfer all` share this
 * one flow. The admin types email addresses, but Google's Data Transfer API
 * identifies an owner by the account's id, so both ids are looked up first
 * (Directory users.get by address, the same lookup offboarding makes before its
 * own transfer). Until 2026-12-06 the commands sent the addresses themselves
 * and Google answered 400 "Invalid oldOwnerUserId".
 *
 * `gw transfer all` asks Google which applications can be transferred
 * (applications.list) and sends exactly those. It used to send a hard-coded
 * Sites id as well, and Google refused the whole transfer with
 * "[404] Application Id not found".
 */
import {
  dataTransferApplicationsList,
  dataTransferInsert,
  usersGetId,
  type GoogleApiRequest,
} from './googleApiRequests';

/** Sends one request through the console's Google proxy and returns the JSON answer. */
export type RunGoogle = (req: GoogleApiRequest) => Promise<unknown>;

/** The parts of Google's answer to transfers.insert that the console prints. */
export interface DataTransferAnswer {
  id?: string;
  overallTransferStatusCode?: string;
}

export interface DataTransferStarted {
  transfer: DataTransferAnswer;
  oldOwnerUserId: string;
  newOwnerUserId: string;
}

/** One application Google can transfer data for (applications.list). */
export interface TransferApplication {
  id: string;
  name: string;
}

/** Stop reading after this many pages, even if Google keeps returning page tokens. */
const MAX_APPLICATION_PAGES = 10;

/**
 * The applications this Google Workspace account can transfer data for, as
 * Google lists them. Throws when Google lists none, so nothing is started.
 */
export async function listTransferApplications(run: RunGoogle): Promise<TransferApplication[]> {
  const found: TransferApplication[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_APPLICATION_PAGES; page++) {
    let answer: unknown;
    try {
      answer = await run(dataTransferApplicationsList(pageToken));
    } catch (error) {
      const why = error instanceof Error && error.message ? error.message : 'unknown error';
      throw new Error(`Could not read the list of transferable applications from Google: ${why}`);
    }
    const body = (answer ?? {}) as { applications?: unknown; nextPageToken?: unknown };
    const apps = Array.isArray(body.applications) ? body.applications : [];
    for (const app of apps as Array<{ id?: unknown; name?: unknown }>) {
      const id = app?.id === undefined || app?.id === null ? '' : String(app.id);
      if (!id || found.some((f) => f.id === id)) continue;
      found.push({ id, name: typeof app.name === 'string' && app.name ? app.name : id });
    }
    pageToken = typeof body.nextPageToken === 'string' && body.nextPageToken ? body.nextPageToken : undefined;
    if (!pageToken) break;
  }
  if (found.length === 0) {
    throw new Error('Google lists no applications that this account can transfer data for');
  }
  return found;
}

/** The Google id of the account with this address. Throws, naming the address, when there is none. */
async function googleUserId(run: RunGoogle, email: string): Promise<string> {
  let user: unknown;
  try {
    user = await run(usersGetId(email));
  } catch (error) {
    const why = error instanceof Error && error.message ? error.message : 'unknown error';
    throw new Error(`Could not look up ${email} in Google Workspace: ${why}`);
  }
  const found = (user as { id?: unknown } | null | undefined)?.id;
  const id = found ? String(found) : '';
  if (!id) throw new Error(`Google Workspace returned no account id for ${email}`);
  return id;
}

/**
 * Look up both owners, then ask Google to start the transfer. Nothing is
 * started unless both accounts were found.
 */
export async function startDataTransfer(
  run: RunGoogle,
  params: { fromEmail: string; toEmail: string; applicationIds: string[] },
): Promise<DataTransferStarted> {
  const oldOwnerUserId = await googleUserId(run, params.fromEmail);
  const newOwnerUserId = await googleUserId(run, params.toEmail);
  const transfer = ((await run(
    dataTransferInsert({ oldOwnerUserId, newOwnerUserId, applicationIds: params.applicationIds }),
  )) ?? {}) as DataTransferAnswer;
  return { transfer, oldOwnerUserId, newOwnerUserId };
}

/**
 * `gw transfer all`: every application Google lists for this account, in one
 * transfer. Nothing is started when the list cannot be read or is empty.
 */
export async function startFullDataTransfer(
  run: RunGoogle,
  params: { fromEmail: string; toEmail: string },
): Promise<DataTransferStarted & { applications: TransferApplication[] }> {
  const applications = await listTransferApplications(run);
  const started = await startDataTransfer(run, {
    ...params,
    applicationIds: applications.map((a) => a.id),
  });
  return { ...started, applications };
}
