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
type Json = any;

const isObject = (value: Json) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const getKey = (id: string | number) =>
  (typeof id === 'number' ? '#' : '$') + id;

/** The same value always has to be the same text, whatever order its keys were added in. */
const toSortedJson = (value: Json): string =>
  JSON.stringify(value, (_key, v) =>
    isObject(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))
        )
      : v
  );

/** The list inside each item of a list, if that's stored in its own way too */
const INNER_LISTS: Record<string, string> = {
  teams: 'games',
  games: 'plateAppearances',
};

/** Converts one of an account's lists. `name` is e.g. "teams" or "games". */
export const listToStored = (name: string, items: Json[]): Json => {
  if (items.length === 0) return [];
  if (name === 'plateAppearances') {
    const result: Json = { '&order': {} };
    items.forEach((item, i) => {
      result[getKey(item.id)] = toSortedJson(item);
      result['&order'][item.id] = i;
    });
    return result;
  }

  const inner = INNER_LISTS[name];
  if (!inner) return _toRFC6902(items);
  const result: Json = _toRFC6902(
    items.map((item) => ({ ...item, [inner]: [] }))
  );
  for (const item of items) {
    result[getKey(item.id)]['_' + inner] = listToStored(inner, item[inner]);
  }
  return result;
};

const listFromStored = (name: string, stored: Json): Json[] => {
  if (Array.isArray(stored)) return [];
  if (name === 'plateAppearances') {
    const order = stored['&order'] ?? {};
    return Object.keys(stored)
      .filter((key) => key !== '&order')
      .map((key) => JSON.parse(stored[key]))
      .sort((a, b) => order[a.id] - order[b.id]);
  }

  const inner = INNER_LISTS[name];
  const shells: Json = {};
  for (const [key, item] of Object.entries<Json>(stored)) {
    shells[key] = key === '&order' ? item : { ...item, ['_' + inner]: [] };
  }
  const items = _fromRFC6902(shells) as Json[];
  for (const item of items) {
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
