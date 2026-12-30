/**
 * Every promise the backend starts is waited for, returned or caught.
 *
 *   node scripts/check-promises.mjs [file ...]     (default: every file in src)
 *
 * A failure nobody handles has no caller to answer. What a route handler or a
 * middleware returns is answered for (src/middleware/async-errors.ts); this
 * finds the three things that rule cannot see:
 *
 *   no-floating-promises   a promise that is started and dropped. Await it,
 *                          return it, or hand it to inBackground()
 *                          (src/lib/background.ts). `void` does not count.
 *   no-async-listener      an async function given to an event listener or a
 *                          timer, waiting for something outside a try/catch.
 *   no-dropped-middleware  a middleware called with (req, res, next) whose
 *                          result is neither returned nor awaited. Express's
 *                          types say it returns nothing; it may be a promise.
 *
 * Each run first checks a sample with one of each, so it cannot pass by not looking.
 * Exits 1 and lists the places. Run by src/__tests__/promises-are-handled.test.ts.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import parser from '@typescript-eslint/parser';
import plugin from '@typescript-eslint/eslint-plugin';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LISTENS = /^(on|once|addListener|prependListener|setTimeout|setInterval|setImmediate|nextTick)$/;

const noAsyncListener = {
  meta: { type: 'problem', schema: [], messages: { found: 'An async listener or timer waits outside a try/catch. Hand the work to inBackground().' } },
  create(context) {
    /** The function around `node` when it is async and given to a listener or timer. */
    const listener = (node) => {
      for (let n = node, inTry = false; n.parent; n = n.parent) {
        if (n.parent.type === 'TryStatement' && n.parent.handler && n === n.parent.block) inTry = true;
        if (!/Function/.test(n.type)) continue;
        const call = n.parent.type === 'CallExpression' && n.parent.arguments.includes(n) ? n.parent.callee : null;
        const name = call?.property?.name ?? call?.name;
        return !inTry && name && LISTENS.test(name) && call.object?.name !== 'process' ? n : null;
      }
      return null;
    };
    return {
      AwaitExpression(node) {
        if (listener(node)) context.report({ node, messageId: 'found' });
      },
    };
  },
};

const noDroppedMiddleware = {
  meta: { type: 'problem', schema: [], messages: { found: 'Return or await the middleware called here.' } },
  create(context) {
    const named = (node, name) => node?.type === 'Identifier' && name.test(node.name);
    return {
      'ExpressionStatement > CallExpression'(node) {
        const callee = node.callee.expression ?? node.callee; // `app.handle!` is wrapped
        if (callee.property?.name === 'handle') return; // an app, not a middleware
        const [req, res, next] = node.arguments;
        if (!named(req, /^_?req(uest)?$/) || !named(res, /^_?res(ponse)?$/)) return;
        if (named(next, /^next$/) || /Function/.test(next?.type)) context.report({ node, messageId: 'found' });
      },
    };
  },
};

const eslint = new ESLint({
  cwd: root,
  overrideConfigFile: true,
  overrideConfig: [
    { ignores: ['**/__tests__/**', 'src/scripts/**'] },
    {
      files: ['**/*.ts'],
      languageOptions: { parser, parserOptions: {
        project: path.join(root, 'tsconfig.json'),
        tsconfigRootDir: root,
        // In CI the parser would otherwise read files from disk, not the sample it is given.
        disallowAutomaticSingleRunInference: true,
      } },
      linterOptions: { reportUnusedDisableDirectives: 'off' },
      plugins: { promises: { rules: {
        'no-floating-promises': plugin.rules['no-floating-promises'],
        'no-async-listener': noAsyncListener,
        'no-dropped-middleware': noDroppedMiddleware,
      } } },
      rules: {
        'promises/no-floating-promises': ['error', { ignoreVoid: false }],
        'promises/no-async-listener': 'error',
        'promises/no-dropped-middleware': 'error',
      },
    },
  ],
});

// Other rules named in a file's own comments are not loaded here.
const problems = (file) => file.messages.filter((m) => m.fatal || m.ruleId?.startsWith('promises/'));

const SAMPLE = `
import type { RequestHandler } from 'express';
declare const work: () => Promise<void>;
declare const emitter: NodeJS.EventEmitter;
declare const middleware: RequestHandler;
work();
void work();
work().then(() => undefined);
emitter.on('x', async () => { await work(); });
export const a: RequestHandler = (req, res, next) => { middleware(req, res, next); };
work().catch(() => undefined);
emitter.on('x', async () => { try { await work(); } catch { /* handled */ } });
export const b: RequestHandler = (req, res, next) => middleware(req, res, next);
`;
const EXPECTED = '6 no-floating-promises, 7 no-floating-promises, 8 no-floating-promises, 9 no-async-listener, 10 no-dropped-middleware';
const [sample] = await eslint.lintText(SAMPLE, { filePath: path.join(root, 'src/lib/background.ts') });
const seen = problems(sample).map((m) => `${m.line} ${m.ruleId?.slice('promises/'.length)}`).join(', ');
if (seen !== EXPECTED) {
  console.error(`The check does not work as it should: in its sample it found "${seen}", not "${EXPECTED}".`);
  process.exit(1);
}

const given = process.argv.slice(2);
const found = (await eslint.lintFiles(given.length ? given : ['src/**/*.ts'])).flatMap((file) =>
  problems(file).map((m) => `${path.relative(root, file.filePath).replace(/\\/g, '/')}:${m.line} ${m.ruleId ?? 'not read'}: ${m.message}`));
if (found.length) {
  console.error(found.join('\n'));
  process.exit(1);
}
