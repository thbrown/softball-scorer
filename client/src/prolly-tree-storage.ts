import SharedLib, { type TopLevelClient } from 'shared-lib';
import jsonpatch, { type Operation } from 'fast-json-patch';
import type { ProllyTreeStore } from 'prolly-tree-store';
import {
  IndexedDBStorage,
  migrateAndValidate,
  type ApplicationState,
  type DbState,
  type StateStorage,
} from './state-storage';
import {
  getChangedParts,
  simplifyChanges,
  type Change,
  type Changes,
} from './state-changes';
import { LsMigrationError } from './state-errors';

const { _toRFC6902 } = SharedLib.objectMerge;
const { toStored, fromStored, listToStored } = SharedLib.storedFormat;
const TLSchemas = SharedLib.schemaValidation.TLSchemas;

const DATABASE = 'softball-scorer-prolly-db';
const CHUNK_SIZE = 8 * 1024;
// Saving is cheap here, this is just so that typing or a burst of taps doesn't save each time
const SAVE_DELAY_MS = 150;

type Slot = 'a' | 'b';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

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

  constructor(classic = new IndexedDBStorage()) {
    this.classic = classic;
  }

  async initialize(): Promise<void> {
    await this.classic.open();
    await this.openStore();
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

  private async openStore(): Promise<void> {
    // Only downloaded when it's used
    const [{ ProllyTreeStore }, { IndexedDbStorageAdapter }] =
      await Promise.all([
        import('prolly-tree-store'),
        import('prolly-tree-store/indexeddb'),
      ]);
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
    await storage.openStore();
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
          return;
        } catch (e) {
          // e.g. another tab deleted what we're changing
          console.warn('[PROLLY] Saving everything instead of changes:', e);
        }
      }
      await this.replaceEverything(state);
    } catch (e) {
      console.error('[PROLLY] Write failed:', e);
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
      // They're nearly the same, so only read one of them and apply the differences to a copy
      const local = await this.store.get(this.key(slot, 'local'));
      const differences = JSON.parse(
        await this.store.diff(
          this.key(slot, 'local'),
          this.key(slot, 'ancestor')
        )
      );
      if ((await this.getVersion(slot)) !== version) {
        // Another tab saved something in the meantime, so these might not belong together
        return await this.getDbState();
      }
      await letPageRespond();
      let state: DbState;
      if (differences.length === 0) {
        // Everything is synced. Copying the result is much faster than converting and validating the same thing twice.
        const converted = await this.toState(local);
        state = { local: converted, ancestor: toPlainJson(converted) };
      } else {
        const ancestor = structuredClone(local);
        await letPageRespond();
        state = {
          local: await this.toState(local),
          ancestor: await this.toState(
            jsonpatch.applyPatch(ancestor, differences).newDocument
          ),
        };
      }
      this.knownVersion = version;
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

  private async toState(stored: Json): Promise<TopLevelClient> {
    const state = fromStored(stored);
    await letPageRespond();
    migrateAndValidate(state);
    await letPageRespond();
    return state;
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
    // After any save that's still running, or that would bring the state back. What's in the slot is replaced later.
    this.lastFlush = this.lastFlush
      .then(() => this.classic.clearAll())
      .catch((e) => console.error('[PROLLY] clear failed:', e));
  }
}
