/**
 * Starting a Google data transfer from the Developer Console.
 *
 * `gw transfer drive`, `gw transfer calendar` and `gw transfer all` share this
 * one flow. The admin types email addresses, but Google's Data Transfer API
 * identifies an owner by the account's id, so both ids are looked up first
 * (Directory users.get by address, the same lookup offboarding makes before its
 * own transfer). Until 2026-12-06 the commands sent the addresses themselves
 * and Google answered 400 "Invalid oldOwnerUserId".
 */
import {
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
