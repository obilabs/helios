/**
 * An async route handler or middleware that fails is answered by the error
 * handler (middleware/errorHandler.ts), like one that throws.
 *
 * Express 5 does this itself; Express 4 looks only at what a handler throws,
 * not at the promise it returns. Importing this module gives Express 4 the
 * same rule, once, for every app and router in the process: routes, routers,
 * middleware and `router.param` callbacks, whenever they are added. Nothing
 * has to be wrapped by hand, so a new route is covered too. `layer.handle`
 * stays the function the route was given.
 *
 * It covers what the handler returns. A handler that starts work without
 * waiting for it, or calls another async middleware itself, returns that
 * promise, awaits it or catches its failure:
 * __tests__/promises-are-handled.test.ts holds the backend to that.
 *
 * On moving to Express 5, delete this file: importing it there throws.
 */
import express from 'express';
import { logger } from '../utils/logger.js';

type Next = (err?: unknown) => void;
type Handler = (...args: unknown[]) => unknown;
interface Layer {
  handle: Handler;
  handle_request?: (this: Layer, req: unknown, res: unknown, next: Next) => void;
  handle_error?: (this: Layer, err: unknown, req: unknown, res: unknown, next: Next) => void;
}

const DONE = Symbol.for('helios.async-errors');

/**
 * Runs one handler. A failure goes to `next`, once: what a handler does after
 * it has passed the request on is no longer the answer to it, so a later
 * failure is only logged.
 */
function run(call: (next: Next) => unknown, next: Next): void {
  let passedOn = false;
  const failed = (error: unknown): void => {
    if (!passedOn) {
      next(error);
      return;
    }
    logger.error('A middleware failed after it had passed the request on', {
      kind: error instanceof Error ? error.name : typeof error,
    });
  };
  let result: unknown;
  try {
    result = call((err) => {
      passedOn = true;
      next(err);
    });
  } catch (error) {
    failed(error);
    return;
  }
  if (typeof (result as PromiseLike<unknown> | undefined)?.then !== 'function') return;
  (result as PromiseLike<unknown>).then(undefined, (error: unknown) => {
    // `next` reads no error as "go on" and a word as "skip": always give it an error.
    failed(error && typeof error === 'object' ? error : new Error('A handler failed without an error'));
  });
}

function install(): void {
  const sample = express.Router();
  sample.use(() => undefined);
  const layer = Object.getPrototypeOf(sample.stack[0]) as Layer & { [DONE]?: true };
  if (layer[DONE]) return;
  if (typeof layer.handle_request !== 'function' || typeof layer.handle_error !== 'function') {
    throw new Error('middleware/async-errors.ts is for Express 4. Express 5 needs none of it: delete it.');
  }

  // The same steps as Express 4's own two methods, and the promise.
  layer.handle_request = function (req, res, next) {
    const { handle } = this;
    if (handle.length > 3) return next();
    run((go) => handle(req, res, go), next);
  };
  layer.handle_error = function (err, req, res, next) {
    const { handle } = this;
    if (handle.length !== 4) return next(err);
    run((go) => handle(err, req, res, go), next);
  };

  // `router.param` is found on express.Router itself, the prototype of every router.
  const routers = express.Router as unknown as { param: (name: unknown, callback?: Handler) => unknown };
  const param = routers.param;
  routers.param = function (this: unknown, name, callback) {
    if (typeof callback !== 'function') return param.call(this, name, callback);
    return param.call(this, name, (req: unknown, res: unknown, next: Next, value: unknown, key: unknown) =>
      run((go) => callback(req, res, go, value, key), next));
  };
  layer[DONE] = true;
}

install();
