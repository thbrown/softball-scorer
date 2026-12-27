import { test, describe, expect, vi, afterEach } from 'vitest';
import { MemoryStorageAdapter } from 'prolly-tree-store';
import { ChunkCachingAdapter, RootCachingAdapter } from '../src/cached-adapter';

const chunk = (name: string) => `shared/account/${name}` as any;
const root = '__root__/account/current' as any;

const create = async () => {
  const inner = new MemoryStorageAdapter();
  for (const name of ['a', 'b', 'c']) {
    await inner.persistBlob(chunk(name), name.repeat(10));
  }
  await inner.persistBlob(root, 'old');
  return { inner, read: vi.spyOn(inner, 'readBlob') };
};

afterEach(() => vi.useRealTimers());

describe('Chunk cache', () => {
  test('reads each chunk once, also if it is needed twice at the same time', async () => {
    const { inner, read } = await create();
    const adapter = new ChunkCachingAdapter(inner, 1000);
    await Promise.all([1, 2].map(() => adapter.readBlob(chunk('a'))));
    expect(await adapter.readBlob(chunk('a'))).toEqual('a'.repeat(10));
    expect(read).toHaveBeenCalledTimes(1);
  });

  test('forgets what was not used for the longest time when it is full', async () => {
    const { inner, read } = await create();
    const adapter = new ChunkCachingAdapter(inner, 20);
    for (const name of ['a', 'b', 'a', 'c'])
      await adapter.readBlob(chunk(name));
    read.mockClear();
    await adapter.readBlob(chunk('a'));
    await adapter.readBlob(chunk('c'));
    expect(read).not.toHaveBeenCalled();
    await adapter.readBlob(chunk('b'));
    expect(read).toHaveBeenCalledTimes(1);
  });

  test('does not remember failures, or anything that can change', async () => {
    const { inner } = await create();
    const adapter = new ChunkCachingAdapter(inner, 1000);
    await expect(adapter.readBlob(chunk('new'))).rejects.toThrow();
    await inner.persistBlob(chunk('new'), 'x');
    expect(await adapter.readBlob(chunk('new'))).toEqual('x');

    await adapter.readBlob(root);
    await inner.persistBlob(root, 'new');
    expect(await adapter.readBlob(root)).toEqual('new');
  });
});

describe('Root cache', () => {
  test('remembers a root pointer, but only until it is told to forget or for a moment', async () => {
    vi.useFakeTimers();
    const { inner } = await create();
    const adapter = new RootCachingAdapter(inner);
    await adapter.readBlob(root);
    await inner.persistBlob(root, 'new');
    expect(await adapter.readBlob(root)).toEqual('old');
    adapter.forget();
    expect(await adapter.readBlob(root)).toEqual('new');

    await inner.persistBlob(root, 'newer');
    vi.advanceTimersByTime(3000);
    expect(await adapter.readBlob(root)).toEqual('newer');
  });

  test('does not save over something newer', async () => {
    const { inner } = await create();
    const adapter = new RootCachingAdapter(inner);
    const { version } = await adapter.readBlobVersioned(root);
    await inner.persistBlob(root, 'by someone else');
    await expect(
      adapter.persistBlobIf(root, 'mine', version)
    ).rejects.toThrow();
    expect(await inner.readBlob(root)).toEqual('by someone else');

    const current = await adapter.readBlobVersioned(root);
    await adapter.persistBlobIf(root, 'mine', current.version);
    expect(await adapter.readBlob(root)).toEqual('mine');
  });
});
