import SharedLib, { type TopLevelClient } from 'shared-lib';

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

/**
 * Finds what's different between two versions of a state that share the parts that are the same (see GlobalState._edit). Those are
 * skipped, so this is fast no matter how large the state is. Returns undefined if it can't tell, i.e. anything may have changed.
 */
export function findChanges(
  before: TopLevelClient,
  after: TopLevelClient
): Change[] | undefined {
  const changes: Change[] = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const compareItems = (a: any, b: any, list: string, path: Change) => {
    const lists = LISTS[list] ?? [];
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[key] === b[key]) continue;
      if (lists.includes(key) && a[key] && b[key]) {
        compareLists(a[key], b[key], key, [...path, key]);
      } else {
        // At the top level each field is a change of its own. Everywhere else the whole item is.
        changes.push(list === '' ? [key] : path);
      }
    }
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const compareLists = (a: any[], b: any[], name: string, path: Change) => {
    const removed = new Map(a.map((item) => [item.id, item]));
    const idsAreUnique = removed.size === a.length;
    if (!idsAreUnique || new Set(b.map((item) => item.id)).size !== b.length) {
      throw new RepeatedIdError();
    }
    for (const item of b) {
      const old = removed.get(item.id);
      removed.delete(item.id);
      if (!old) changes.push([...path, item.id]);
      else if (old !== item) compareItems(old, item, name, [...path, item.id]);
    }
    for (const id of removed.keys()) changes.push([...path, id]);
    if (a.length === b.length && b.some((item, i) => item.id !== a[i].id)) {
      changes.push(path); // The order
    }
  };

  try {
    compareItems(before, after, '', []);
  } catch (e) {
    if (e instanceof RepeatedIdError) return undefined;
    throw e;
  }
  return changes;
}

class RepeatedIdError extends Error {}

/**
 * Returns what's left of `value` after converting it to JSON and back, i.e. without undefined fields. The server never sees those, so
 * having them would make our checksum different.
 *
 * Only looks at what's different from `known`, and returns the same objects where there's nothing to convert.
 */
export function toPlainJson<T>(value: T, known?: unknown): T {
  if (value === undefined || (typeof value === 'number' && !isFinite(value))) {
    return null as T;
  }
  if (value === known || value === null || typeof value !== 'object') {
    return value;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const old: any = known !== null && typeof known === 'object' ? known : {};
  if (Array.isArray(value)) {
    // Adding or removing something moves everything after it
    const knownItems = new Set(Array.isArray(known) ? known : []);
    const result = value.map((item, i) =>
      item !== undefined && knownItems.has(item)
        ? item
        : toPlainJson(item, old[i])
    );
    return result.some((item, i) => item !== value[i]) ? (result as T) : value;
  }
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .map(([key, v]) => [key, toPlainJson(v, old[key])] as const);
  const isSame =
    entries.length === Object.keys(value).length &&
    entries.every(([key, v]) => v === value[key as keyof T]);
  return isSame ? value : (Object.fromEntries(entries) as T);
}

/**
 * Returns `base` with some of the changes that lead to `state`: about `maxSize` characters of them, and at least one.
 * Doing this again with the result as the new `base` ends up at `state`.
 *
 * The result only has complete items in it, except that a team may be missing some of its games. It shares its parts with both
 * inputs, so none of them may be modified.
 */
export function takePage(
  base: TopLevelClient,
  state: TopLevelClient,
  maxSize: number
): TopLevelClient {
  let used = 0;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pickItems = (baseItem: any, item: any, list: string) => {
    const result = { ...item };
    for (const name of LISTS[list]) {
      result[name] = pickList(baseItem?.[name] ?? [], item[name] ?? [], name);
    }
    return result;
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pickList = (baseItems: any[], items: any[], name: string) => {
    const baseById = new Map(baseItems.map((item) => [item.id, item]));
    return items.flatMap((item) => {
      const baseItem = baseById.get(item.id);
      const isUnchanged =
        baseItem === item ||
        (baseItem && SharedLib.objectMerge.diff(baseItem, item).length === 0);
      if (isUnchanged) return [baseItem];

      const size = JSON.stringify(item).length;
      const isFull = used > 0 && used + size > maxSize;
      if (LISTS[name] && (isFull || size > maxSize) && used < maxSize) {
        return [pickItems(baseItem, item, name)];
      }
      if (isFull) return baseItem ? [baseItem] : [];
      used += size;
      return [item];
    });
  };

  // Games refer to players, and optimizations to both, so other devices should get to see them in that order
  const players = pickList(base.players, state.players, 'players');
  const teams = pickList(base.teams, state.teams, 'teams');
  const optimizations = pickList(
    base.optimizations,
    state.optimizations,
    'optimizations'
  );
  return { ...state, players, teams, optimizations };
}
