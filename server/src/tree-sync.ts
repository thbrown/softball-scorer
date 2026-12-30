import SharedLib from 'shared-lib';
import jsonpatch, { type Operation } from 'fast-json-patch';
import {
  BlobNotFoundError,
  ConcurrentModificationError,
  type JSONPatchDocument,
  type KeyString,
  type ProllyTreeStore,
} from 'prolly-tree-store';
import AccountStorage, { accountKey, translateErrors } from './account-storage';
import type DatabaseCallsAbstractBlob from './database-calls-abstract-blob';
import HandledError from './handled-error';
import logger from './logger';
import PatchManager from './patch-manager';

const { rejectConflicts } = SharedLib.conflicts;
const { loadParts, partsFromStored, partsToStored } = SharedLib.storedFormat;
const { CURRENT_VERSION } = SharedLib.schemaMigration;
const { TLSchemas, validateSchema } = SharedLib.schemaValidation;

type Storage = ReturnType<AccountStorage['openForRequest']>;

// Clients show the progress after each page, and continue with the last one if they lose the connection
const MAX_PAGE_SIZE = 1024 * 1024;
// They're also part of the requests for the other pages. With more teams than this, the progress is less accurate.
const MAX_GAME_LISTS = 100;

export interface TreeSyncRequest {
  /** Root hash of the version that the client got from its last sync, or null if it doesn't have one */
  ancestorHash: string | null;
  /** What the client changed since then, made by objectMerge.diff */
  patch?: Operation[];
  /**
   * Whether the patch says what it's based on (see conflicts.ts), and the client wants to know what can't be applied because someone
   * else changed it too. Without this, the patch overwrites everything.
   */
  rejectConflicts?: boolean;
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
  /** What wasn't applied, see Resolution in conflicts.ts. Only if the client asked for it. */
  rejected?: string[];
  restore?: string[];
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

    const storage = this.accounts.openForRequest();
    const current = accountKey(accountId);
    const versions = [0, 1].map((i) =>
      AccountStorage.deviceKey(accountId, deviceId, i)
    );
    // Each request to the storage takes a while, so do as many as possible at once
    let [hash, ...versionHashes] = await Promise.all(
      [current, ...versions].map((key) => this.getHash(storage, key))
    );
    const find = (hash: string | null) =>
      versions[versionHashes.indexOf(hash as any)];

    if (page) {
      const target = find(page.hash);
      const base = ancestorHash === null ? null : find(ancestorHash);
      if (!target || base === undefined) throw gone(accountId);
      return {
        hash: page.hash,
        ...(await this.getPage(storage, accountId, base, target, page.after)),
        baseHash: ancestorHash,
      };
    }

    if (hash !== null && (await this.upgrade(storage, accountId))) {
      hash = await this.getHash(storage, current);
    }
    if (hash === null) throw new HandledError(accountId, 404, 'No account');

    let base = ancestorHash === null ? undefined : find(ancestorHash);
    if (!base && hash === ancestorHash) {
      // Remember this version before it changes
      if (await this.snapshot(storage, accountId, versions[0], hash)) {
        base = versions[0];
      }
    }

    let isOnlyTheirs = false;
    let conflicts: Pick<TreeSyncResponse, 'rejected' | 'restore'> = {};
    if (patch.length > 0) {
      const merged = await this.merge(
        storage,
        accountId,
        patch,
        request.rejectConflicts === true
      );
      hash = merged.hash;
      conflicts = merged.conflicts;
      isOnlyTheirs = merged.previousHash === ancestorHash;
    }
    if (hash === ancestorHash) return { hash, ...conflicts };

    const target = versions[base === versions[0] ? 1 : 0];
    if (hash !== versionHashes[versions.indexOf(target)]) {
      while (!(await this.snapshot(storage, accountId, target, hash!))) {
        // Someone else changed it in the meantime
        hash = await this.getHash(storage, current);
        if (hash === null) throw new HandledError(accountId, 404, 'No account');
        isOnlyTheirs = false;
      }
    }
    if (isOnlyTheirs) return { hash: hash!, ...conflicts };
    return {
      hash: hash!,
      ...(await this.getPage(storage, accountId, base ?? null, target)),
      baseHash: base ? ancestorHash : null,
      ...conflicts,
    };
  }

  /** Does the same as DatabaseCallsAbstractBlob.patchState, but only loads what the patch touches */
  private async merge(
    { store, forget }: Storage,
    accountId: string,
    unsafePatch: Operation[],
    shouldRejectConflicts: boolean
  ) {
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

    let isRetry = false;
    return await this.database._retryOnConflict(accountId, () =>
      translateErrors(async () => {
        if (isRetry) forget();
        isRetry = true;
        const previousHash = await store.getRootHash(key);
        const before = await loadParts(patch, read, shouldRejectConflicts);
        const { patch: accepted, ...conflicts } = shouldRejectConflicts
          ? rejectConflicts(patch, before)
          : { patch };
        const merged = SharedLib.objectMerge.patch(
          partsFromStored(structuredClone(before)),
          structuredClone(accepted), // Applying a patch can modify it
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
        if (changes.length === 0) {
          return { previousHash, hash: previousHash, conflicts };
        }
        const hash = await store.patch(
          key,
          JSON.stringify(changes) as JSONPatchDocument,
          previousHash
        );
        this.accounts.markChanged(accountId);
        return { previousHash, hash, conflicts };
      })
    );
  }

  /** Reading an account upgrades it, but we're not reading all of it. Returns whether it changed. */
  private async upgrade({ store, forget }: Storage, accountId: string) {
    if (this.upToDate.has(accountId)) return false;
    const version = await translateErrors(() =>
      store.get(accountKey(accountId), '/_metadata/_version' as any)
    );
    const isOld = version !== CURRENT_VERSION;
    if (isOld) {
      await this.database.getClientState(accountId);
      forget();
    }
    this.upToDate.add(accountId);
    return isOld;
  }

  private async getHash(
    { store }: Storage,
    key: KeyString
  ): Promise<string | null> {
    try {
      return await store.getRootHash(key);
    } catch (e) {
      if (e instanceof BlobNotFoundError) return null;
      throw e;
    }
  }

  /** Returns false if the account isn't at that version anymore */
  private async snapshot(
    { store, forget }: Storage,
    accountId: string,
    to: KeyString,
    hash: string
  ) {
    try {
      await store.snapshot(accountKey(accountId), to, hash as any);
      this.accounts.markChanged(accountId);
      return true;
    } catch (e) {
      if (!(e instanceof ConcurrentModificationError)) throw e;
      forget();
      return false;
    }
  }

  private async getPage(
    { store }: Storage,
    accountId: string,
    from: KeyString | null,
    to: KeyString,
    after?: string
  ) {
    try {
      const { patch, next } = await store.diffPage(from, to, {
        maxBytes: MAX_PAGE_SIZE,
        after,
        first: from || after ? undefined : await getGameLists(store, to),
      });
      return { patch: JSON.parse(patch) as Operation[], next };
    } catch (e) {
      // Another tab of the same browser synced
      if (e instanceof ConcurrentModificationError) throw gone(accountId);
      throw e;
    }
  }
}

/** For sending these before everything else, so that the client can tell how much of a download is left */
const getGameLists = async (store: ProllyTreeStore, key: KeyString) => {
  try {
    const teams: any = await store.get(key, '/_teams/&order' as any);
    return Object.keys(teams)
      .slice(0, MAX_GAME_LISTS)
      .map((id) => `/_teams/$${id}/_games/&order` as any);
  } catch (e) {
    if (e instanceof BlobNotFoundError) return []; // There are no teams
    throw e;
  }
};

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
