import type { TopLevelClient } from 'shared-lib';

/**
 * The part of the state that was changed, added or removed, e.g. `['teams', teamId, 'games', gameId]` or `['account']`.
 *
 * One that ends with the name of a list, e.g. `['teams']`, means only the order of that list changed.
 */
export type Change = (string | number)[];

/** What changed in each of the two saved states since they were last saved */
export interface Changes {
  local: Change[];
  ancestor: Change[];
}

// The lists that are worth looking inside of. A change to anything deeper is a change to the whole item.
const LISTS: Record<string, string[]> = {
  '': ['teams', 'players', 'optimizations'],
  teams: ['games'],
};

/**
 * Finds out what a patch made by objectMerge.diff changes. Returns undefined if that might be everything.
 */
export function getChangesFromPatch(
  patch: { path: string }[]
): Change[] | undefined {
  const changes = new Map<string, Change>();
  for (const { path } of patch) {
    // e.g. /_teams/$abc/_games/$def/_opponent
    const segments = path
      .split('/')
      .slice(1)
      .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    const change: Change = [];
    let list = '';
    for (let i = 0; i < segments.length; i += 2) {
      const name = segments[i].substring(1);
      if (!LISTS[list]?.includes(name)) {
        if (i === 0) change.push(name);
        break;
      }
      change.push(name);
      list = name;

      const item = segments[i + 1];
      if (item === undefined) {
        // The whole list was replaced
        if (i === 0) return undefined;
        change.pop();
        break;
      } else if (item === '&order') {
        break;
      }
      change.push(
        item[0] === '#' ? parseFloat(item.substring(1)) : item.substring(1)
      );
    }
    if (change.length === 0) return undefined;
    changes.set(JSON.stringify(change), change);
  }
  return Array.from(changes.values());
}

/** Drops changes that are repeated, or part of another one */
export function simplifyChanges(changes: Change[]): Change[] {
  const unique = new Map(changes.map((c) => [JSON.stringify(c), c]));
  return Array.from(unique.values()).filter((change) => {
    for (let length = 2; length < change.length; length += 2) {
      if (unique.has(JSON.stringify(change.slice(0, length)))) return false;
    }
    return true;
  });
}

/**
 * Returns a small state with only the changed items in it, which is much faster to validate than the real one.
 */
export function getChangedParts(
  state: TopLevelClient,
  changes: Change[]
): TopLevelClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pick = (container: any, list: string, relevant: Change[]) => {
    const parts = { ...container };
    for (const name of LISTS[list] ?? []) {
      const inList = relevant.filter((c) => c[0] === name && c.length > 1);
      const ids = new Map<string | number, Change[]>();
      for (const [, id, ...rest] of inList) {
        ids.set(id, [...(ids.get(id) ?? []), rest]);
      }
      parts[name] = container[name]
        .filter((item) => ids.has(item.id))
        .map((item) => {
          const inside = ids.get(item.id)!;
          return inside.some((c) => c.length === 0)
            ? item
            : pick(item, name, inside);
        });
    }
    return parts;
  };
  return pick(state, '', changes);
}
