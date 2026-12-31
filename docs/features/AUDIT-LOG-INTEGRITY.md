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

A request has one actor: the credential that authorised it, set once by the
middleware that checked it (session, API key or MTP pairing;
`backend/src/lib/audit-actor.ts`). A request that carries both a session
cookie and an API key is refused with 400 before either is used. The
`X-Actor-Email` and `X-Actor-Name` headers count only for a vendor key (and
the technician headers only for an MTP pairing). A provider's row names the
provider first; the person is shown as "reported" by it.

A row with no organization (a request nobody signed in for) belongs to the
organization when the installation has exactly one, so its owner sees it.
Rows for requests nobody signed in for are capped per address and in all, per
minute; skipped rows are counted in the log.

## An erased person

Rows are never changed, so erasure is applied when the log is read, by the
`helios_audit_entries` view that the Audit log page, its search and its
export read. `helios_erase_person` records the person's ids in
`helios_erased_people`, and in `helios_erased_names` a salted hash of every
address and every Google and Microsoft account id they had, former ones too,
with the time it was theirs. An entry from the time after somebody else was
given the address is about that person, and stays readable.
From then on:

- as **actor**: the name reads "Deleted user" (core), the email and IP
  address are empty; a provider row whose reported person was erased shows
  the provider's name only;
- in any row that **mentions** them (their person or account id, or one of those
  addresses and ids, in the target or the stored details): the target reads "Deleted
  user" (when it is them) or "[redacted]", an address used as the target id
  reads "[redacted]", and `changes_before` / `changes_after` are replaced by
  `{"_redacted": "erased person"}` (keeping the request id).

The stored rows, and so the hash chain, are unchanged: anyone with direct
database access still reads them. What Helios stores in the first place is
kept small: a proxied call keeps the size of the answer, not the answer; a
request about a person keeps the names of the fields sent, not their values;
a data transfer names the receiving person by id.

Fields core's row has no column for (request id, browser, session, ticket,
error, risk score, a reason) are kept in `changes_after._audit`, inside the
hash. Only the writer sets `_audit`: one sent in a caller's details is
dropped. Core's `changed_fields` ignores keys that start with `_`.

## What is enforced

| Operation | What happens |
|---|---|
| `INSERT` | Allowed. Core's `BEFORE INSERT` trigger assigns `chain_seq`, links `previous_hash` to the preceding row and computes `record_hash`, under an advisory lock. Anything the caller sends for them is overwritten. |
| `UPDATE`, `DELETE` | **Refused** by core's trigger (SQLSTATE 23000, "audit_logs is append-only"). |
| `TRUNCATE` | **Refused** by core's trigger. |

A change of mind about an entry is a new entry. Flagging an entry for review,
marking it reviewed, or undoing either adds a row to the entry's review
history, **`helios_audit_reviews`** (append-only by trigger, like the log;
the newest row per entry is its state, `helios_audit_review_state`), never
the entry. Nobody reviews, unflags or clears the review of an entry about
themselves, as its actor or its target (403). Each review change writes an
`audit_review.update` row with the state before and after, in the same
transaction: when it cannot be written, nothing changes.

## A proxied call

A call through the Google or Microsoft Graph proxy is two rows that share one
request id: `<api>.<method>.requested` before anything is sent (required: when
it cannot be written, the call is refused), holding the path, the redacted body
and query and the person the caller asked to act as; then `<api>.<method>`
with the outcome, the status Google or Microsoft answered (or the error), the
duration, the relay decision and the size of the answer (not the answer).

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
- it is counted, and `GET /health` reports the count as `audit_write_failures`.

Writes that must happen before the act (`logRequired`) refuse the act when
they fail. Each of these is a `<action>.requested` row first, then the
outcome under the same request id: access changes (groups, delegations),
deleting and restoring a person, a data transfer, mail forwarding and
delegates, creating and revoking an API key, a proxied call, a review, and
an export of the log (`audit_logs.export`, capped at 50,000 rows). An outcome
row that cannot be written is retried by a later close of the same request,
and otherwise logged and counted like any other failed write.

A bulk operation writes its own rows (create, start, then complete with
success, partial or failure, or fail when it stopped) and one row per item,
all under the operation's id as request id.

Start-up refuses a database that lacks this build's audit objects (made by
an earlier build) and says so.

## Limits (state these honestly, do not oversell)

- **Triggers are the guard, and the table owner can remove them.** Helios's
  database role owns `audit_logs`, so anyone with that role (or a superuser)
  can disable the trigger and change rows. Append-only is enforced against
  the application's code paths, not against whoever holds the database
  password.
- **The chain is unkeyed.** Someone who can change rows can also recompute
  every hash after them, and the chain then verifies clean. It catches an
  edit that was not followed by a recompute; the database test does exactly
  that and checks that the verifier names the row.
- **Deleting the newest row(s) is undetectable** by a self-contained chain.
  That, and a recomputed chain, need an external anchor (recording the latest
  `record_hash` outside the database). Not implemented.
- **Nothing watches the verifier.** It answers when asked.
- **Backups are not covered.** Restoring an older dump rewinds history, and
  the chain verifies clean because it is internally consistent.
- **Erasure is a read-time view.** Stored rows keep what they held; see "An
  erased person".
- **Every audit write takes core's advisory lock until its transaction
  commits.** Keep audit writes out of transactions that wait on a network
  call (the group syncs read Google first, then write).

## Tests

- `backend/database/tests/audit-immutability.integration.test.sql` (CI "Seed
  Schema Contract"): UPDATE, DELETE and TRUNCATE refused; each actor type;
  reviews never change the entry and are append-only; an erased person reads
  "Deleted user"; the chain verifies after mixed writes; tampering is found.
- `backend/src/__tests__/db/audit-on-core.db.test.ts` (`HELIOS_DB_TESTS=1`):
  the same through the routes, the request middleware and the proxy audit;
  a session and a key on one request; an erased actor and target; the review
  rules.
- `backend/src/__tests__/audit-writers.test.ts`: the one-writer rule.
