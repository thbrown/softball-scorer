import { AsyncLocalStorage } from 'async_hooks';
import type { KeyString, StoredBlob } from 'prolly-tree-store';
import logger from './logger';
import { isChunk, PassThroughAdapter } from './pass-through-adapter';

const current = new AsyncLocalStorage<SyncStats>();

/** An import is an edit with a large `bytesReceived` */
export type SyncType = 'download' | 'edit' | 'receive' | 'nothing changed';

/** What a single sync needed from the storage. Numbers only: none of the account's data belongs in the log. */
export class SyncStats {
  private readonly start = performance.now();
  private open = 0;
  private openSince = 0;

  /** How long we were waiting for at least one request. They overlap, so this is less than the sum of all of them. */
  storageMs = 0;
  chunksRead = 0;
  chunkBytesRead = 0;
  chunksFromMemory = 0;
  chunksWritten = 0;
  chunkBytesWritten = 0;
  /** For root pointers and private fields. How many there are doesn't depend on the chunk size. */
  otherRequests = 0;

  async measure<T>(run: () => Promise<T>): Promise<T> {
    return await current.run(this, run);
  }

  async waitFor<T>(request: () => Promise<T>): Promise<T> {
    if (this.open++ === 0) this.openSince = performance.now();
    try {
      return await request();
    } finally {
      if (--this.open === 0) {
        this.storageMs += performance.now() - this.openSince;
      }
    }
  }

  /** Call this after sending the response. Logs one line of JSON, so that it's easy to analyze (see deploy/README.md). */
  log(
    accountId: string,
    api: 'tree' | 'regular',
    type: SyncType,
    req: { headers: { 'content-length'?: string } },
    res: { getHeader: (name: string) => unknown }
  ) {
    logger.log(
      accountId,
      'Sync stats',
      JSON.stringify({
        api,
        type,
        ms: Math.round(performance.now() - this.start),
        storageMs: Math.round(this.storageMs),
        bytesReceived: Number(req.headers['content-length']) || 0,
        bytesSent: Number(res.getHeader('content-length')) || 0,
        chunksRead: this.chunksRead,
        chunkBytesRead: this.chunkBytesRead,
        chunksFromMemory: this.chunksFromMemory,
        chunksWritten: this.chunksWritten,
        chunkBytesWritten: this.chunkBytesWritten,
        otherRequests: this.otherRequests,
      })
    );
  }
}

export const getSyncType = (
  request: { patch?: unknown[]; page?: unknown },
  response: { patch?: unknown[]; base?: unknown; baseHash?: string | null }
): SyncType => {
  if (request.patch?.length) return 'edit';
  if (response.base || response.baseHash === null) return 'download';
  return response.patch?.length ? 'receive' : 'nothing changed';
};

export const countChunkFromMemory = () => {
  const stats = current.getStore();
  if (stats) stats.chunksFromMemory++;
};

/** Counts the requests that make it to the storage, for the sync that they're a part of */
export class MeasuringAdapter extends PassThroughAdapter {
  async readBlob(key: KeyString) {
    return await this.read(
      key,
      () => super.readBlob(key),
      (blob) => blob
    );
  }

  async readBlobVersioned(key: KeyString) {
    return await this.read(
      key,
      () => super.readBlobVersioned(key),
      (blob) => blob.value
    );
  }

  async persistBlob(key: KeyString, value: StoredBlob) {
    await this.write(key, value, () => super.persistBlob(key, value));
  }

  async persistBlobIf(
    key: KeyString,
    value: StoredBlob,
    version: string | null
  ) {
    await this.write(key, value, () =>
      super.persistBlobIf(key, value, version)
    );
  }

  private async read<T>(
    key: KeyString,
    request: () => Promise<T>,
    getBlob: (result: T) => StoredBlob
  ): Promise<T> {
    const stats = current.getStore();
    if (!stats) return await request();
    if (!isChunk(key)) {
      stats.otherRequests++;
      return await stats.waitFor(request);
    }
    stats.chunksRead++;
    const result = await stats.waitFor(request);
    stats.chunkBytesRead += getBlob(result).length;
    return result;
  }

  private async write(
    key: KeyString,
    value: StoredBlob,
    request: () => Promise<void>
  ) {
    const stats = current.getStore();
    if (!stats) return await request();
    if (isChunk(key)) {
      stats.chunksWritten++;
      stats.chunkBytesWritten += value.length;
    } else {
      stats.otherRequests++;
    }
    await stats.waitFor(request);
  }
}
