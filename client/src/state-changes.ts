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
 * Returns a deep copy of `state`, but faster: everything that's not in `changes` is taken from `base` instead of being copied.
 * objectMerge.diff skips the parts that two states share, so comparing the result to `base` is fast too.
 *
 * `base` must be the same as `state` except for `changes`, and like the result it must never be modified.
 */
export function copyWithChanges(
  state: TopLevelClient,
  base: TopLevelClient,
  changes: Change[]
): TopLevelClient {
  const copy = (value: unknown) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const copyItem = (
    item: any,
    baseItem: any,
    list: string,
    inside: Change[]
  ) => {
    const lists = LISTS[list] ?? [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result: any = {};
    for (const key of Object.keys(item)) {
      result[key] = lists.includes(key)
        ? copyList(
            item[key],
            baseItem[key],
            key,
            inside.filter((c) => c[0] === key)
          )
        : copy(item[key]);
    }
    return result;
  };

  // Which items there are, and their order, always comes from `items`
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const copyList = (
    items: any,
    baseItems: any,
    name: string,
    relevant: Change[]
  ) => {
    if (!Array.isArray(items) || !Array.isArray(baseItems)) return copy(items);
    const baseById = new Map(baseItems.map((item) => [item.id, item]));
    if (
      baseById.size !== baseItems.length ||
      new Set(items.map((item) => item.id)).size !== items.length
    ) {
      return copy(items); // Ids are repeated, so they don't tell us which item is which
    }

    const changesById = new Map<string | number, Change[]>();
    for (const [, id, ...rest] of relevant) {
      if (id === undefined) continue; // Only the order changed
      const inside = changesById.get(id);
      if (inside) inside.push(rest);
      else changesById.set(id, [rest]);
    }
    return items.map((item) => {
      const baseItem = baseById.get(item.id);
      const inside = changesById.get(item.id);
      if (!baseItem || inside?.some((c) => c.length === 0)) return copy(item);
      return inside ? copyItem(item, baseItem, name, inside) : baseItem;
    });
  };

  return copyItem(state, base, '', changes);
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
