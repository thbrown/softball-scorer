import { openDB, type IDBPDatabase } from 'idb';
import SharedLib, { type TopLevelClient } from 'shared-lib';
import { LsMigrationError, LsSchemaVersionError } from './state-errors';
import type { Changes } from './state-changes';

const CURRENT_LS_SCHEMA_VERSION = '7';
const SCHEMA_VERSION = 'SCHEMA_VERSION';
const LOCAL_DB_STATE = 'LOCAL_DB_STATE';
const ANCESTOR_DB_STATE = 'ANCESTOR_DB_STATE';
const APPLICATION_STATE = 'APPLICATION_STATE';
const PROLLY_SLOT = 'PROLLY_SLOT';

const TLSchemas = SharedLib.schemaValidation.TLSchemas;

export interface ApplicationState {
  online: boolean;
  sessionValid: boolean;
  activeUser: string | null;
}

export interface DbState {
  local: TopLevelClient;
  ancestor: TopLevelClient;
}

export interface StateStorage {
  initialize(): Promise<void>;
  // `changes` is what's different from the last time this was called. Leave it out if that's unknown.
  saveDbState(
    localState: TopLevelClient,
    ancestorState: TopLevelClient,
    changes?: Changes
  ): void;
  getDbState(): Promise<DbState | undefined>;
  saveApplicationState(
    online: boolean,
    sessionValid: boolean,
    activeUser: string | null
  ): void;
  getApplicationState(): Promise<ApplicationState | null>;
  clearStorage(): void;
  // Wait for any pending asynchronous writes to land (e.g., the deferred IDB flush).
  // Synchronous implementations may resolve immediately.
  flush(): Promise<void>;
  /**
   * The root hash of the saved ancestor, for syncing by comparing hashes (see tree-sync.ts). Null if what's saved isn't the given
   * ancestor, e.g. because another tab saved something. Only if this kind of storage has root hashes.
   */
  getAncestorHash?(ancestorState: TopLevelClient): Promise<string | null>;
}

export function migrateAndValidate(state: TopLevelClient): void {
  SharedLib.schemaMigration.updateSchema(null, state, 'client');
  SharedLib.schemaValidation.validateSchema(state, TLSchemas.CLIENT);
}

export class LocalStorageStorage implements StateStorage {
  async initialize(): Promise<void> {}

  saveDbState(localState: TopLevelClient, ancestorState: TopLevelClient): void {
    if (typeof Storage !== 'undefined') {
      SharedLib.schemaValidation.validateSchema(localState, TLSchemas.CLIENT);
      SharedLib.schemaValidation.validateSchema(
        ancestorState,
        TLSchemas.CLIENT
      );

      localStorage.setItem(SCHEMA_VERSION, CURRENT_LS_SCHEMA_VERSION);
      localStorage.setItem(LOCAL_DB_STATE, JSON.stringify(localState));
      localStorage.setItem(ANCESTOR_DB_STATE, JSON.stringify(ancestorState));
    }
  }

  getDbState(): Promise<DbState | undefined> {
    if (typeof Storage !== 'undefined') {
      if (localStorage.getItem(SCHEMA_VERSION) !== CURRENT_LS_SCHEMA_VERSION) {
        console.warn(`Invalid localStorage data ${Object.keys(localStorage)}`);
        throw new LsSchemaVersionError(
          `Out of date or empty localstorage schema. Version was ${localStorage.getItem(
            SCHEMA_VERSION
          )} latest is ${CURRENT_LS_SCHEMA_VERSION}`
        );
      }

      try {
        const localDbStateStr = localStorage.getItem(LOCAL_DB_STATE);
        let localDbState: TopLevelClient | null = null;
        if (localDbStateStr) {
          localDbState = JSON.parse(localDbStateStr);
          if (localDbState) {
            migrateAndValidate(localDbState);
          }
        }

        const ancestorDbStateStr = localStorage.getItem(ANCESTOR_DB_STATE);
        let ancestorDbState: TopLevelClient | null = null;
        if (ancestorDbStateStr) {
          ancestorDbState = JSON.parse(ancestorDbStateStr);
          if (ancestorDbState) {
            migrateAndValidate(ancestorDbState);
          }
        }

        if (localDbState && ancestorDbState) {
          return Promise.resolve({
            local: localDbState,
            ancestor: ancestorDbState,
          });
        }
      } catch (e) {
        console.warn(e);
        throw new LsMigrationError('Bad data in local storage');
      }
    }
    return Promise.resolve(undefined);
  }

  saveApplicationState(
    online: boolean,
    sessionValid: boolean,
    activeUser: string | null
  ): void {
    if (typeof Storage !== 'undefined') {
      localStorage.setItem(SCHEMA_VERSION, CURRENT_LS_SCHEMA_VERSION);
      const applicationState: ApplicationState = {
        online: online,
        sessionValid: sessionValid,
        activeUser: activeUser,
      };
      localStorage.setItem(
        APPLICATION_STATE,
        JSON.stringify(applicationState)
      );
    }
  }

