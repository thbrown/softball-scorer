import type {
  BlobVersion,
  KeyString,
  StorageAdapter,
  StoredBlob,
  VersionedBlob,
} from 'prolly-tree-store';

/** What sharedChunks needs, see prolly-tree-store */
type Adapter = StorageAdapter &
  Required<
    Pick<
      StorageAdapter,
      | 'listBlobs'
      | 'readBlobVersioned'
      | 'persistBlobIf'
      | 'listBlobVersions'
      | 'deleteBlobIf'
    >
  >;

const isChunk = (key: KeyString) => key.startsWith('shared/');
const isRoot = (key: KeyString) => key.startsWith('__root__/');

/** Passes everything on, so that the ones below only have to define what's different */
class PassThroughAdapter implements Adapter {
  protected readonly inner: Adapter;
  constructor(inner: StorageAdapter) {
    this.inner = inner as Adapter;
  }
  async readBlob(key: KeyString): Promise<StoredBlob> {
    return await this.inner.readBlob(key);
  }
  async readBlobVersioned(key: KeyString): Promise<VersionedBlob> {
    return await this.inner.readBlobVersioned(key);
  }
  async persistBlob(key: KeyString, value: StoredBlob): Promise<void> {
    await this.inner.persistBlob(key, value);
  }
  async persistBlobIf(
    key: KeyString,
    value: StoredBlob,
    version: string | null
  ): Promise<void> {
    await this.inner.persistBlobIf(key, value, version);
  }
  async deleteBlob(key: KeyString): Promise<void> {
    await this.inner.deleteBlob(key);
  }
  async deleteBlobIf(key: KeyString, version: string): Promise<boolean> {
    return await this.inner.deleteBlobIf(key, version);
  }
  async listBlobs(prefix: string): Promise<KeyString[]> {
    return await this.inner.listBlobs(prefix);
  }
  async listBlobVersions(prefix: string): Promise<BlobVersion[]> {
    return await this.inner.listBlobVersions(prefix);
  }
}

/**
 * Keeps the most recently used chunks in memory. They're named after the hash of their content, so they never change.
 *
 * One may have been deleted from storage since. That's fine: nothing refers to it anymore then, and saving never skips writing a chunk
 * just because it was able to read it.
 */
export class ChunkCachingAdapter extends PassThroughAdapter {
  private readonly chunks = new Map<KeyString, StoredBlob>();
  private readonly reading = new Map<KeyString, Promise<StoredBlob>>();
  private size = 0;

  constructor(
    inner: StorageAdapter,
    private readonly maxSize: number
  ) {
    super(inner);
  }

  async readBlob(key: KeyString) {
    if (!isChunk(key)) return await super.readBlob(key);
    const chunk = this.chunks.get(key);
    if (chunk !== undefined) {
      this.remember(key, chunk);
      return chunk;
    }
    let read = this.reading.get(key);
    if (!read) {
      read = super.readBlob(key).finally(() => this.reading.delete(key));
      this.reading.set(key, read);
    }
    const value = await read;
    this.remember(key, value);
    return value;
  }

  async persistBlob(key: KeyString, value: StoredBlob) {
    await super.persistBlob(key, value);
    if (isChunk(key)) this.remember(key, value);
  }

  private remember(key: KeyString, chunk: StoredBlob) {
    // A Map is in insertion order, so this makes it the most recent one
    if (this.chunks.delete(key)) this.size -= chunk.length;
    this.chunks.set(key, chunk);
    this.size += chunk.length;
    for (const [oldKey, oldChunk] of this.chunks) {
      if (this.size <= this.maxSize) break;
      this.chunks.delete(oldKey);
      this.size -= oldChunk.length;
    }
  }
}

// Has to be a lot less than settleMs in prolly-tree-store (10 s), because a snapshot of an old version could refer to deleted chunks
const MAX_ROOT_AGE_MS = 2000;

/**
 * Remembers the root pointers that were read or written, for a single request. If one turns out to be outdated then saving fails, just
 * like when someone else saves right after we read it. Call `forget` before trying again.
 */
export class RootCachingAdapter extends PassThroughAdapter {
  private readonly roots = new Map<
    KeyString,
    { time: number; blob: Promise<VersionedBlob> }
  >();

  forget() {
    this.roots.clear();
  }

  async readBlob(key: KeyString) {
    if (!isRoot(key)) return await super.readBlob(key);
    return (await this.readBlobVersioned(key)).value;
  }

  async readBlobVersioned(key: KeyString) {
    if (!isRoot(key)) return await super.readBlobVersioned(key);
    const known = this.roots.get(key);
    if (known && Date.now() - known.time < MAX_ROOT_AGE_MS) {
      return await known.blob;
    }
    const blob = super.readBlobVersioned(key);
    this.roots.set(key, { time: Date.now(), blob });
    return await blob;
  }

  async persistBlobIf(
    key: KeyString,
    value: StoredBlob,
    version: string | null
  ) {
    const time = Date.now();
    this.roots.delete(key);
    await super.persistBlobIf(key, value, version);
    if (isRoot(key)) {
      // We don't get to know the new version. Using this one to save again fails, which is safe.
      const blob = Promise.resolve({ value, version: 'unknown' });
      this.roots.set(key, { time, blob });
    }
  }

  async persistBlob(key: KeyString, value: StoredBlob) {
    this.roots.delete(key);
    await super.persistBlob(key, value);
  }

  async deleteBlob(key: KeyString) {
    this.roots.delete(key);
    await super.deleteBlob(key);
  }
}
