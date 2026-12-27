import fs from 'fs';
import path from 'path';
import { Storage } from '@google-cloud/storage';
import type { StorageAdapter } from 'prolly-tree-store';
import { GcsStorageAdapter } from 'prolly-tree-store/gcs';
import FileStorageAdapter from './file-storage-adapter';

/** Accounts stored as one JSON file each */
export interface JsonAccounts {
  list(): Promise<string[]>;
  read(accountId: string): Promise<any>;
  /** Fails if the file exists */
  create(accountId: string, content: any): Promise<void>;
}

/** Splits gs://bucket/some/folder. Returns undefined for a local folder. */
const parseBucket = (location: string) => {
  const match = /^gs:\/\/([^/]+)\/?(.*?)\/?$/.exec(location);
  if (!match) return undefined;
  const [, name, folder] = match;
  return {
    bucket: new Storage().bucket(name),
    prefix: folder && folder + '/',
  };
};

export const openAdapter = (location: string): StorageAdapter => {
  const gcs = parseBucket(location);
  return gcs
    ? new GcsStorageAdapter(gcs as any)
    : new FileStorageAdapter(location);
};

export const openJsonAccounts = (location: string): JsonAccounts => {
  const gcs = parseBucket(location);
  if (!gcs) {
    return {
      list: async () =>
        fs.existsSync(location) ? fs.readdirSync(location).sort() : [],
      read: async (id) =>
        JSON.parse(fs.readFileSync(path.join(location, id), 'utf-8')),
      create: async (id, content) => {
        fs.mkdirSync(location, { recursive: true });
        fs.writeFileSync(path.join(location, id), JSON.stringify(content), {
          flag: 'wx',
        });
      },
    };
  }

  const { bucket, prefix } = gcs;
  return {
    list: async () =>
      (await bucket.getFiles({ prefix }))[0].map((file) =>
        file.name.slice(prefix.length)
      ),
    read: async (id) => {
      const [content] = await bucket
        .file(prefix + id)
        .download({ validation: 'md5' });
      return JSON.parse(content.toString());
    },
    create: async (id, content) => {
      await bucket.file(prefix + id).save(JSON.stringify(content), {
        preconditionOpts: { ifGenerationMatch: 0 },
        validation: 'md5',
        resumable: false,
        metadata: { cacheControl: 'no-cache' },
      });
    },
  };
};
