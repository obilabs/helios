/**
 * Verify the audit chain from the command line.
 *
 * The same core `verify_audit_logs_chain()` the admin route calls, reachable
 * on a deployed install without a session — which is what an operator or an
 * auditor actually has. Read-only; it cannot repair anything, because a
 * repairable audit trail is not evidence.
 *
 * Usage (inside the backend container):
 *   node dist/scripts/verify-audit-chain.js
 *
 * Exit 0 when the chain verified, 1 when it did not or the run failed.
 */
import { db } from '../database/connection.js';
import { verifyAuditChain } from '../lib/audit-chain.js';

async function main(): Promise<number> {
  const v = await verifyAuditChain();

  console.log(`chain        ${v.ok ? 'OK' : 'BROKEN'}`);
  console.log(`rows checked ${v.checked_rows}`);

  if (!v.ok) {
    console.log('');
    console.log('first break');
    console.log(`  row       ${v.first_break_id ?? '(none)'}`);
    console.log(`  chain_seq ${v.first_break_seq ?? '(none)'}`);
    console.log(`  reason    ${v.first_break_reason ?? '(none)'}`);
  }

  return v.ok ? 0 : 1;
}

main()
  .then(async (code) => {
    await db.close();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error('Verification failed:', error instanceof Error ? error.message : error);
    await db.close().catch((): undefined => undefined);
    process.exit(1);
  });
