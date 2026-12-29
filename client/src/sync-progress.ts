import type { Operation } from 'fast-json-patch';

export interface SyncProgress {
  direction: 'upload' | 'download';
  /** How much was sent or received so far */
  bytes: number;
  /** Not known for downloads */
  total?: number;
  /** From 0 to 1. An estimate for downloads, and undefined if we can't tell. */
  fraction?: number;
}

/** Smaller syncs are done before anyone could read it */
export const MIN_SIZE_TO_SHOW = 256 * 1024;

/** What a large sync is doing at the moment. Separate from the rest of the state, so that not everything renders each time. */
export class SyncProgressStore {
  private progress?: SyncProgress;
  private readonly listeners = new Set<() => void>();

  get = () => this.progress;

  set(progress: SyncProgress | undefined) {
    if (progress === this.progress) return;
    this.progress = progress;
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

/** Estimates how much of an account has been downloaded. The server sends the lists of games first, so we know how many to expect. */
export class DownloadEstimator {
  /** Size of everything so far */
  bytes = 0;
  private gameCount = 0;
  private readonly games = new Set<string>();

  add(patch: Operation[]) {
    this.bytes += JSON.stringify(patch).length;
    for (const operation of patch) {
      // e.g. /_teams/$abc/_games/$def/_opponent, or /_teams/$abc/_games/&order/def
      const [, list, , inner, game, id] = operation.path.split('/');
      if (list !== '_teams' || inner !== '_games' || !game) continue;
      if (operation.op !== 'add') continue;
      if (game !== '&order') this.games.add(game);
      else this.gameCount += id ? 1 : Object.keys(operation.value).length;
    }
  }

  /** From 0 to 1, or undefined if we can't tell */
  getFraction(): number | undefined {
    if (this.gameCount === 0) return undefined;
    return Math.min(this.games.size / this.gameCount, 1);
  }
}
