/** Reading a deleted Microsoft 365 account and bringing it back: the addresses asked at Microsoft Graph, and what its answers mean. */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { microsoftGraphService } from '../services/microsoft-graph.service.js';
import type { MicrosoftAccountId } from '../lib/vendor-account.js';

const ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301' as MicrosoftAccountId;
const ITEM = `/directory/deletedItems/${ID}`;
let sent: string[] = [];
let answer: () => unknown;
const graph = { api: (path: string) => ({
  get: async () => { sent.push(`GET ${path}`); return answer(); },
  post: async (body: unknown) => { sent.push(`POST ${path} ${JSON.stringify(body)}`); return answer(); },
}) };
const refuses = (statusCode: number) => () => { throw Object.assign(new Error('no'), { statusCode }); };

describe('a deleted Microsoft 365 account', () => {
  beforeEach(() => { sent = []; (microsoftGraphService as any).graphClient = graph; });

  it('is read among the deleted items, with the day it was deleted', async () => {
    answer = () => ({ id: ID, deletedDateTime: '2026-12-01T10:00:00Z' });
    expect(await microsoftGraphService.readDeletedAccount(ID)).toEqual({ deleted_at: '2026-12-01T10:00:00Z' });
    expect(sent).toEqual([`GET ${ITEM}`]);
  });

  it('is not there on a 404 only: any other answer is passed on', async () => {
    answer = refuses(404);
    expect(await microsoftGraphService.readDeletedAccount(ID)).toBeNull();
    for (const status of [403, 429, 503]) {
      answer = refuses(status);
      await expect(microsoftGraphService.readDeletedAccount(ID)).rejects.toMatchObject({ statusCode: status });
    }
  });

  it('is brought back under its own id', async () => {
    answer = () => ({ id: ID });
    await microsoftGraphService.restoreDeletedAccount(ID);
    expect(sent).toEqual([`POST ${ITEM}/restore {}`]);
  });
});
