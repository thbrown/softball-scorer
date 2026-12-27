import fs from 'fs';
import path from 'path';
import {
  BlobNotFoundError,
  ConcurrentModificationError,
  type KeyString,
  type StorageAdapter,
} from 'prolly-tree-store';

/**
 * Lets prolly-tree-store use a folder. Only for development and tests: it isn't safe to use from more than one process.
 * Within one process everything is atomic, because nothing in here waits.
 */
export default class FileStorageAdapter implements StorageAdapter {
  constructor(private readonly directory: string) {}

  private file(key: string) {
    return path.join(this.directory, key);
  }

  private stat(key: string) {
    const stat = fs.statSync(this.file(key), {
      bigint: true,
      throwIfNoEntry: false,
    });
    return (
      stat && { version: String(stat.mtimeNs), updatedAt: Number(stat.mtimeMs) }
    );
  }

  async persistBlob(key: KeyString, value: string | Uint8Array) {
    fs.mkdirSync(path.dirname(this.file(key)), { recursive: true });
    fs.writeFileSync(this.file(key), value);
  }

  async readBlob(key: KeyString) {
    return (await this.readBlobVersioned(key)).value;
  }

  async deleteBlob(key: KeyString) {
    fs.rmSync(this.file(key), { force: true });
  }

  async readBlobVersioned(key: KeyString) {
    const stat = this.stat(key);
    if (!stat) throw new BlobNotFoundError(key);
    return {
      value: new Uint8Array(fs.readFileSync(this.file(key))),
      version: stat.version,
    };
  }

  async persistBlobIf(
    key: KeyString,
    value: string | Uint8Array,
    expectedVersion: string | null
  ) {
    if ((this.stat(key)?.version ?? null) !== expectedVersion) {
      throw new ConcurrentModificationError(key);
    }
    await this.persistBlob(key, value);
  }

  async deleteBlobIf(key: KeyString, expectedVersion: string) {
    if (this.stat(key)?.version !== expectedVersion) return false;
    await this.deleteBlob(key);
    return true;
  }

  async listBlobs(prefix: string) {
    if (!fs.existsSync(this.directory)) return [];
    return fs
      .readdirSync(this.directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path
          .relative(this.directory, path.join(entry.parentPath, entry.name))
          .split(path.sep)
          .join('/')
      )
      .filter((key) => key.startsWith(prefix))
      .sort() as KeyString[];
  }

  async listBlobVersions(prefix: string) {
    return (await this.listBlobs(prefix)).flatMap((key) => {
      const stat = this.stat(key);
      return stat ? [{ key, ...stat }] : [];
    });
  }
}
