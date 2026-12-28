import SharedLib, { type TopLevelClient } from 'shared-lib';
import jsonpatch, { type Operation } from 'fast-json-patch';
import { ProllyTreeStore } from 'prolly-tree-store';
import { IndexedDbStorageAdapter } from 'prolly-tree-store/indexeddb';
import {
  IndexedDBStorage,
  migrateAndValidate,
  type ApplicationState,
  type DbState,
  type StateStorage,
} from './state-storage';
import {
  getChangedParts,
  getChangesFromPatch,
  simplifyChanges,
  type Change,
  type Changes,
} from './state-changes';
import { LsMigrationError } from './state-errors';

const { _toRFC6902 } = SharedLib.objectMerge;
const { applyStoredPatch, toStored, fromStored, listToStored } =
  SharedLib.storedFormat;
const TLSchemas = SharedLib.schemaValidation.TLSchemas;

const DATABASE = 'softball-scorer-prolly-db';
const CHUNK_SIZE = 8 * 1024;
// Saving is cheap here, this is just so that typing or a burst of taps doesn't save each time
const SAVE_DELAY_MS = 150;
// With more than this (e.g. after uploading an import), saving everything is faster. That takes about 1 second for 10 MB.
const MAX_CHANGES = 100;
const MAX_CHANGES_SIZE = 500 * 1024;

type Slot = 'a' | 'b';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const isLarge = (state: TopLevelClient, allChanges: Change[]) => {
  const changes = simplifyChanges(allChanges);
  return (
    changes.length > MAX_CHANGES ||
    JSON.stringify(getChangedParts(state, changes)).length > MAX_CHANGES_SIZE
  );
};
const escapeKey = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');
const letPageRespond = () => SharedLib.commonUtils.sleep(0);
const toPlainJson = (value: Json): Json => JSON.parse(JSON.stringify(value));

/**
 * Saves only what changed, so it takes about as long for a huge account as for a small one.
 *
 * The local and ancestor states are kept as two separate documents. That takes twice the space of letting them share what
 * they have in common (sharedChunks), but it's just as fast, and old data is deleted right away instead of by `gc`.
 *
 * The two can't be written at the same time, and an ancestor that has something the local state doesn't means "the user deleted this". So:
 * - Changes are written to the local state first. If we only get to see half of a save, it's then either something that looks
 *   new, or something that's already deleted.
 * - Replacing everything is done in the slot that's not in use. Switching to that slot is a single write.
 */
export class ProllyTreeStorage implements StateStorage {
  // For the application state, and to remember which slot is in use
  private readonly classic: IndexedDBStorage;
  private store!: ProllyTreeStore;
  private isOpen = false;

  private pending?: DbState;
  // Undefined means that everything might have changed
  private pendingChanges?: Changes = { local: [], ancestor: [] };
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFlush: Promise<void> = Promise.resolve();
  // Identifies what's in storage as of our last load or save
  private knownVersion?: string;
  // The ancestor that we loaded or saved then
  private knownAncestor?: TopLevelClient;

  constructor(classic = new IndexedDBStorage()) {
    this.classic = classic;
  }

  async initialize(): Promise<void> {
    await this.classic.open();
    this.openStore();
    if (!(await this.getSlot())) {
      // First time using this kind of storage
      const state = await this.classic.loadClassicState();
      if (state) {
        await this.replaceEverything(state);
        await this.classic.clearClassicState();
        this.knownVersion = undefined; // The app hasn't seen this state yet
      }
    }
  }

  /** Whether this has the saved state, as opposed to the classic storage */
  async isInUse(): Promise<boolean> {
    return !!(await this.getSlot());
  }

  private openStore(): void {
    this.store = new ProllyTreeStore({
      adapter: new IndexedDbStorageAdapter({ database: DATABASE }),
      initialState: {
        overheadLatency: 0,
        perKbLatency: 0,
        chunkSize: CHUNK_SIZE,
        calibratedAt: new Date().toISOString(),
        detectedBackend: 'indexeddb',
      },
    });
    this.isOpen = true;
  }

