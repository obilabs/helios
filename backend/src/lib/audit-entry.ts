import type { AuditLog } from '@obilabs/core';

/** Core's audit log item, read from helios_audit_entries (SQL). */
export const AUDIT_ENTRY_COLUMNS = `al.id, al.actor_type, al.actor_id, al.actor_name, al.actor_email, al.actor_ip,
  al.provider_name, al.action, al.action_category, al.target_type, al.target_id, al.target_name,
  al.changes_before, al.changes_after, al.changed_fields, al.outcome, al.created_at, al.chain_seq,
  al.previous_hash, al.record_hash`;

/** A row in core's audit log item shape (@obilabs/core auditLog). */
export function auditEntry(row: any): AuditLog {
  return {
    id: row.id,
    actor_type: row.actor_type,
    actor_id: row.actor_id ?? null,
    actor_name: row.actor_name,
    actor_email: row.actor_email ?? null,
    actor_ip: row.actor_ip ?? null,
    provider_name: row.provider_name ?? null,
    action: row.action,
    action_category: row.action_category ?? null,
    target_type: row.target_type ?? null,
    target_id: row.target_id ?? null,
    target_name: row.target_name ?? null,
    changes_before: row.changes_before ?? null,
    changes_after: row.changes_after ?? null,
    changed_fields: row.changed_fields ?? null,
    outcome: row.outcome,
    created_at: new Date(row.created_at).toISOString(),
    chain_seq: Number(row.chain_seq),
    previous_hash: row.previous_hash ?? null,
    record_hash: row.record_hash,
  };
}
