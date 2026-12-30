import jsonpatch, { type Operation } from 'fast-json-patch';
import { _fromRFC6902, _toRFC6902 } from './object-merge';

/**
 * How an account is stored in a prolly tree (see prolly-tree-store).
 *
 * This is the keyed form that objectMerge uses, where every field is a value of its own, with one exception: a plate appearance is a
 * single value. Accounts are mostly plate appearances, so this makes reading, writing and storing them much cheaper.
 *
 * Everything that stores accounts has to use the same format, because it determines the root hash.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

const isObject = (value: Json) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const getKey = (id: string | number) =>
  (typeof id === 'number' ? '#' : '$') + id;

/** The same value always has to be the same text, whatever order its keys were added in. */
export const toSortedJson = (value: Json): string =>
  JSON.stringify(value, (_key, v) =>
    isObject(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))
        )
      : v
  );

/** The lists where each item is stored as a single value */
export const SINGLE_VALUE_LISTS = ['plateAppearances'];

/** The list inside each item of a list, if that's stored in its own way too */
const INNER_LISTS: Record<string, string> = {
  teams: 'games',
  games: 'plateAppearances',
};

/** Converts one of an account's lists. `name` is e.g. "teams" or "games". */
export const listToStored = (name: string, items: Json[]): Json => {
  if (items.length === 0) return [];
  if (SINGLE_VALUE_LISTS.includes(name)) {
    const result: Json = { '&order': {} };
    items.forEach((item, i) => {
      result[getKey(item.id)] = toSortedJson(item);
      result['&order'][item.id] = i;
    });
    return result;
  }

  const inner = INNER_LISTS[name];
  if (!inner) return _toRFC6902(items);
  // The list inside is missing from an item that's only partly loaded (see loadParts)
  const result: Json = _toRFC6902(
    items.map((item) => (item[inner] ? { ...item, [inner]: [] } : item))
  );
  for (const item of items.filter((v) => v[inner])) {
    result[getKey(item.id)]['_' + inner] = listToStored(inner, item[inner]);
  }
  return result;
};

const listFromStored = (name: string, stored: Json): Json[] => {
  if (Array.isArray(stored)) return [];
  if (SINGLE_VALUE_LISTS.includes(name)) {
    const order = stored['&order'] ?? {};
    return Object.keys(stored)
      .filter((key) => key !== '&order')
      .map((key) => JSON.parse(stored[key]))
      .sort((a, b) => order[a.id] - order[b.id]);
  }

  const inner = INNER_LISTS[name];
  if (!inner) return _fromRFC6902(stored) as Json[];
  const shells: Json = {};
  for (const [key, item] of Object.entries<Json>(stored)) {
    shells[key] = item['_' + inner] ? { ...item, ['_' + inner]: [] } : item;
  }
  const items = _fromRFC6902(shells) as Json[];
  for (const item of items.filter((v) => v[inner])) {
    item[inner] = listFromStored(inner, stored[getKey(item.id)]['_' + inner]);
  }
  return items;
};

export const toStored = (account: Json): Json => ({
  ...(_toRFC6902({ ...account, teams: [] }) as Json),
  _teams: listToStored('teams', account.teams),
});

export const fromStored = (stored: Json): Json => ({
  ...(_fromRFC6902({ ...stored, _teams: [] }) as Json),
  teams: listFromStored('teams', stored._teams),
});

// =============== | WORKING WITH PARTS OF AN ACCOUNT | ===================

/**
 * The lists that can be loaded one item at a time, by the name of the list that they're inside of. Anything deeper (e.g. a plate
 * appearance) is loaded along with the whole item (e.g. its game).
 */
export const LISTS: Record<string, string[]> = {
  '': ['teams', 'players', 'optimizations'],
  teams: ['games'],
};

/** What a patch touches in the account itself, or in a team. Keys are as stored, e.g. "_name" and "$abc". */
interface TouchedItem {
  /** Load all of it */
  whole: boolean;
  fields: Set<string>;
  lists: Map<string, TouchedList>;
}

interface TouchedList {
  whole: boolean;
  items: Map<string, TouchedItem>;
}