  /** For switching back to the classic storage: what's stored here, or undefined if this isn't being used. */
  static async loadFrom(
    classic: IndexedDBStorage
  ): Promise<DbState | undefined> {
    const storage = new ProllyTreeStorage(classic);
    if (!(await storage.getSlot())) return undefined;
    storage.openStore();
    return await storage.getDbState();
  }

  // =============== | SAVING | ===================

  saveDbState(
    local: TopLevelClient,
    ancestor: TopLevelClient,
    changes?: Changes
  ): void {
    // Nothing has been loaded yet, so this can't be allowed to replace what's stored
    if (!this.isOpen) return;

    this.pending = { local, ancestor };
    if (!changes || !this.pendingChanges) {
      this.pendingChanges = undefined;
    } else {
      this.pendingChanges.local.push(...changes.local);
      this.pendingChanges.ancestor.push(...changes.ancestor);
    }

    if (document.hidden) {
      void this.flush();
    } else if (this.saveTimer === null) {
      this.saveTimer = setTimeout(() => void this.flush(), SAVE_DELAY_MS);
    }
  }

  flush(): Promise<void> {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    // One at a time, and in order
    this.lastFlush = this.lastFlush.then(() => this.save());
    return this.lastFlush;
  }

  private async save(): Promise<void> {
    if (!this.pending) return;
    const state = this.pending;
    const changes = this.pendingChanges;
    this.pending = undefined;
    this.pendingChanges = { local: [], ancestor: [] };

    try {
      const slot = await this.getSlot();
      if (changes && slot) {
        try {
          const isUpToDate =
            (await this.getVersion(slot)) === this.knownVersion;
          // Not if another tab saved something, because that would be lost
          if (
            isUpToDate &&
            (isLarge(state.local, changes.local) ||
              isLarge(state.ancestor, changes.ancestor))
          ) {
            await this.replaceEverything(state);
            return;
          }
          await this.saveChanges(slot, 'local', state.local, changes.local);
          await this.saveChanges(
            slot,
            'ancestor',
            state.ancestor,
            changes.ancestor
          );
          // If another tab saved something, leave it to be found by the next load
          this.knownVersion = isUpToDate
            ? await this.getVersion(slot)
            : undefined;
          this.knownAncestor = state.ancestor;
          return;
        } catch (e) {
          // e.g. another tab deleted what we're changing
          console.warn('[PROLLY] Saving everything instead of changes:', e);
        }
      }
      await this.replaceEverything(state);
    } catch (e) {
      console.error('[PROLLY] Write failed:', e);
      this.knownAncestor = undefined;
      // Whatever we save next has to include this
      this.pending ??= state;
      this.pendingChanges = undefined;
    }
  }

  private async replaceEverything(state: DbState): Promise<void> {
    const slot: Slot = (await this.getSlot()) === 'a' ? 'b' : 'a';
    for (const name of ['local', 'ancestor'] as const) {
      SharedLib.schemaValidation.validateSchema(state[name], TLSchemas.CLIENT);
      await this.store.put(
        this.key(slot, name),
        toStored(toPlainJson(state[name]))
      );
    }
    this.knownVersion = await this.getVersion(slot);
    this.knownAncestor = state.ancestor;
    await this.classic.setMeta('PROLLY_SLOT', slot);
  }

