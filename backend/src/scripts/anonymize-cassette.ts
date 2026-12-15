/**
 * Turn a raw cassette recording into anonymised cassettes that can be committed.
 *
 *   node dist/scripts/anonymize-cassette.js \
 *     --raw <run.jsonl> --options <anonymize.local.json> --out <dir> \
 *     [--markers <markers.json>] [--name <cassette>]
 *
 * --options is a LOCAL file (never committed) with the real values to replace:
 *   { "domains": { "<real domain>": "corp.example.test" },
 *     "keepLocalParts": ["ava.lin", "marcus.chen"],
 *     "names": { "<real person's name>": "Admin Person" } }
 *
 * --markers splits one run into one cassette per test:
 *   [{ "name": "people-directory", "start": "<iso>", "end": "<iso>" }, ...]
 * Without it, the whole run becomes one cassette called --name.
 *
 * One mapping covers the whole run. Nothing is written if a leak check finds
 * anything outside the allow-list; the report names the place, never the value.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CassetteAnonymizer, findLeaks, type AnonymizeOptions } from '../testing/cassette-anonymizer.js';
import type { Cassette, CassetteEntry } from '../testing/google-cassette.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Markers as a JSON array, or one JSON object per line (what the recorded suite writes). */
function readMarkers(file: string): Array<{ name: string; start: string; end: string }> {
  const text = readFileSync(file, 'utf8').trim();
  if (text.startsWith('[')) return JSON.parse(text);
  return text.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

function main(): number {
  const raw = arg('raw');
  const optionsFile = arg('options');
  const out = arg('out');
  if (!raw || !optionsFile || !out) {
    console.error('usage: anonymize-cassette --raw <run.jsonl> --options <local.json> --out <dir> [--markers <file>] [--name <name>]');
    return 2;
  }
  const options = JSON.parse(readFileSync(optionsFile, 'utf8')) as AnonymizeOptions;
  const entries = readFileSync(raw, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CassetteEntry)
    .sort((a, b) => a.seq - b.seq);

  const anonymised = new CassetteAnonymizer(options).entries(entries);

  const markersFile = arg('markers');
  const cassettes: Cassette[] = markersFile
    ? readMarkers(markersFile).map((m) => ({
        name: m.name,
        entries: anonymised.filter((e) => e.t >= m.start && e.t <= m.end),
      }))
    : [{ name: arg('name') ?? 'recording', entries: anonymised }];

  let failed = false;
  for (const c of cassettes) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(c.name)) {
      console.error(`invalid cassette name: ${c.name}`);
      failed = true;
      continue;
    }
    const leaks = findLeaks(c.entries);
    if (leaks.length) {
      failed = true;
      console.error(`${c.name}: ${leaks.length} leak(s), not written:`);
      for (const l of leaks.slice(0, 50)) console.error(`  ${l}`);
    }
  }
  if (failed) return 1;

  mkdirSync(out, { recursive: true });
  for (const c of cassettes) {
    // Recording times are not needed to replay and say when the tenant was used.
    const entries = c.entries.map((e, i) => ({ ...e, seq: i + 1, t: '' }));
    writeFileSync(join(out, `${c.name}.json`), JSON.stringify({ name: c.name, entries }, null, 2) + '\n', 'utf8');
    console.log(`${c.name}: ${entries.length} call(s)`);
  }
  return 0;
}

process.exit(main());