  getApplicationState(): Promise<ApplicationState | null> {
    const appStateStr = localStorage.getItem(APPLICATION_STATE);
    return Promise.resolve(appStateStr ? JSON.parse(appStateStr) : null);
  }

  clearStorage(): void {
    // Not everything, because there are also settings in there
    localStorage.removeItem(SCHEMA_VERSION);
    localStorage.removeItem(LOCAL_DB_STATE);
    localStorage.removeItem(ANCESTOR_DB_STATE);
    localStorage.removeItem(APPLICATION_STATE);
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }
}

export class InMemoryStorage implements StateStorage {
  private localState?: TopLevelClient;
  private ancestorState?: TopLevelClient;
  private online?: boolean;
  private sessionValid?: boolean;
  private activeUser?: string | null;

  async initialize(): Promise<void> {}

  saveDbState(localState: TopLevelClient, ancestorState: TopLevelClient): void {
    this.localState = localState;
    this.ancestorState = ancestorState;
  }

  getDbState(): Promise<DbState | undefined> {
    if (this.localState && this.ancestorState) {
      return Promise.resolve({
        local: this.localState,
        ancestor: this.ancestorState,
      });
    }
    return Promise.resolve(undefined);
  }

  saveApplicationState(
    online: boolean,
    sessionValid: boolean,
    activeUser: string | null
  ): void {
    this.online = online;
    this.sessionValid = sessionValid;
    this.activeUser = activeUser;
  }

  getApplicationState(): Promise<ApplicationState | null> {
    if (this.online !== undefined && this.sessionValid !== undefined) {
      return Promise.resolve({
        online: this.online,
        sessionValid: this.sessionValid,
        activeUser: this.activeUser ?? null,
      });
    }
    return Promise.resolve(null);
  }

  clearStorage(): void {
    this.localState = undefined;
    this.ancestorState = undefined;
    this.online = undefined;
    this.sessionValid = undefined;
    this.activeUser = undefined;
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }
}

const IDB_NAME = 'softball-scorer-db';
const IDB_VERSION = 1;

// Saving copies the whole state on the main thread, so wait for a pause in editing (but not forever).
// flush() saves right away, and is called when the page is hidden or closed.
const SAVE_DELAY_MS = 500;
const MAX_SAVE_DELAY_MS = 3000;

export class IndexedDBStorage implements StateStorage {
  private db: IDBPDatabase | null = null;

  private pendingLocal?: TopLevelClient;
  private pendingAncestor?: TopLevelClient;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private oldestUnsavedEdit = 0;
  private pendingFlush: Promise<void> = Promise.resolve();

  async initialize(): Promise<void> {
    await this.open();
    await this._migrateFromProllyTree();
    await this._migrateFromLocalStorage();
  }

