import { test, describe, expect, vi, afterEach } from 'vitest';
import { MemoryStorageAdapter } from 'prolly-tree-store';
import { ChunkCachingAdapter } from '../src/cached-adapter';
import logger from '../src/logger';
import { getSyncType, MeasuringAdapter, SyncStats } from '../src/sync-stats';

const chunk = (name: string) => `shared/account/${name}` as any;
const bytes = (text: string) => Buffer.from(text);
const root = '__root__/account/current' as any;

const create = async () => {
  const inner = new MemoryStorageAdapter();
  await inner.persistBlob(chunk('a'), bytes('a'.repeat(10)));
  await inner.persistBlob(root, bytes('root'));
  return {
    inner,
    adapter: new ChunkCachingAdapter(new MeasuringAdapter(inner), 1000),
  };
};

afterEach(() => vi.restoreAllMocks());

describe('Sync stats', () => {
  test('count what comes from the storage and what comes from memory', async () => {
    const { adapter } = await create();
    const stats = new SyncStats();
    await stats.measure(async () => {
      await Promise.all([1, 2].map(() => adapter.readBlob(chunk('a'))));
      await adapter.readBlob(chunk('a'));
      await adapter.persistBlob(chunk('b'), bytes('b'.repeat(20)));
      const { version } = await adapter.readBlobVersioned(root);
      await adapter.persistBlobIf(root, bytes('new'), version);
    });
    expect(stats).toMatchObject({
      chunksRead: 1,
      chunkBytesRead: 10,
      chunksFromMemory: 2,
      chunksWritten: 1,
      chunkBytesWritten: 20,
      otherRequests: 2,
    });
  });

  test('keep syncs that run at the same time apart, and ignore everything else', async () => {
    const { adapter } = await create();
    const [one, two] = [new SyncStats(), new SyncStats()];
    await Promise.all([
      one.measure(() => adapter.persistBlob(chunk('b'), bytes('b'))),
      two.measure(async () => {
        await adapter.persistBlob(chunk('c'), bytes('c'));
        await adapter.persistBlob(chunk('d'), bytes('d'));
      }),
      adapter.persistBlob(chunk('e'), bytes('e')),
    ]);
    expect([one.chunksWritten, two.chunksWritten]).toEqual([1, 2]);
  });

  test('count overlapping requests once in the waiting time, also if one fails', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] });
    try {
      const stats = new SyncStats();
      const wait = (ms: number, fail = false) =>
        stats.waitFor(
          () =>
            new Promise<void>((resolve, reject) =>
              setTimeout(fail ? () => reject(new Error()) : resolve, ms)
            )
        );
      const requests = Promise.allSettled([wait(100), wait(60, true)]);
      await vi.advanceTimersByTimeAsync(500);
      await requests;
      const last = wait(50);
      await vi.advanceTimersByTimeAsync(50);
      await last;
      expect(stats.storageMs).toBe(150);
    } finally {
      vi.useRealTimers();
    }
  });

  test('log one line with only numbers and fixed words', async () => {
    const log = vi.spyOn(logger, 'log').mockImplementation(() => {});
    const { adapter } = await create();
    const stats = new SyncStats();
    await stats.measure(() => adapter.persistBlob(chunk('b'), bytes('secret')));
    stats.log(
      'id',
      'tree',
      'edit',
      { headers: { 'content-length': '12' } },
      { getHeader: () => '34' }
    );
    expect(log).toHaveBeenCalledTimes(1);
    const [accountId, name, json] = log.mock.calls[0] as string[];
    expect([accountId, name]).toEqual(['id', 'Sync stats']);
    expect(json).not.toMatch(/secret|\n/);
    const { api, type, ...numbers } = JSON.parse(json);
    expect([api, type]).toEqual(['tree', 'edit']);
    expect(numbers).toMatchObject({ bytesReceived: 12, bytesSent: 34 });
    for (const value of Object.values(numbers)) {
      expect(value).toBeTypeOf('number');
    }
  });

  test('know the type of a sync', () => {
    const patch = [{}];
    expect(getSyncType({ patch }, { patch })).toBe('edit');
    expect(getSyncType({ patch: [] }, { patch })).toBe('receive');
    expect(getSyncType({}, { patch, baseHash: null })).toBe('download');
    expect(getSyncType({}, { base: {} })).toBe('download');
    expect(getSyncType({}, { patch: [] })).toBe('nothing changed');
    expect(getSyncType({}, {})).toBe('nothing changed');
  });
});
