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

export const isChunk = (key: KeyString) => key.startsWith('shared/');
export const isRoot = (key: KeyString) => key.startsWith('__root__/');

/** Passes everything on, so that the ones that extend it only have to define what's different */
export class PassThroughAdapter implements Adapter {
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
