# Audit log integrity

Helios's audit log is `@obilabs/core`'s **`audit_logs`**: append-only and
tamper-evident, enforced by the database. The table, its hash chain and its
verifier belong to core (`sql/core/006_audit_logs.sql` and
`011_roles_audit_fields.sql` in the `@obilabs/core` package; their headers are
the authoritative reference). Aegis uses the same table, so there is one
design across the products. This page is the Helios operator view.

## One writer

Every audit row Helios writes goes through one database function,
`helios_audit_write()` (`backend/database/init.sql`):

- from TypeScript through `backend/src/services/security-audit.service.ts`
  (`securityAudit.log`, `logRequired`, `logOn` for a caller's transaction), which
  the app-wide request middleware, the routes, the proxies
  (`lib/proxy-audit.ts`) and the operator scripts use;
- from the database functions that audit their own changes (group members,
  through `helios_group_audit`), so a change and its audit row are one
  statement.

`src/__tests__/audit-writers.test.ts` reads the source and fails if anything
else inserts into `audit_logs`, calls the writer, or updates or deletes an
audit row.

## Who acted

Core's actor types:

| Actor | When | `actor_id` | `actor_email` |
|---|---|---|---|
| `account` | a signed-in person | the account | their address (also an unknown address tried at sign-in, with `actor_id` NULL) |
| `api_key` | a service key | the key | none: core names the key |
| `provider` | an outside firm through a vendor or MTP pairing key | the key (core checks it is a vendor or pairing key of the organization) | the person the firm reported |
| `system` | Helios itself: sync, schedules, operator scripts, a request nobody signed in for (`_audit.caller` says which) | none | none |

Names are read when the log is read (core's `audit_log_actor_name()` and
`audit_log_actor_email()`, through the `helios_audit_entries` view): an
erased person reads **"Deleted user"** and has no email, as actor and as the
target of a row about them.

Fields core's row has no column for (request id, browser, session, ticket,
error, risk score, a reason) are kept in `changes_after._audit`, inside the
hash. Core's `changed_fields` ignores keys that start with `_`.

## What is enforced

| Operation | What happens |
|---|---|
| `INSERT` | Allowed. Core's `BEFORE INSERT` trigger assigns `chain_seq`, links `previous_hash` to the preceding row and computes `record_hash`, under an advisory lock. Anything the caller sends for them is overwritten. |
| `UPDATE`, `DELETE` | **Refused** by core's trigger (SQLSTATE 23000, "audit_logs is append-only"). |
| `TRUNCATE` | **Refused** by core's trigger. |

A change of mind about an entry is a new entry. Flagging an entry for review,
or marking it reviewed, writes **`helios_audit_reviews`** (one row per entry:
`flagged`, `reviewed_at`, `reviewed_by`, `note`), never the entry. The request
that does it is recorded as a new audit row by the request middleware.

## A proxied call

A call through the Google or Microsoft Graph proxy is two rows that share one
request id: `<api>.<method>.requested` before anything is sent (required: when
it cannot be written, the call is refused), holding the path, the redacted body
and query and the person the caller asked to act as; then `<api>.<method>`
with the outcome, the status, the duration and the relay decision.

## Verifying the chain

All three ask core's `verify_audit_logs_chain()`, which walks the whole chain
and reports the first break in core's `auditChainCheck` shape (`ok`,
`checked_rows`, `first_break_id`, `first_break_seq`, `first_break_reason`):

- `GET /api/v1/organization/audit-logs/integrity` (needs `audit:read`);
- `node dist/scripts/verify-audit-chain.js` inside the backend container (exit
  0 when the chain verified);
- `SELECT * FROM verify_audit_logs_chain();` in `psql`.

A broken chain is a successful verification with a bad answer: the route
answers 200 with `ok: false`.

## When an audit write fails

Routine audit writes are best-effort: the request they describe is not failed
because its audit row could not be written. A failed write is never silent:

- it is logged at `error` as `Audit write failed: this action was not recorded
  in the audit log`, with the action, the actor and a fixed error word;
- it is counted, and `GET /health` reports the count as `auditWriteFailures`.

Writes that must happen before the act (`logRequired`: a request row of an
access change, a proxied call) refuse the act when they fail.

## Limits (state these honestly, do not oversell)

- **A superuser can still tamper.** Disabling core's trigger gets past the
  guard. The chain makes it detectable, not impossible; the database test does
  exactly this and checks that the verifier names the row.
- **Deleting the newest row(s) is undetectable** by a self-contained chain.
  That needs an external anchor (recording the latest `record_hash` outside
  the database). Not implemented.
- **Nothing watches the verifier.** It answers when asked.
- **Backups are not covered.** Restoring an older dump rewinds history, and
  the chain verifies clean because it is internally consistent.
- **Every audit write takes core's advisory lock until its transaction
  commits.** Keep audit writes out of transactions that wait on a network
  call (the group syncs read Google first, then write).

## Tests

- `backend/database/tests/audit-immutability.integration.test.sql` (CI "Seed
  Schema Contract"): UPDATE, DELETE and TRUNCATE refused; each actor type;
  reviews never change the entry; an erased person reads "Deleted user"; the
  chain verifies after mixed writes; tampering is found.
- `backend/src/__tests__/db/audit-on-core.db.test.ts` (`HELIOS_DB_TESTS=1`):
  the same through the routes, the request middleware and the proxy audit.
- `backend/src/__tests__/audit-writers.test.ts`: the one-writer rule.
