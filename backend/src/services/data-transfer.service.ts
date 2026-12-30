import { logger } from '../utils/logger.js';
import {
  DATA_TRANSFER_APPLICATION_IDS,
  isDataTransferApplication,
} from '../config/google-application-ids.js';
import type { GoogleCall } from '../lib/in-process-request.js';
import type { GoogleAccountId } from '../lib/vendor-account.js';

interface DataTransfer {
  /** The Google accounts the data moves from and to. */
  from: GoogleAccountId;
  to: GoogleAccountId;
  items: string[];  // 'drive' and/or 'calendar'
}

// FIX: this file previously kept its OWN application-ID map with `drive` and
// `calendar` SWAPPED (drive was '435070579839', calendar '55656082996'), so a
// Drive transfer silently moved Calendar data and vice-versa. Import the shared
// single source of truth instead — see config/google-application-ids.ts.

export async function initiateDataTransfer(
  config: DataTransfer,
  google: GoogleCall
): Promise<{ success: boolean; transferId?: string; error?: string }> {
  // An item with no known id used to be sent as an undefined applicationId,
  // and Google refused the whole transfer. Refuse it here, by name.
  const unknown = config.items.filter((item) => !isDataTransferApplication(item));
  if (unknown.length > 0) {
    return {
      success: false,
      error: `Cannot transfer ${unknown.join(', ')}: supported applications are ${Object.keys(DATA_TRANSFER_APPLICATION_IDS).join(', ')}`,
    };
  }

  try {
    const applicationDataTransfers = config.items.filter(isDataTransferApplication).map(item => ({
      applicationId: DATA_TRANSFER_APPLICATION_IDS[item],
      applicationTransferParams: [] as any[]
    }));

    const transfer = await google('POST', 'admin/datatransfer/v1/transfers', {
      oldOwnerUserId: config.from,
      newOwnerUserId: config.to,
      applicationDataTransfers
    });

    if (transfer.status >= 400) {
      const error: any = transfer.body;
      return { success: false, error: error?.message || error?.error || 'Data transfer failed' };
    }

    const transferData: any = transfer.body;

    logger.info('Data transfer initiated', {
      from: config.from,
      to: config.to,
      items: config.items,
      transferId: transferData.id
    });

    return { success: true, transferId: transferData.id };

  } catch (error: any) {
    logger.error('Failed to initiate data transfer', {
      from: config.from,
      error: error.message
    });
    // The caught text stays in the log; the caller gets a fixed message.
    return { success: false, error: 'Data transfer failed' };
  }
}