  /** Makes the stored state the same as the given one, but only looks at the changed parts of either. */
  private async saveChanges(
    slot: Slot,
    name: keyof DbState,
    state: TopLevelClient,
    allChanges: Change[]
  ): Promise<void> {
    const changes = simplifyChanges(allChanges);
    if (changes.length === 0) return;
    SharedLib.schemaValidation.validateSchema(
      getChangedParts(state, changes),
      TLSchemas.CLIENT
    );

    const key = this.key(slot, name);
    const patch: Operation[] = [];
    const visited = new Set<string>();

    /** Update what's stored at `pointer`. Undefined means there should be nothing there. */
    const update = async (pointer: string, value: Json) => {
      if (visited.has(pointer)) return;
      visited.add(pointer);
      const stored = await this.read(key, pointer);
      if (value === undefined) {
        if (stored !== undefined) patch.push({ op: 'remove', path: pointer });
        return;
      }
      const isContainer = (v: Json) =>
        v !== null && typeof v === 'object' && !Array.isArray(v);
      if (stored === undefined) {
        patch.push({ op: 'add', path: pointer, value });
      } else if (isContainer(stored) && isContainer(value)) {
        for (const op of jsonpatch.compare(stored, value)) {
          patch.push({ ...op, path: pointer + op.path } as Operation);
        }
      } else if (JSON.stringify(stored) !== JSON.stringify(value)) {
        patch.push({ op: 'replace', path: pointer, value });
      }
    };

    for (const change of changes) {
      let container: Json = state;
      let pointer = '';
      for (let i = 0; i < change.length; i += 2) {
        const value = container[change[i]];
        pointer += '/_' + escapeKey(String(change[i]));
        if (!Array.isArray(value)) {
          await update(pointer, _toRFC6902(toPlainJson(value ?? null)));
          break;
        }

        // An empty list is stored differently from one with something in it
        const storedOrder = await this.read(key, pointer + '/&order');
        if (value.length === 0 || storedOrder === undefined) {
          await update(
            pointer,
            listToStored(String(change[i]), toPlainJson(value))
          );
          break;
        }

        // The order of the whole list, and only that
        const { '&order': order } = _toRFC6902(
          value.map((item) => ({ id: item.id }))
        );
        await update(pointer + '/&order', order);

        const id = change[i + 1];
        if (id === undefined) break;
        const item = value.find((v) => v.id === id);
        pointer +=
          (typeof id === 'number' ? '/#' : '/$') + escapeKey(String(id));
        const isStored = Object.prototype.hasOwnProperty.call(storedOrder, id);
        if (item === undefined || i + 2 >= change.length || !isStored) {
          await update(
            pointer,
            item &&
              listToStored(String(change[i]), [toPlainJson(item)])[
                (typeof id === 'number' ? '#' : '$') + id
              ]
          );
          break;
        }
        container = item;
      }
    }

    if (patch.length > 0) {
      await this.store.patch(key, JSON.stringify(patch) as Json);
    }
  }

  // =============== | LOADING | ===================

  /** Returns undefined if there's nothing stored, or nothing that we didn't load or save ourselves. */
  async getDbState(): Promise<DbState | undefined> {
    if (!this.isOpen) return undefined;

    // Otherwise we'd return, and the caller would go back to, a state without the latest edits
    await this.flush();

    const slot = await this.getSlot();
    if (!slot) return undefined;
    const version = await this.getVersion(slot);
    if (version === this.knownVersion) return undefined;

    try {
      // They're nearly the same, so only read one of them and apply the differences to that
      const local = await this.store.get(this.key(slot, 'local'));
      const hasSynced = await this.hasSynced(slot);
      const differences: Operation[] = hasSynced
        ? JSON.parse(
            await this.store.diff(
              this.key(slot, 'local'),
              this.key(slot, 'ancestor')
            )
          )
        : [];
      const emptyAncestor = hasSynced
        ? undefined
        : await this.store.get(this.key(slot, 'ancestor'));
      if ((await this.getVersion(slot)) !== version) {
        // Another tab saved something in the meantime, so these might not belong together
        return await this.getDbState();
      }
      await letPageRespond();
      const state = emptyAncestor
        ? this.toUnsyncedState(local, emptyAncestor)
        : await this.toState(local, differences);
      if ((local as Json)._metadata._version === state.local.metadata.version) {
        this.knownVersion = version;
        this.knownAncestor = state.ancestor;
      } else {
        // It was upgraded, which can change anything
        await this.replaceEverything(state);
      }
      return state;
    } catch (e) {
      if ((await this.getVersion(slot)) !== version) {
        // Another tab deleted what we were reading, because it saved something newer
        return await this.getDbState();
      }
      console.warn(e);
      throw new LsMigrationError('Bad data in prolly tree storage');
    }
  }

