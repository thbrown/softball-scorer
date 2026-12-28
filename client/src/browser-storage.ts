import { IndexedDBStorage, type StateStorage } from './state-storage';
import { ProllyTreeStorage } from './prolly-tree-storage';

const SETTING = 'PROLLY_TREE_STORAGE';

/**
 * Whether to use the storage that only saves what changed. On by default. Add `?prollyTreeStorage=off` to the url to turn it off
 * in this browser, or `=on` to turn it on again. The saved state is moved over either way.
 */
export function isProllyTreeStorageEnabled(): boolean {
  try {
    const setting = new URLSearchParams(window.location.search).get(
      'prollyTreeStorage'
    );
    if (setting === 'on' || setting === 'off') {
      localStorage.setItem(SETTING, setting);
    }
    return localStorage.getItem(SETTING) !== 'off';
  } catch {
    return true; // No access to localStorage
  }
}

export function createBrowserStorage(): StateStorage {
  return isProllyTreeStorageEnabled()
    ? new ProllyTreeStorage()
    : new IndexedDBStorage();
}

/**
 * Opens the storage, and returns the one to use from now on. That's a different one if the saved state couldn't be moved to the given
 * one, e.g. because there's not enough space. We try again the next time.
 */
export async function initializeStorage(
  storage: StateStorage
): Promise<StateStorage> {
  try {
    await storage.initialize();
    return storage;
  } catch (e) {
    if (!(storage instanceof ProllyTreeStorage) || (await storage.isInUse())) {
      throw e;
    }
    console.error('[PROLLY] Could not start using this storage:', e);
    const classic = new IndexedDBStorage();
    await classic.initialize();
    return classic;
  }
}
