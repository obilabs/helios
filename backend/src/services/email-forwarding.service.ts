import { logger } from '../utils/logger.js';
import { db } from '../database/connection.js';
import type { GoogleCall } from '../lib/in-process-request.js';

interface EmailForwardingConfig {
  enabled: boolean;
  forwardTo: string[];
  autoReply?: {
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
    for (const recipientEmail of config.forwardTo) {
      const added = await google('POST', `admin/directory/v1/groups/${encodeURIComponent(user.email)}/members`, {
        email: recipientEmail,
        role: 'MEMBER',
        delivery_settings: 'ALL_MAIL'
      });
      if (added.status >= 400) refused.push(recipientEmail);
    }

    // 3. Tag in Helios as system group
    await db.query(`
      INSERT INTO access_groups (
        organization_id,
        email,
        name,
        google_workspace_id,
        group_type,
        is_system,
        metadata,
        created_at,
        updated_at
      ) VALUES ($1, $2, $3, $4, 'system_email_forward', true, $5, NOW(), NOW())
      ON CONFLICT (organization_id, email) DO UPDATE
      SET
        google_workspace_id = EXCLUDED.google_workspace_id,
        group_type = EXCLUDED.group_type,
        is_system = EXCLUDED.is_system,
        metadata = EXCLUDED.metadata,
        updated_at = NOW()
    `, [
      organizationId,
      user.email,
      `Email Forwarding - ${user.first_name} ${user.last_name}`,
      groupData.id,
      JSON.stringify({
        originalUserId: user.id,
        originalUserEmail: user.email,
        forwardingTo: config.forwardTo,
        purpose: 'email_forwarding',
        autoReply: config.autoReply,
        createdAt: new Date()
      })
    ]);

    logger.info('Hidden forwarding group created', {
      groupEmail: user.email,
      groupId: groupData.id,
      forwardingTo: config.forwardTo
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
