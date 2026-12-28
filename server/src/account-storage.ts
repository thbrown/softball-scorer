import SharedLib from 'shared-lib';
import jsonpatch from 'fast-json-patch';
import {
  BlobNotFoundError,
  ConcurrentModificationError,
  ProllyTreeStore,
  type ContentHash,
  type GcOptions,
  type JSONPatchDocument,
  type KeyString,
  type StorageAdapter,
} from 'prolly-tree-store';
import type DatabaseCallsAbstractBlob from './database-calls-abstract-blob';
import BlobLocation from './database-calls-abstract-blob-types';
import { ChunkCachingAdapter, RootCachingAdapter } from './cached-adapter';
import logger from './logger';
import { MeasuringAdapter } from './sync-stats';
import { TreeSync } from './tree-sync';

const { toStored, fromStored } = SharedLib.storedFormat;
const { TLSchemas, validateSchema } = SharedLib.schemaValidation;

// Every chunk is a request, so they're larger than in the browser
const CHUNK_SIZE = 64 * 1024;
// For all accounts together. Most syncs only need the same few chunks as the one before.
const CHUNK_CACHE_SIZE = 16 * 1024 * 1024;
const CLEAN_UP_PERIOD_MS = 30 * 60 * 1000;
// Old data can only be deleted once it's an hour old (see graceMs in prolly-tree-store), so wait until all of it is
const CLEAN_UP_DELAY_MS = 2 * 60 * 60 * 1000;
// A device that didn't sync for this long has to download everything the next time
const FORGET_DEVICE_MS = 60 * 24 * 60 * 60 * 1000;
const PRIVATE_FIELDS = [
  'passwordHash',
  'passwordTokenHash',
  'passwordTokenExpiration',
];

/** What a write is based on. This is what the database functions pass around as "generation". */
interface Base {
  stored: unknown;
  hash: ContentHash;
  privateVersion: string;
}

const openStore = (adapter: StorageAdapter) =>
  new ProllyTreeStore({
    adapter,
    sharedChunks: true,
    initialState: { chunkSize: CHUNK_SIZE },
  });
const toPlainJson = (value: any) => JSON.parse(JSON.stringify(value));
export const accountKey = (accountId: string) =>
  ProllyTreeStore.asKey(`${accountId}/current`);
const privateKey = (accountId: string) => `private/${accountId}` as KeyString;

/** Turns the library's errors into what the rest of the server knows from Google Cloud Storage */
export const translateErrors = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (e) {
    if (e instanceof ConcurrentModificationError) {
      throw Object.assign(new Error('Account changed'), { code: 412 });
    }
    if (e instanceof BlobNotFoundError) {
      throw Object.assign(new Error('Account not found'), { code: 404 });
    }
    throw e;
  }
};

/**
 * Stores each account as a prolly tree, so that saving a change only writes the parts that changed.
 *
 * The fields that clients must never see are kept in a separate file. What's left is exactly what a client stores, which is needed for
 * the two to have the same root hash.
 */
export default class AccountStorage {
  readonly store: ProllyTreeStore;
  /** When each account was last changed, unless it was cleaned up since */
  private readonly changed = new Map<string, number>();

  readonly adapter: StorageAdapter;

  constructor(adapter: StorageAdapter) {
    this.adapter = new ChunkCachingAdapter(
      new MeasuringAdapter(adapter),
      CHUNK_CACHE_SIZE
    );
    this.store = openStore(this.adapter);
  }

  /** For a single request that needs the same root pointers several times. Call `forget` before trying again after a conflict. */
  openForRequest() {
    const adapter = new RootCachingAdapter(this.adapter);
    return { store: openStore(adapter), forget: () => adapter.forget() };
  }

  /** For the versions that a device got from its last syncs (see TreeSync) */
  static deviceKey(accountId: string, deviceId: string, slot: number) {
    return ProllyTreeStore.asKey(`${accountId}/device-${deviceId}-${slot}`);
  }

  async read(accountId: string): Promise<{ content: any; generation: Base }> {
    return await translateErrors(async () => {
      const key = accountKey(accountId);
      for (;;) {
        const hash = await this.store.getRootHash(key);
        const [stored, privateBlob] = await Promise.all([
          this.store.get(key),
          this.adapter.readBlobVersioned!(privateKey(accountId)),
        ]);
        // Someone may have saved between those two reads
        if ((await this.store.getRootHash(key)) !== hash) continue;

        const content = fromStored(stored);
        Object.assign(
          content.account,
          JSON.parse(Buffer.from(privateBlob.value as Uint8Array).toString())
        );
        content.metadata.scope = 'full';
        return {
          content,
          generation: { stored, hash, privateVersion: privateBlob.version },
        };
      }
    });
  }

