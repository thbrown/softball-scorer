import SharedLib from 'shared-lib';
import jsonpatch, { type Operation } from 'fast-json-patch';
import {
  BlobNotFoundError,
  ConcurrentModificationError,
  type JSONPatchDocument,
  type KeyString,
} from 'prolly-tree-store';
import AccountStorage, { accountKey, translateErrors } from './account-storage';
import type DatabaseCallsAbstractBlob from './database-calls-abstract-blob';
import HandledError from './handled-error';
import logger from './logger';
import PatchManager from './patch-manager';

const { loadParts, partsFromStored, partsToStored } = SharedLib.storedFormat;
const { CURRENT_VERSION } = SharedLib.schemaMigration;
const { TLSchemas, validateSchema } = SharedLib.schemaValidation;

const MAX_PAGE_SIZE = 4 * 1024 * 1024;

export interface TreeSyncRequest {
  /** Root hash of the version that the client got from its last sync, or null if it doesn't have one */
  ancestorHash: string | null;
  /** What the client changed since then, made by objectMerge.diff */
  patch?: Operation[];
  /** Instead of syncing, get (more of) the difference between ancestorHash and this version, from an earlier response */
  page?: { hash: string; after?: string };
}

export interface TreeSyncResponse {
  /** Root hash of the current version. This is what the client should end up with. */
  hash: string;
  /**
   * What to apply to the version with hash `baseHash` (or to nothing if that's null) to get the current one, in the stored format.
   * Missing if the only thing that changed since ancestorHash is what the client sent.
   */
  patch?: Operation[];
  baseHash?: string | null;
  /** If there's more, send this back as `page.after` */
  next?: string | null;
}

/**
 * Syncs with a client that has a prolly tree too. In contrast to the regular sync (sync.ts), this never loads the whole account.
 *
 * To be able to tell a device what changed since its last sync, we keep the last two versions that each one got. (Two because we don't
 * know if our last response made it there.) That's one tiny file each, because they share the rest with the current version.
 */
export class TreeSync {
  private readonly upToDate = new Set<string>();

  constructor(
    private readonly accounts: AccountStorage,
    private readonly database: DatabaseCallsAbstractBlob
  ) {}

  async sync(
    accountId: string,
    deviceId: string,
    request: TreeSyncRequest
  ): Promise<TreeSyncResponse> {
    const { ancestorHash, patch = [], page } = request;
    if (
      (ancestorHash !== null && typeof ancestorHash !== 'string') ||
      !Array.isArray(patch) ||
      (page && typeof page.hash !== 'string')
    ) {
      throw new HandledError(accountId, 400, 'Invalid sync request');
    }

    const { store } = this.accounts;
    const current = accountKey(accountId);
    const versions = [0, 1].map((i) =>
      AccountStorage.deviceKey(accountId, deviceId, i)
    );
    const versionHashes = await Promise.all(
      versions.map((key) => this.getHash(key))
    );
    const find = (hash: string | null) =>
      versions[versionHashes.indexOf(hash as any)];

    if (page) {
      const target = find(page.hash);
      const base = ancestorHash === null ? null : find(ancestorHash);
      if (!target || base === undefined) throw gone(accountId);
      return {
        hash: page.hash,
        ...(await this.getPage(accountId, base, target, page.after)),
        baseHash: ancestorHash,
      };
    }

    await this.upgrade(accountId);
    let hash: string | null = await this.getHash(current);
    if (hash === null) throw new HandledError(accountId, 404, 'No account');

    let base = ancestorHash === null ? undefined : find(ancestorHash);
    if (!base && hash === ancestorHash) {
      // Remember this version before it changes
      if (await this.snapshot(accountId, versions[0], hash)) base = versions[0];
    }

    let isOnlyTheirs = false;
    if (patch.length > 0) {
      const merged = await this.merge(accountId, patch);
      hash = merged.hash;
      isOnlyTheirs = merged.previousHash === ancestorHash;
    }
    if (hash === ancestorHash) return { hash };

    const target = versions[base === versions[0] ? 1 : 0];
    if (hash !== versionHashes[versions.indexOf(target)]) {
      while (!(await this.snapshot(accountId, target, hash!))) {
        // Someone else changed it in the meantime
        hash = await this.getHash(current);
        if (hash === null) throw new HandledError(accountId, 404, 'No account');
        isOnlyTheirs = false;
      }
    }
    if (isOnlyTheirs) return { hash: hash! };
    return {
      hash: hash!,
      ...(await this.getPage(accountId, base ?? null, target)),
      baseHash: base ? ancestorHash : null,
    };
  }

