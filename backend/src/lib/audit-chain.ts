/**
 * Audit-log chain verification.
 *
 * The hash is computed ONLY in the database: core's `audit_logs` BEFORE
 * INSERT trigger (`audit_logs_canonical_payload_v1`). There is deliberately no
 * TypeScript hash implementation; this module asks core's
 * `verify_audit_logs_chain()` the question and returns its answer in core's
 * `auditChainCheck` shape.
 */
import { auditChainCheck, type AuditChainCheck } from '@obilabs/core';
import { db } from '../database/connection.js';

/** Walk the whole audit_logs hash chain and report the first break. */
export async function verifyAuditChain(): Promise<AuditChainCheck> {
  const result = await db.query('SELECT * FROM verify_audit_logs_chain()');
  const row = result.rows[0];

  // The function always returns exactly one row; treat its absence as a
  // failure rather than reporting a clean chain nobody checked.
  if (!row) {
    throw new Error('verify_audit_logs_chain() returned no row');
  }

  return auditChainCheck.parse({
    ok: row.ok === true,
    checked_rows: Number(row.checked_rows ?? 0),
    first_break_id: row.first_break_id ?? null,
    first_break_seq: row.first_break_seq === null || row.first_break_seq === undefined ? null : Number(row.first_break_seq),
    first_break_reason: row.first_break_reason ?? null,
  });
}