  async open(): Promise<void> {
    this.db = await openDB(IDB_NAME, IDB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta');
        }
        if (!db.objectStoreNames.contains('state')) {
          db.createObjectStore('state');
        }
        if (!db.objectStoreNames.contains('appState')) {
          db.createObjectStore('appState');
        }
      },
    });
  }

  // The user may have turned the prolly tree storage off again
  private async _migrateFromProllyTree(): Promise<void> {
    if (!(await this.getMeta(PROLLY_SLOT))) return;
    const { ProllyTreeStorage } = await import('./prolly-tree-storage');
    const state = await ProllyTreeStorage.loadFrom(this);
    if (state) {
      await this._write(state.local, state.ancestor);
    }
    await this.db!.delete('meta', PROLLY_SLOT);
  }

  // =============== | FOR USE BY THE PROLLY TREE STORAGE | ===================

  async getMeta(key: string): Promise<unknown> {
    return await this.db!.get('meta', key);
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    await this.db!.put('meta', value, key);
  }

  async loadClassicState(): Promise<DbState | undefined> {
    await this._migrateFromLocalStorage();
    return await this.getDbState();
  }

  async clearClassicState(): Promise<void> {
    await this.db!.clear('state');
  }

  async clearAll(): Promise<void> {
    await Promise.all([
      this.db!.clear('meta'),
      this.db!.clear('state'),
      this.db!.clear('appState'),
    ]);
  }

  // ==========================================================================

  private async _migrateFromLocalStorage(): Promise<void> {
    const existing = await this.getDbState();
    if (existing) return;

    const ls = new LocalStorageStorage();
    let lsState;
    try {
      lsState = await ls.getDbState();
    } catch (e) {
      if (e instanceof LsSchemaVersionError) {
        // Stale LS schema — nothing to migrate, clear it so we don't re-hit this path
        console.warn('[IDB] Skipping migration, localStorage has stale schema:', e);
        ls.clearStorage();
        return;
      }
      if (e instanceof LsMigrationError) {
        // Corrupt LS data — surface to the caller so loadLocalState can reset and notify
        console.warn('[IDB] localStorage data is unreadable, aborting migration');
        throw e;
      }
      console.log('[IDB] Unexpected error reading localStorage:', e);
      return;
    }
    if (!lsState) return;

    try {
      this.saveDbState(lsState.local, lsState.ancestor);

      const appState = await ls.getApplicationState();
      if (appState) {
        this.saveApplicationState(
          appState.online,
          appState.sessionValid,
          appState.activeUser
        );
      }

      await this.flush();
      ls.clearStorage();
      console.log('[IDB] Migrated data from localStorage to IndexedDB');
    } catch (e) {
      console.warn('[IDB] Failed to migrate localStorage to IndexedDB:', e);
    }
  }

  saveDbState(localState: TopLevelClient, ancestorState: TopLevelClient): void {
    // Nothing has been loaded yet, so this can't be allowed to replace what's stored
    if (!this.db) return;

    this.pendingLocal = localState;
    this.pendingAncestor = ancestorState;

    if (document.hidden) {
      void this.flush();
      return;
    }

    const now = Date.now();
    if (this.saveTimer === null) {
      this.oldestUnsavedEdit = now;
    }
    this._cancelScheduledSave();
    const latest = this.oldestUnsavedEdit + MAX_SAVE_DELAY_MS;
    this.saveTimer = setTimeout(
      () => void this.flush(),
      Math.min(SAVE_DELAY_MS, Math.max(0, latest - now))
    );
  }

  flush(): Promise<void> {
    this._cancelScheduledSave();
    if (this.pendingLocal) {
      this.pendingFlush = this._flush();
    }
    return this.pendingFlush;
  }

  private _cancelScheduledSave(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  private async _flush(): Promise<void> {
    if (!this.pendingLocal || !this.pendingAncestor) return;
    const local = this.pendingLocal;
    const ancestor = this.pendingAncestor;
    this.pendingLocal = undefined;
    this.pendingAncestor = undefined;
    try {
      await this._write(local, ancestor);
    } catch (e) {
      console.error('[IDB] Write failed:', e);
    }
  }

  private async _write(
    local: TopLevelClient,
    ancestor: TopLevelClient
  ): Promise<void> {
    if (!this.db) return;
      SharedLib.schemaValidation.validateSchema(local, TLSchemas.CLIENT);
      SharedLib.schemaValidation.validateSchema(ancestor, TLSchemas.CLIENT);
      const tx = this.db.transaction(['meta', 'state'], 'readwrite');
      tx.objectStore('meta').put(CURRENT_LS_SCHEMA_VERSION, SCHEMA_VERSION);
      tx.objectStore('state').put(local, LOCAL_DB_STATE);
      tx.objectStore('state').put(ancestor, ANCESTOR_DB_STATE);
      await tx.done;
  }

  async getDbState(): Promise<DbState | undefined> {
    if (!this.db) return undefined;

    // Otherwise we'd return, and the caller would go back to, a state without the latest edits
    await this.flush();

    const tx = this.db.transaction(['meta', 'state'], 'readonly');
    const [version, localDbState, ancestorDbState] = await Promise.all([
      tx.objectStore('meta').get(SCHEMA_VERSION),
      tx.objectStore('state').get(LOCAL_DB_STATE),
      tx.objectStore('state').get(ANCESTOR_DB_STATE),
    ]);

    if (version === undefined) return undefined;
    if (version !== CURRENT_LS_SCHEMA_VERSION) {
      throw new LsSchemaVersionError(
        `Out of date IDB schema. Version was ${version} latest is ${CURRENT_LS_SCHEMA_VERSION}`
      );
    }

    if (!localDbState || !ancestorDbState) return undefined;

    try {
      migrateAndValidate(localDbState);
      migrateAndValidate(ancestorDbState);
      return { local: localDbState, ancestor: ancestorDbState };
    } catch (e) {
      console.warn(e);
      throw new LsMigrationError('Bad data in IndexedDB');
    }
  }

  saveApplicationState(
    online: boolean,
    sessionValid: boolean,
    activeUser: string | null
  ): void {
    if (!this.db) return;
    const appState: ApplicationState = { online, sessionValid, activeUser };
    this.db
      .put('appState', appState, APPLICATION_STATE)
      .catch((e) => console.error('[IDB] appState write failed:', e));
  }

  async getApplicationState(): Promise<ApplicationState | null> {
    if (!this.db) return null;
    return (await this.db.get('appState', APPLICATION_STATE)) ?? null;
  }

  clearStorage(): void {
    this.pendingLocal = undefined;
    this.pendingAncestor = undefined;
    this._cancelScheduledSave();
    if (!this.db) return;
    this.clearAll().catch((e) => console.error('[IDB] clear failed:', e));
  }
}

