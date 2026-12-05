import { describe, it, expect } from 'vitest';
import { MutationObserver, QueryObserver } from '@tanstack/react-query';
import { createQueryClient } from './queryClient';

describe('app query client', () => {
  it('sends a failed change once and does not repeat it', async () => {
    const client = createQueryClient();
    let calls = 0;
    const observer = new MutationObserver(client, {
      mutationFn: async () => {
        calls += 1;
        throw new Error('refused');
      },
    });
    await expect(observer.mutate()).rejects.toThrow('refused');
    expect(calls).toBe(1);
  });

  it('still tries a failed read once more', async () => {
    const client = createQueryClient();
    let calls = 0;
    const observer = new QueryObserver(client, {
      queryKey: ['read'],
      queryFn: async () => {
        calls += 1;
        throw new Error('down');
      },
      retryDelay: 0,
    });
    await observer.refetch().catch(() => undefined);
    expect(calls).toBe(2);
  });
});
