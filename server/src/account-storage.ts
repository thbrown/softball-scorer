import SharedLib from 'shared-lib';
import jsonpatch from 'fast-json-patch';
import {
  BlobNotFoundError,
  ConcurrentModificationError,
  ProllyTreeStore,
  type ContentHash,
  type JSONPatchDocument,
  type KeyString,
  type StorageAdapter,
} from 'prolly-tree-store';
import type DatabaseCallsAbstractBlob from './database-calls-abstract-blob';
import BlobLocation from './database-calls-abstract-blob-types';
import logger from './logger';

const { toStored, fromStored } = SharedLib.storedFormat;
const { TLSchemas, validateSchema } = SharedLib.schemaValidation;

// Every chunk is a request, so they're larger than in the browser
const CHUNK_SIZE = 64 * 1024;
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

const toPlainJson = (value: any) => JSON.parse(JSON.stringify(value));
const accountKey = (accountId: string) =>
  ProllyTreeStore.asKey(`${accountId}/current`);
const privateKey = (accountId: string) => `private/${accountId}` as KeyString;

/** Turns the library's errors into what the rest of the server knows from Google Cloud Storage */
const translateErrors = async <T>(run: () => Promise<T>): Promise<T> => {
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

  constructor(readonly adapter: StorageAdapter) {
    this.store = new ProllyTreeStore({
      adapter,
      sharedChunks: true,
      initialState: { chunkSize: CHUNK_SIZE },
    });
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
      }
    });
  }

  async delete(accountId: string) {
    await this.store.delete(accountKey(accountId));
    await this.adapter.deleteBlob(privateKey(accountId));
    // Nobody can be saving to it anymore, so even the newest data can go right away. The margin is for clocks that aren't in sync.
    await this.store.gc(accountKey(accountId), {
      graceMs: -60000,
      settleMs: 0,
    });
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