export const escape = (key: string) =>
  key.replace(/~/g, '~0').replace(/\//g, '~1');
export const unescape = (key: string) =>
  key.replace(/~1/g, '/').replace(/~0/g, '~');

const newItem = (): TouchedItem => ({
  whole: false,
  fields: new Set(),
  lists: new Map(),
});

const getOrAdd = <K, V>(map: Map<K, V>, key: K, create: () => V): V => {
  if (!map.has(key)) map.set(key, create());
  return map.get(key)!;
};

const getTouched = (patch: Operation[], withRemoved = false): TouchedItem => {
  const account = newItem();
  for (const { op, path } of patch) {
    // e.g. /_teams/$abc/_games/$def/_opponent
    const segments = path.split('/').slice(1).map(unescape);
    let item = account;
    let listName = '';
    for (let i = 0; ; i += 2) {
      const name = segments[i].substring(1);
      if (!LISTS[listName]) {
        item.whole = true;
        break;
      }
      if (!LISTS[listName].includes(name)) {
        item.fields.add(segments[i]);
        break;
      }
      const list = getOrAdd(item.lists, segments[i], () => ({
        whole: false,
        items: new Map(),
      }));
      const key = segments[i + 1];
      if (key === undefined) list.whole = true;
      if (key === undefined || key === '&order') break;
      item = getOrAdd(list.items, key, newItem);
      listName = name;
      if (i + 2 >= segments.length) {
        // The item itself. Usually it doesn't matter what's in it if it's removed.
        if (op !== 'remove' || withRemoved) item.whole = true;
        break;
      }
    }
  }
  return account;
};

/** Returns what's stored at a pointer, or undefined if there's nothing */
export type ReadStored = (pointer: string) => Promise<Json>;

/**
 * Loads only the parts of an account that a patch touches, in the stored format.
 *
 * The lists that those are in are complete, except that the items that weren't touched are empty objects. So changes to the order, or
 * to things that don't exist (anymore), have the same effect that they'd have on the whole account. (Their keys always start with "$",
 * because the order doesn't say what kind of id it is.)
 *
 * @param withRemoved Also load what's in the items that the patch removes
 */
export const loadParts = async (
  patch: Operation[],
  read: ReadStored,
  withRemoved = false
): Promise<Json> => {
  const loadItem = async (
    item: TouchedItem,
    pointer: string
  ): Promise<Json> => {
    if (item.whole) return await read(pointer);
    const result: Json = {};
    await Promise.all([
      ...[...item.fields].map(async (key) => {
        result[key] = await read(`${pointer}/${escape(key)}`);
      }),
      ...[...item.lists].map(async ([key, list]) => {
        result[key] = await loadList(list, `${pointer}/${key}`);
      }),
    ]);
    for (const key of Object.keys(result)) {
      if (result[key] === undefined) delete result[key];
    }
    return result;
  };

  const loadList = async (list: TouchedList, pointer: string) => {
    if (list.whole) return await read(pointer);
    // Each read can take a while, so don't wait for the order to find out which items exist
    const [order, ...items] = await Promise.all([
      read(`${pointer}/&order`),
      ...[...list.items].map(async ([key, item]) => ({
        key,
        value: await loadItem(item, `${pointer}/${escape(key)}`),
      })),
    ]);
    if (!order) return await read(pointer); // An empty list doesn't have an order
    const result: Json = { '&order': order };
    for (const id of Object.keys(order)) result['$' + id] = {};
    for (const { key, value } of items) {
      const id = key.substring(1);
      if (order[id] === undefined || value === undefined) continue;
      delete result['$' + id];
      result[key] = value;
    }
    return result;
  };

  return await loadItem(getTouched(patch, withRemoved), '');
};

export const partsToStored = (parts: Json): Json =>
  Object.fromEntries(
    Object.entries<Json>(parts).map(([name, value]) => [
      '_' + name,
      LISTS[''].includes(name)
        ? listToStored(name, value)
        : _toRFC6902(value ?? null),
    ])
  );

export const partsFromStored = (stored: Json): Json =>
  Object.fromEntries(
    Object.entries<Json>(stored).map(([key, value]) => {
      const name = key.substring(1);
      return [
        name,
        LISTS[''].includes(name)
          ? listFromStored(name, value)
          : _fromRFC6902(value),
      ];
    })
  );

/** For reading parts of an account in memory as if it was stored */
export const createReader = (account: Json): ReadStored => {
  const indexes = new Map<Json[], Map<string, Json>>();
  return async (pointer) => {
    const segments = pointer.split('/').slice(1).map(unescape);
    let value = account;
    for (let i = 0; ; i += 2) {
      const name = segments[i].substring(1);
      const key = segments[i + 1];
      value = value[name];
      if (value === undefined) return undefined;
      if (key === undefined) {
        return partsToStored({ [name]: value })['_' + name];
      }
      const list: Json[] = value;
      if (key === '&order') {
        return list.length === 0
          ? undefined
          : Object.fromEntries(list.map((item, index) => [item.id, index]));
      }
      value = getOrAdd(
        indexes,
        list,
        () => new Map(list.map((item) => [getKey(item.id), item]))
      ).get(key);
      if (value === undefined) return undefined;
      if (i + 2 >= segments.length) return listToStored(name, [value])[key];
    }
  };
};

/**
 * Applies a patch for the stored format to an account that isn't in that format. The result shares everything that didn't change with the
 * original, which is not modified. Use null if the patch is for creating the whole account.
 */
export const applyStoredPatch = async <T>(
  account: T | null,
  patch: Operation[]
): Promise<T> => {
  if (account === null) {
    return fromStored(jsonpatch.applyPatch({}, patch).newDocument);
  }
  if (patch.length === 0) return account;
  const touched = getTouched(patch);
  const stored = jsonpatch.applyPatch(
    await loadParts(patch, createReader(account)),
    structuredClone(patch) // Values can be added to by later operations
  ).newDocument;

  const mergeItem = (old: Json, item: TouchedItem, newStored: Json): Json => {
    const result = { ...old };
    for (const key of item.fields) {
      if (newStored[key] === undefined) delete result[key.substring(1)];
      else result[key.substring(1)] = _fromRFC6902(newStored[key]);
    }
    for (const [key, list] of item.lists) {
      const name = key.substring(1);
      if (newStored[key] === undefined) delete result[name];
      else result[name] = mergeList(name, old[name], list, newStored[key]);
    }
    return result;
  };

  const mergeList = (
    name: string,
    oldItems: Json[] | undefined,
    list: TouchedList,
    newStored: Json
  ): Json[] => {
    if (list.whole || !oldItems) return listFromStored(name, newStored);
    if (Array.isArray(newStored)) return [];
    const { '&order': order, ...items } = newStored;
    const oldById = new Map(oldItems.map((v) => [String(v.id), v]));
    return Object.keys(items)
      .map((key) => {
        const old = oldById.get(key.substring(1));
        const item = list.items.get(key);
        if (old && !item) return old;
        return old && !item!.whole
          ? mergeItem(old, item!, items[key])
          : listFromStored(name, { [key]: items[key], '&order': {} })[0];
      })
      .sort((a, b) => order[a.id] - order[b.id]);
  };

  return mergeItem(account, touched, stored);
};
