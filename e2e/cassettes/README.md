# Google API cassettes

Anonymised recordings of the Google API calls made during a scripted browser
test, replayed by the disposable test stack so the tests run without a Google
tenant. One file per test: `<test-name>.json`.

- **Recording** happens against a real test tenant with
  `HELIOS_GOOGLE_CASSETTE_RECORD_DIR` set on the backend. The raw `.jsonl`
  holds real tenant data and never leaves the machine that recorded it.
- **Anonymising** runs `backend/src/scripts/anonymize-cassette.ts` with a local
  options file (`*.local.json`, never committed) that names the real domain and
  any real people's names. It refuses to write a cassette that fails the leak
  check.
- **CI** runs `cassette-leaks.test.ts` over every committed cassette: no address
  outside the allow-list, no real IPs, no photo links, no long ids that are not
  stand-ins, no tokens or keys.

## Recording a cassette

Record against a **fresh** Helios connected to a test tenant, never against an
install that already holds data: a sync on an install with data asks Google for
less, so its recording would not answer a fresh replay stack.

1. Start a disposable stack on the test host with
   `e2e/docker-compose.e2e.yml` and `e2e/docker-compose.cassette-record.yml`
   (localhost-only ports), and an SSH tunnel to it.
2. Run the suite live with `E2E_MODE=live E2E_SETUP_FRESH=1`, plus
   `E2E_BASE_URL`, `E2E_DOMAIN`, `E2E_ADMIN_EMAIL`, `E2E_ADMIN_PASSWORD_FILE`,
   `E2E_SETUP_TOKEN` and `E2E_RUN`. The global setup creates the organisation and
   connects Google with a throwaway key, exactly as in replay; set
   `E2E_AFTER_CONNECT` to a local command that puts the test tenant's encrypted
   credentials in place on the host.
3. Copy `<run>.jsonl` and `markers-<run>.jsonl` into `e2e/cassettes/raw/`
   (gitignored), delete the raw file on the host, and run
   `npx tsx backend/src/scripts/anonymize-cassette.ts --raw ... --options ... --markers ... --out e2e/cassettes`.
4. `bash e2e/run-recorded.sh` replays the suite from a fresh local stack.

Each test's cassette is named after its file and title, so renaming a test means
recording it again.
