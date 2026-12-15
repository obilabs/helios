# Helios database

The schema lives in `backend/database/` and is built by the backend at
start-up (`backend/src/database/init.ts`), on an empty database, in this order:

1. **The @obilabs/core SQL** (from the `@obilabs/core` package): organizations,
   people, accounts, roles, the sign-in tables (`auth_*`, `two_factor`,
   `passkeys`, `sign_in_*`), locations, departments, job titles, cost centers,
   API keys, email settings, feature flags and the audit log. Recorded in
   `schema_migrations` as `core/NNN`.
2. **`backend/database/init.sql`**: everything Helios adds, recorded as
   `helios/init`. Fields only Helios needs live in `helios_*` side tables keyed
   by the core row; the Google Workspace and Microsoft 365 accounts Helios
   manages are `platform_accounts`. People are read through the
   `person_directory` view.
3. **`backend/database/migrations/*.sql`** newer than init.sql, in name order,
   recorded as `helios/<file>`.

Nothing is run by hand. To build a database the same way outside the backend:

```bash
cd backend && npm run db:schema    # uses DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD
```

## Rules

- **One organization per installation.**
- **Helios never changes a core table** (no ALTER, DROP, TRUNCATE, index or
  trigger on one). The CI `check-core` step fails if it does.
- **References never orphan.** Every foreign key to organizations, people or
  accounts is `ON DELETE RESTRICT`. A person is soft-deleted
  (`helios_delete_person`), restored (`helios_restore_person`) or erased
  (`helios_erase_person`, which ends in core's `erase_person`).
- **An account's id is its person's id.** Accounts are made by Helios only.
- Write people through `backend/src/lib/person-store.ts` and accounts through
  `backend/src/lib/accounts.ts`.

## Regenerating init.sql

`init.sql` is generated, never edited by hand. Build a database with the
schema, make the change there (or add a migration), then:

```bash
pg_dump --schema-only --no-owner --no-privileges --exclude-schema=pgboss "$DB" \
  | node scripts/build-init-sql.mjs
```

The script replaces the dump section of `init.sql`, leaves out every object
the core SQL creates, and keeps the seed rows below the dump. CI pipes the
schema's dump into `node scripts/build-init-sql.mjs --check` and fails on any
difference.

## Tests

`backend/database/tests/*.integration.test.sql` run against a fresh schema in
the CI "Seed Schema Contract" job; each runs in a transaction that is rolled
back.
