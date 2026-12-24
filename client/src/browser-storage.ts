import { IndexedDBStorage, type StateStorage } from './state-storage';
import { ProllyTreeStorage } from './prolly-tree-storage';

const SETTING = 'PROLLY_TREE_STORAGE';

/**
 * Whether to use the storage that only saves what changed. Off by default. Add `?prollyTreeStorage=on` to the url to turn it
 * on in this browser, or `=off` to go back. The saved state is moved over either way.
 */
export function isProllyTreeStorageEnabled(): boolean {
  try {
    const setting = new URLSearchParams(window.location.search).get(
      'prollyTreeStorage'
    );
    if (setting === 'on' || setting === 'off') {
      localStorage.setItem(SETTING, setting);
    }
    return localStorage.getItem(SETTING) === 'on';
  } catch {
    return false; // No access to localStorage
  }
}

export function createBrowserStorage(): StateStorage {
  return isProllyTreeStorageEnabled()
    ? new ProllyTreeStorage()
    : new IndexedDBStorage();
}
