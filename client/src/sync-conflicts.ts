import SharedLib, { type TopLevelClient } from 'shared-lib';
import type { Conflicts } from './tree-sync';

const { unescape } = SharedLib.storedFormat;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Item = any;

const getSegments = (pointer: string) =>
  pointer.split('/').slice(1).map(unescape);

const findItem = (list: Item[] | undefined, key: string): Item =>
  list?.find((item) => String(item.id) === key.substring(1));

/** Returns a state without the items at these pointers (see conflicts.ts) */
export const removeItems = (
  state: TopLevelClient,
  pointers: string[]
): TopLevelClient => {
  const remove = (container: Item, [field, key, ...rest]: string[]): Item => {
    const name = field.substring(1);
    const item = findItem(container[name], key);
    if (!item) return container;
    return {
      ...container,
      [name]:
        rest.length === 0
          ? container[name].filter((other) => other !== item)
          : container[name].map((other) =>
              other === item ? remove(item, rest) : other
            ),
    };
  };
  return pointers.reduce(
    (result, pointer) => remove(result, getSegments(pointer)),
    state
  );
};

/** e.g. "plateAppearances" -> "plate appearance" */
const toWords = (name: string) =>
  name.replace(/[A-Z]/g, (letter) => ' ' + letter.toLowerCase());
const toSingular = (name: string) => toWords(name).replace(/s$/, '');
const capitalize = (text: string) =>
  text.charAt(0).toUpperCase() + text.substring(1);

const isSame = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

const getIds = (list: Item[] = []): unknown[] =>
  list.map((item) => item?.id ?? item);

/** Whether the things that are in both lists have the same order */
const hasSameOrder = (a?: Item[], b?: Item[]) => {
  const inBoth = new Set(getIds(a).filter((id) => getIds(b).includes(id)));
  const pick = (list?: Item[]) => getIds(list).filter((id) => inBoth.has(id));
  return isSame(pick(a), pick(b));
};

/** Follows a pointer, and returns the innermost item, its description, and which field of it the pointer is to (if any) */
const resolve = (state: TopLevelClient, pointer: string) => {
  let item: Item = state;
  let listName = '';
  const segments = getSegments(pointer);
  let i = 0;
  while (/^[$#]/.test(segments[i + 1] ?? '')) {
    listName = segments[i].substring(1);
    item = item && findItem(item[listName], segments[i + 1]);
    i += 2;
  }
  const name =
    item?.name ??
    item?.opponent ??
    state.players.find((player) => player.id === item?.playerId)?.name;
  return {
    item,
    label: capitalize(toSingular(listName)) + (name ? ` "${name}"` : ''),
    field: segments[i]?.substring(1) as string | undefined,
    isOrder: segments[i + 1] === '&order',
  };
};

/** Something short that the user would recognize, or undefined */
const toText = (value: unknown) =>
  typeof value === 'string' && value !== '' ? `"${value}"` : undefined;

/**
 * Explains which changes weren't saved because someone else changed the same thing.
 *
 * @param before What the user's changes are based on
 * @param sent With the user's changes
 * @param after What's on the server now
 */
export const describeConflicts = (
  { rejected, restore }: Conflicts,
  before: TopLevelClient,
  sent: TopLevelClient,
  after: TopLevelClient
): string[] => {
  const describeField = (label: string, name: string, a: Item, b: Item) => {
    const theirs = toText(a?.[name]);
    const yours = toText(b?.[name]);
    const what = `${label && label + ': '}${toWords(name)}`;
    return theirs && yours
      ? `${what} is now ${theirs}. You had ${yours}.`
      : `${what} was changed by someone else too, so your change wasn't saved.`;
  };

  const messages = restore.map(
    (pointer) =>
      `${resolve(sent, pointer).label} was deleted by someone else, but you added to it, so it's back.`
  );
  for (const pointer of rejected) {
    const old = resolve(before, pointer);
    const { item: yours, field, isOrder } = resolve(sent, pointer);
    const { item: theirs, label } = resolve(after, pointer);
    if (isOrder) {
      const wasReordered = !hasSameOrder(old.item?.[field!], yours?.[field!]);
      if (!theirs || !wasReordered) continue; // The positions only changed because something was added or removed
      messages.push(
        `${label && label + ': '}the order of the ${toWords(field!)} was changed by someone else too, so yours wasn't saved.`
      );
    } else if (!theirs) {
      messages.push(
        `${old.label} was deleted by someone else, so your changes to it weren't saved.`
      );
    } else if (field) {
      messages.push(describeField(label, field, theirs, yours));
    } else if (!yours) {
      messages.push(
        `${label} wasn't deleted, because someone else changed it.`
      );
    } else {
      for (const name of Object.keys({ ...old.item, ...yours })) {
        const wasChanged = !isSame(yours[name], old.item?.[name]);
        if (wasChanged && !isSame(yours[name], theirs[name])) {
          messages.push(describeField(label, name, theirs, yours));
        }
      }
    }
  }
  return [...new Set(messages.map(capitalize))];
};