  /** Does the same as DatabaseCallsAbstractBlob.patchState, but only loads what the patch touches */
  private async merge(accountId: string, unsafePatch: Operation[]) {
    const { store } = this.accounts;
    const key = accountKey(accountId);
    const patch = new PatchManager().securePatch(unsafePatch, accountId);
    const read = limitConcurrency(async (pointer: string) => {
      try {
        return await store.get(key, pointer as any);
      } catch (e) {
        if (e instanceof BlobNotFoundError) return undefined;
        throw e;
      }
    });

    return await this.database._retryOnConflict(accountId, () =>
      translateErrors(async () => {
        const previousHash = await store.getRootHash(key);
        const before = await loadParts(patch, read);
        const merged = SharedLib.objectMerge.patch(
          partsFromStored(structuredClone(before)),
          structuredClone(patch), // Applying a patch can modify it
          true,
          false,
          accountId,
          logger
        );
        validateParts(merged, before);
        const changes = jsonpatch.compare(
          before,
          partsToStored(JSON.parse(JSON.stringify(merged)))
        );
        if (changes.length === 0) return { previousHash, hash: previousHash };
        const hash = await store.patch(
          key,
          JSON.stringify(changes) as JSONPatchDocument,
          previousHash
        );
        this.accounts.markChanged(accountId);
        return { previousHash, hash };
      })
    );
  }

  /** Reading an account upgrades it, but we're not reading all of it */
  private async upgrade(accountId: string) {
    if (this.upToDate.has(accountId)) return;
    const version = await translateErrors(() =>
      this.accounts.store.get(
        accountKey(accountId),
        '/_metadata/_version' as any
      )
    );
    if (version !== CURRENT_VERSION) {
      await this.database.getClientState(accountId);
    }
    this.upToDate.add(accountId);
  }

  private async getHash(key: KeyString): Promise<string | null> {
    try {
      return await this.accounts.store.getRootHash(key);
    } catch (e) {
      if (e instanceof BlobNotFoundError) return null;
      throw e;
    }
  }

  /** Returns false if the account isn't at that version anymore */
  private async snapshot(accountId: string, to: KeyString, hash: string) {
    try {
      await this.accounts.store.snapshot(
        accountKey(accountId),
        to,
        hash as any
      );
      this.accounts.markChanged(accountId);
      return true;
    } catch (e) {
      if (e instanceof ConcurrentModificationError) return false;
      throw e;
    }
  }

  private async getPage(
    accountId: string,
    from: KeyString | null,
    to: KeyString,
    after?: string
  ) {
    try {
      const { patch, next } = await this.accounts.store.diffPage(from, to, {
        maxBytes: MAX_PAGE_SIZE,
        after,
      });
      return { patch: JSON.parse(patch) as Operation[], next };
    } catch (e) {
      // Another tab of the same browser synced
      if (e instanceof ConcurrentModificationError) throw gone(accountId);
      throw e;
    }
  }
}

const gone = (accountId: string) =>
  new HandledError(accountId, 409, 'That version is gone, sync again');

/** `before` tells us which items are only there to keep the order. The others have to be valid. */
const validateParts = (merged: any, before: any) => {
  const loaded = (items: any[] = [], stored: any = {}) =>
    items.filter((item) => {
      const old = stored['$' + item.id] ?? stored['#' + item.id];
      return !old || Object.keys(old).length > 0;
    });
  validateSchema(
    {
      ...merged,
      account: merged.account ?? { optimizers: [] },
      metadata: merged.metadata ?? {
        version: CURRENT_VERSION,
        scope: 'client',
      },
      players: loaded(merged.players, before._players),
      optimizations: loaded(merged.optimizations, before._optimizations),
      teams: loaded(merged.teams, before._teams).map((team) => {
        const old =
          before._teams['$' + team.id] ?? before._teams['#' + team.id];
        const isPartial = old && !old._name;
        return {
          ...(isPartial && { name: '' }),
          ...team,
          games:
            old && !old._games && !team.games
              ? []
              : loaded(team.games, old?._games),
        };
      }),
    },
    TLSchemas.CLIENT
  );
};

const limitConcurrency = <A, R>(run: (arg: A) => Promise<R>, limit = 32) => {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (arg: A): Promise<R> => {
    if (running >= limit) await new Promise<void>((r) => waiting.push(r));
    else running++;
    try {
      return await run(arg);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
};