  /**
   * With a base, only what's different from it is written, and only if nobody else has changed the account since. Without one, any
   * existing account is replaced.
   *
   * The private fields and the rest can't be saved at the same time. Nothing changes both at once, except for creating an account.
   */
  async write(accountId: string, content: any, base?: Base | null) {
    const account = toPlainJson(content);
    const privateFields = {};
    for (const field of PRIVATE_FIELDS) {
      privateFields[field] = account.account[field];
      delete account.account[field];
    }
    account.metadata.scope = 'client';
    const stored = toStored(account);
    const privateJson = JSON.stringify(privateFields);

    await translateErrors(async () => {
      const key = accountKey(accountId);
      if (!base) {
        // The account exists once the second one is written
        await this.adapter.persistBlob(
          privateKey(accountId),
          Buffer.from(privateJson)
        );
        await this.store.put(key, stored);
        this.markChanged(accountId);
        return;
      }

      const current = await this.adapter.readBlobVersioned!(
        privateKey(accountId)
      );
      if (current.version !== base.privateVersion) {
        throw new ConcurrentModificationError(privateKey(accountId));
      }
      if (Buffer.from(current.value as Uint8Array).toString() !== privateJson) {
        await this.adapter.persistBlobIf!(
          privateKey(accountId),
          Buffer.from(privateJson),
          base.privateVersion
        );
      }

      const patch = jsonpatch.compare(base.stored as any, stored);
      if (patch.length > 0) {
        await this.store.patch(
          key,
          JSON.stringify(patch) as JSONPatchDocument,
          base.hash
        );
        this.markChanged(accountId);
      }
    });
  }

  async delete(accountId: string) {
    await this.store.delete(accountKey(accountId));
    await this.adapter.deleteBlob(privateKey(accountId));
    await this.forgetDevices(accountId, Infinity);
    this.changed.delete(accountId);
    // Nobody can be saving to it anymore, so even the newest data can go right away. The margin is for clocks that aren't in sync.
    await this.store.gc(accountKey(accountId), {
      graceMs: -60000,
      settleMs: 0,
    });
  }

  // =============== | CLEANING UP | ===================
  // Changing an account leaves the old version of the changed chunks behind, because something else could be using them

  markChanged(accountId: string) {
    this.changed.set(accountId, Date.now());
  }

  startCleaningUp() {
    setInterval(() => void this.cleanUp(), CLEAN_UP_PERIOD_MS).unref();
  }

  /** Deletes what's not needed anymore from accounts that changed since the last time, but not recently */
  async cleanUp(now = Date.now(), gcOptions?: GcOptions) {
    for (const [accountId, time] of [...this.changed]) {
      if (now - time < CLEAN_UP_DELAY_MS) continue;
      try {
        await this.forgetDevices(accountId, now - FORGET_DEVICE_MS);
        const count = await this.store.gc(accountKey(accountId), gcOptions);
        logger.log(accountId, `Deleted ${count} old chunks`);
        // Unless it was changed in the meantime
        if (this.changed.get(accountId) === time)
          this.changed.delete(accountId);
      } catch (e) {
        logger.warn(accountId, 'Could not clean up, trying again later', e);
      }
    }
  }

  private async forgetDevices(accountId: string, lastSyncBefore: number) {
    const prefix = '__root__/';
    const pointers = await this.adapter.listBlobVersions!(
      `${prefix}${accountId}/device-`
    );
    for (const { key, updatedAt } of pointers) {
      if (updatedAt < lastSyncBefore) {
        await this.store.delete(key.slice(prefix.length) as KeyString);
      }
    }
  }

  async list(): Promise<string[]> {
    const keys = await this.adapter.listBlobs!('private/');
    return keys.map((key) => key.slice('private/'.length));
  }

  async exists(accountId: string) {
    try {
      await this.store.getRootHash(accountKey(accountId));
      return true;
    } catch (e) {
      if (e instanceof BlobNotFoundError) return false;
      throw e;
    }
  }
}

/** Makes a database keep its accounts in `accounts`. Everything else, like which email belongs to which account, stays where it was. */
export const withAccountStorage = <T extends DatabaseCallsAbstractBlob>(
  database: T,
  accounts: AccountStorage
): T => {
  database.treeSync = new TreeSync(accounts, database);
  const isAccount = (location: unknown) => location === BlobLocation.DATA;
  const { readBlob, writeBlob, deleteBlob, exists } = database;

  database.writeBlob = async (...args) => {
    const [accountId, location, blobName, content, schema, generation] = args;
    if (!isAccount(location)) return await writeBlob.apply(database, args);
    if (schema) validateSchema(content, schema);
    await accounts.write(blobName, content, generation);
    logger.log(accountId, 'Account saved');
  };

  database.readBlob = async (...args) => {
    const [accountId, location, blobName] = args;
    if (!isAccount(location)) return await readBlob.apply(database, args);
    for (let attempt = 1; ; attempt++) {
      const { content, generation } = await accounts.read(blobName);
      const result = SharedLib.schemaMigration.updateSchema(
        accountId,
        content,
        'full',
        logger
      );
      validateSchema(content, TLSchemas.FULL);
      if (result !== 'UPDATED') return { content, generation };
      try {
        await accounts.write(blobName, content, generation);
        logger.log(accountId, 'Updated schema write-back successful');
      } catch (e) {
        if (e.code !== 412 || attempt >= 5) throw e;
      }
      // Read it again, because the caller needs to know the new version
    }
  };

  database.deleteBlob = async (...args) => {
    const [, location, blobName] = args;
    if (!isAccount(location)) return await deleteBlob.apply(database, args);
    await accounts.delete(blobName);
  };

  database.exists = async (...args) => {
    const [, location, blobName] = args;
    if (!isAccount(location)) return await exists.apply(database, args);
    return await accounts.exists(blobName);
  };
  return database;
};
