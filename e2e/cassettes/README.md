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