  /** The result's two states share what they have in common. Finding out what's different (e.g. to sync) is fast that way. */
  private async toState(
    storedLocal: Json,
    differences: Operation[]
  ): Promise<DbState> {
    const local: TopLevelClient = fromStored(storedLocal);
    await letPageRespond();
    if (local.metadata.version !== SharedLib.schemaMigration.CURRENT_VERSION) {
      const ancestor = await applyStoredPatch(local, differences);
      const state = { local, ancestor: toPlainJson(ancestor) };
      migrateAndValidate(state.local);
      migrateAndValidate(state.ancestor);
      return state;
    }

    SharedLib.schemaValidation.validateSchema(local, TLSchemas.CLIENT);
    await letPageRespond();
    const ancestor = await applyStoredPatch(local, differences);
    if (ancestor !== local) {
      const changes = getChangesFromPatch(differences);
      SharedLib.schemaValidation.validateSchema(
        changes ? getChangedParts(ancestor, changes) : ancestor,
        TLSchemas.CLIENT
      );
    }
    return { local, ancestor };
  }

  /** If there's an account that's not just what the app starts with */
  private async hasSynced(slot: Slot): Promise<boolean> {
    const key = this.key(slot, 'ancestor');
    const orders = await Promise.all(
      ['teams', 'players', 'optimizations'].map((name) =>
        this.read(key, `/_${name}/&order`)
      )
    );
    return orders.some((order) => order !== undefined);
  }

  /** Everything is different here (e.g. without an account), so finding the differences would only take longer */
  private toUnsyncedState(storedLocal: Json, storedAncestor: Json): DbState {
    const state = {
      local: fromStored(storedLocal) as TopLevelClient,
      ancestor: fromStored(storedAncestor) as TopLevelClient,
    };
    migrateAndValidate(state.local);
    migrateAndValidate(state.ancestor);
    return state;
  }

  async getAncestorHash(ancestor: TopLevelClient): Promise<string | null> {
    if (!this.isOpen) return null;
    await this.flush();
    const slot = await this.getSlot();
    if (!slot || !this.knownVersion || this.knownAncestor !== ancestor) {
      return null;
    }
    // Get the hash before the version, so that it can't be of something newer
    const hash = await this.store.getRootHash(this.key(slot, 'ancestor'));
    return (await this.getVersion(slot)) === this.knownVersion ? hash : null;
  }

  // =============== | HELPERS | ===================

  private key(slot: Slot, name: keyof DbState): Json {
    return `state/${slot}-${name}`;
  }

  private getSlot(): Promise<Slot | undefined> {
    return this.classic.getMeta('PROLLY_SLOT') as Promise<Slot | undefined>;
  }

  private async getVersion(slot: Slot): Promise<string> {
    const ancestor = await this.store.getRootHash(this.key(slot, 'ancestor'));
    const local = await this.store.getRootHash(this.key(slot, 'local'));
    return `${slot}:${local}:${ancestor}`;
  }

  private async read(key: Json, pointer: string): Promise<Json> {
    try {
      return await this.store.get(key, pointer as Json);
    } catch (e) {
      if ((e as Error)?.name === 'BlobNotFoundError') return undefined;
      throw e;
    }
  }

  // =============== | EVERYTHING ELSE | ===================

  saveApplicationState(
    online: boolean,
    sessionValid: boolean,
    activeUser: string | null
  ): void {
    this.classic.saveApplicationState(online, sessionValid, activeUser);
  }

  getApplicationState(): Promise<ApplicationState | null> {
    return this.classic.getApplicationState();
  }

  clearStorage(): void {
    this.pending = undefined;
    this.pendingChanges = { local: [], ancestor: [] };
    this.knownVersion = undefined;
    this.knownAncestor = undefined;
    // After any save that's still running, or that would bring the state back. What's in the slot is replaced later.
    this.lastFlush = this.lastFlush
      .then(() => this.classic.clearAll())
      .catch((e) => console.error('[PROLLY] clear failed:', e));
  }
}
