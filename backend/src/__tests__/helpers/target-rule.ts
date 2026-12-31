/**
 * Stand-in for lib/account-guard.ts in route tests whose database is mocked
 * and that are about something else: every target is allowed. The target rule
 * itself is tested against a real database (db/access-on-core-roles.db.test.ts,
 * and through the real routes in db/target-rule-routes.db.test.ts) and through
 * the real routers (member-session-matrix.test.ts).
 *
 *   jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
 */
import type { NextFunction, Request, Response } from 'express';

const allowed = { ok: true, personId: null as string | null };

export const targetRuleAllowsAll = {
  targetFacts: async () => [{
    personId: null as string | null, mayAct: true, targetIsOwner: false, targetIsAdmin: false,
    targetIsLastOwner: false, targetIsLastAdmin: false,
  }],
  peopleNamed: async () => [] as unknown[],
  targetFactsOfEach: async (_actor: string, targets: string[]) => targets.map((): unknown[] => []),
  peopleNamedByEach: async (_actor: string, accounts: string[][]) => accounts.map((): unknown[] => []),
  askedOf: () => 'An owner can do this.',
  decideTarget: () => ({ ok: true }),
  checkTarget: async () => allowed,
  assertTarget: async (_actor: string, target: string) => target,
  guardTarget: () => (_req: Request, _res: Response, next: NextFunction) => next(),
  checkKnownTarget: async () => ({ ok: true }),
  guardKnownTarget: () => (_req: Request, _res: Response, next: NextFunction) => next(),
  proxyActor: async (user?: { userId?: string }) => user?.userId ?? null,
  checkProxyTargets: async () => ({ ok: true }),
  holdsOwner: async () => true,
  // Every key is a linked account's own id.
  linkedAccounts: async (_org: string, _source: string, keys: string[]) => new Map(keys.map((key) => [key.toLowerCase(), [key.toLowerCase()]])),
  TargetRefusedError: class TargetRefusedError extends Error {},
};
