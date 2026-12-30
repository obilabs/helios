/**
 * The built backend serves the API document, and offers the assistant tools,
 * that its source describes, and every tool has a name of its own.
 *
 *   node scripts/check-api-document.mjs                   dist/, after `npm run build`
 *   node scripts/check-api-document.mjs --image <name>    a production image
 *
 * dist/ is read the way the image holds it: copied beside package.json and
 * node_modules with no source next to it, from another working directory. So a
 * build that only works inside the repository fails here.
 *
 * Exits 1 and says what is missing. Run by .github/workflows/ci.yml (dist/)
 * and e2e-auth-flows.yml (the image).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const image = process.argv[2] === '--image' ? process.argv[3] : null;
if (process.argv.length > 2 && !image) {
  console.error('Usage: check-api-document.mjs [--image <name>]');
  process.exit(2);
}

/** Prints what the backend in `dir` (a file: URL) uses: the document and the tools. */
const program = (dir, ext) => `
  const { swaggerSpec } = await import('${dir}/config/swagger.${ext}');
  const { getToolDefinitions, toolNameProblems } = await import('${dir}/mcp/openapi-converter.${ext}');
  process.stdout.write(JSON.stringify({ document: swaggerSpec, tools: swaggerSpec ? getToolDefinitions(swaggerSpec) : [], problems: swaggerSpec ? toolNameProblems(swaggerSpec) : [] }));
`;
const run = (command, args, input, cwd) =>
  JSON.parse(execFileSync(command, args, { input, cwd, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'inherit'] }));

const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-api-document-'));
let source, built;
try {
  const tsx = pathToFileURL(path.join(backend, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
  source = run(process.execPath, ['--import', tsx, '--input-type=module', '-'], program(pathToFileURL(path.join(backend, 'src')).href, 'ts'), elsewhere);

  if (image) {
    built = run('docker', ['run', '--rm', '-i', '--network', 'none', '-w', '/', '--entrypoint', 'node', image, '--input-type=module', '-'], program('file:///app/dist', 'js'));
  } else {
    fs.cpSync(path.join(backend, 'dist'), path.join(elsewhere, 'dist'), { recursive: true });
    fs.copyFileSync(path.join(backend, 'package.json'), path.join(elsewhere, 'package.json'));
    fs.symlinkSync(path.join(backend, 'node_modules'), path.join(elsewhere, 'node_modules'), 'junction');
    built = run(process.execPath, ['--input-type=module', '-'], program(pathToFileURL(path.join(elsewhere, 'dist')).href, 'js'), os.tmpdir());
  }
} finally {
  fs.rmSync(elsewhere, { recursive: true, force: true });
}

const operations = ({ document }) =>
  Object.entries(document?.paths ?? {}).flatMap(([route, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${route}`));
const [expected, actual] = [operations(source), operations(built)];
const what = image ? `image ${image}` : 'dist/';
const names = ({ tools }) => new Set(tools.map((tool) => tool.name));
console.log(`source: ${expected.length} operations, ${source.tools.length} tools, ${names(source).size} names\n${what}: ${actual.length} operations, ${built.tools.length} tools, ${names(built).size} names`);

const problems = [];
if (expected.length === 0 || source.tools.length === 0) problems.push('The source has no operations or no tools.');
const missing = expected.filter((operation) => !actual.includes(operation));
if (missing.length > 0) problems.push(`${missing.length} operations are missing: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ', ...' : ''}`);
for (const [where, { tools, problems: found }] of [['source', source], [what, built]]) {
  const shared = tools.map((tool) => tool.name).filter((name, i, all) => all.indexOf(name) !== i);
  if (shared.length > 0) problems.push(`${where}: ${shared.length} tools share a name with another: ${[...new Set(shared)].slice(0, 10).join(', ')}`);
  if (found.length > 0) problems.push(`${where}: ${found.join('\n')}`);
}
if (JSON.stringify(source.document) !== JSON.stringify(built.document)) problems.push('The document is not the one the source describes.');
if (JSON.stringify(source.tools) !== JSON.stringify(built.tools)) problems.push('The tools are not the ones the source describes.');
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
