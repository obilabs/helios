import { logger } from '../utils/logger.js';
import { db } from '../database/connection.js';
import { upsertExternalGroup } from '../lib/group-members.js';
import type { GoogleCall } from '../lib/in-process-request.js';

interface EmailForwardingConfig {
  enabled: boolean;
  forward_to: string[];
  auto_reply?: {
    enabled: boolean;
    message: string;
  };
}

export async function createHiddenForwardingGroup(
  user: any,
  config: EmailForwardingConfig,
  google: GoogleCall,
  organizationId: string
): Promise<{ success: boolean; groupId?: string; error?: string }> {
  try {
    // 1. Create group with user's email
    const created = await google('POST', 'admin/directory/v1/groups', {
      email: user.email,
      name: `Email Forwarding - ${user.first_name} ${user.last_name}`,
      description: 'System-managed email forwarding group (hidden from directory)'
    });

    if (created.status >= 400) {
      const error: any = created.body;
      return { success: false, error: error?.message || error?.error || 'Failed to create forwarding group' };
    }

    const groupData: any = created.body;

    // Group settings are not changed here. The earlier Groups Settings call
    // went to a path the proxy cannot serve (wrong host, no settings scope) and
    // its response was never checked, so it never applied anything. Settings
    // are applied and verified by group scenarios (services/group-scenarios).

    // 2. Add forwarding recipients as members; a recipient Google refuses is a failure.
    const refused: string[] = [];
    for (const recipientEmail of config.forward_to) {
      const added = await google('POST', `admin/directory/v1/groups/${encodeURIComponent(user.email)}/members`, {
        email: recipientEmail,
        role: 'MEMBER',
        delivery_settings: 'ALL_MAIL'
      });
      if (added.status >= 400) refused.push(recipientEmail);
    }

    // 3. Record it in Helios as a system group from Google. The forwarding
    // works without this record; if this fails, the next group sync records
    // it as an ordinary Google group.
    try {
      const helioId = await upsertExternalGroup({
        organizationId,
        source: 'google_workspace',
        externalId: groupData.id,
        name: `Email Forwarding - ${user.first_name} ${user.last_name}`,
        email: user.email,
        groupType: 'system_email_forward',
        metadata: {
          originalUserId: user.id,
          originalUserEmail: user.email,
          forwardingTo: config.forward_to,
          purpose: 'email_forwarding',
          autoReply: config.auto_reply,
          createdAt: new Date()
        },
      });
      await db.query('UPDATE groups SET is_system = true WHERE id = $1 AND NOT is_system', [helioId]);
    } catch (recordError: any) {
      logger.warn('Forwarding group created in Google but not yet recorded in Helios', { error: recordError?.message });
    }

    logger.info('Hidden forwarding group created', {
      groupEmail: user.email,
      groupId: groupData.id,
      forwardingTo: config.forward_to
    });

    if (refused.length > 0) {
      return { success: false, groupId: groupData.id, error: `Could not add ${refused.join(', ')} to the forwarding group` };
    }

    return { success: true, groupId: groupData.id };

  } catch (error: any) {
    logger.error('Failed to create hidden forwarding group', {
      userEmail: user.email,
      error: error.message
    });
    return { success: false, error: error.message };
  }
}
