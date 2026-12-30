import jsonpatch, { type Operation } from 'fast-json-patch';
import { getHash } from './common-utils';
import { _fromRFC6902, _toRFC6902 } from './object-merge';
import {
  createReader,
  loadParts,
  SINGLE_VALUE_LISTS,
  toSortedJson,
  unescape,
  type Json,
} from './stored-format';

/**
 * Finds out if a patch changes something that someone else changed too, since the version that the patch is based on.
 *
 * The one who makes the patch adds a hash of what each value was before (see addBases). The one who applies it compares those with the
 * current values (see rejectConflicts). None of this knows what's in an account, only how it's stored: as values that have a pointer.
 *
 * - What's new is always kept. If what it's in was deleted, that has to be restored.
 * - If someone else changed the same value first, theirs stays. A value is whatever is stored as one, see stored-format.ts.
 * - An item is only deleted if nothing in it changed.
 */

/** Hash of a value that the patch is based on, or null if there was nothing. There's more than one if we can't tell which it is. */
type Base = string | null | (string | null)[];
export type OperationWithBase = Operation & {
  /** It's on the first operation for each value. Missing means that there was nothing. */
  base?: Base;
};

export interface Resolution {
  /** What to apply */
  patch: Operation[];
  /** Pointers to what someone else had already changed (or deleted), or that can't be deleted because of that */
  rejected: string[];
  /** Pointers to deleted items that something was added to. Whoever made the patch still has them, and should add them again. */
  restore: string[];
}

/** All the operations that change the same value */
interface Unit {
  type: 'value' | 'item' | 'order';
  segments: string[];
  operations: OperationWithBase[];
}

const HASH_LENGTH = 12;

const getSegments = (pointer: string) => pointer.split('/').slice(1);
const getPointer = (segments: string[]) =>
  segments.map((segment) => '/' + segment).join('');
const isItem = (key: string) => key[0] === '$' || key[0] === '#';
const isObject = (value: Json) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
/** Whether something was converted from a list with ids, numbers or strings */
const isList = (value: Json) =>
  isObject(value) && Object.keys(value).some((key) => '$#%@&'.includes(key[0]));

const findUnit = ({ op, path }: Operation): Omit<Unit, 'operations'> => {
  // e.g. /_teams/$abc/_games/$def/_opponent
  const segments = getSegments(path);
  for (let i = 1; i < segments.length; i++) {
    if (segments[i] === '&order' && op === 'replace') {
      return { type: 'order', segments: segments.slice(0, i + 1) };
    }
    if (!isItem(segments[i])) continue;
    const isLast = i === segments.length - 1;
    if (isLast || SINGLE_VALUE_LISTS.includes(segments[i - 1].substring(1))) {
      return { type: 'item', segments: segments.slice(0, i + 1) };
    }
  }
  return { type: 'value', segments };
};

const isOrderOfItem = ({ op, path }: Operation) =>
  op !== 'replace' && getSegments(path).includes('&order');

const getUnits = (patch: Operation[]): Unit[] => {
  const units = new Map<string, Unit>();
  for (const operation of patch) {
    if (isOrderOfItem(operation)) continue;
    const unit = findUnit(operation);
    const pointer = getPointer(unit.segments);
    const existing = units.get(pointer);
    if (existing) existing.operations.push(operation);
    else units.set(pointer, { ...unit, operations: [operation] });
  }
  return Array.from(units.values());
};

const getAt = (parts: Json, segments: string[]): Json => {
  let value = parts;
  for (const segment of segments) {
    if (!isObject(value)) return undefined;
    value = value[unescape(segment)];
  }
  return value;
};

/** The outermost thing around this that doesn't exist */
const findMissing = (parts: Json, segments: string[]) => {
  for (let length = 1; length < segments.length; length++) {
    const outer = segments.slice(0, length);
    if (getAt(parts, outer) === undefined) return outer;
  }
  return undefined;
};

const hashUnit = (parts: Json, { type, segments, operations }: Unit) => {
  let value = getAt(parts, segments);
  if (value === undefined) return null;
  if (type === 'order') {
    // Only the positions that the patch changes, so that adding something to the end is never a conflict
    value = operations.map(
      ({ path }) => value[unescape(getSegments(path).at(-1)!)] ?? null
    );
  }
  return getHash(toSortedJson(value)).substring(0, HASH_LENGTH);
};

/**
 * Adds what's needed to detect conflicts to a patch.
 *
 * @param states What the patch is based on, and anything else that the other side may already have gotten from us
 */
export const addBases = async (
  patch: Operation[],
  states: Json[]
): Promise<OperationWithBase[]> => {
  const parts = await Promise.all(
    states.map((state) => loadParts(patch, createReader(state), true))
  );
  const bases = new Map<Operation, Base>();
  for (const unit of getUnits(patch)) {
    const hashes = [...new Set(parts.map((part) => hashUnit(part, unit)))];
    if (hashes.length > 1) bases.set(unit.operations[0], hashes);
    else if (hashes[0] !== null) bases.set(unit.operations[0], hashes[0]);
  }
  return patch.map((operation) =>
    bases.has(operation)
      ? { ...operation, base: bases.get(operation) }
      : operation
  );
};

const isSame = (a: Json, b: Json) =>
  a === b ||
  (a !== undefined && b !== undefined && toSortedJson(a) === toSortedJson(b));

/** Whether the current value is what it would be after the change anyway, e.g. because this is the second time that we get it */
const isAlreadyDone = (current: Json, { type, segments, operations }: Unit) => {
  if (current === undefined) return operations.every((o) => o.op === 'remove');
  const isSingleValue =
    type === 'item' &&
    SINGLE_VALUE_LISTS.includes(segments.at(-2)!.substring(1));
  const toKeyed = (value: Json) => {
    if (!isSingleValue) return structuredClone(value);
    const result = _toRFC6902(JSON.parse(value));
    delete result._id;
    return result;
  };
  try {
    const { newDocument } = jsonpatch.applyPatch(
      { value: toKeyed(current) } as Json,
      operations.map(
        (operation) =>
          structuredClone({
            ...operation,
            path:
              '/value' +
              getPointer(getSegments(operation.path).slice(segments.length)),
          }) as Operation
      )
    );
    return isSame(newDocument.value, toKeyed(current));
  } catch {
    return false; // It changes something that isn't there anymore
  }
};

/** For an item that both sides added: only adds what theirs doesn't have. Whatever is different in both is rejected. */
const addMissing = (
  theirs: Json,
  ours: Json,
  segments: string[],
  patch: Operation[],
  rejected: string[]
) => {
  const container = unescape(segments.at(-1)!);
  const isSingleValue = SINGLE_VALUE_LISTS.includes(container.substring(1));
  for (const [key, value] of Object.entries<Json>(ours)) {
    const path = [...segments, jsonpatch.escapePathComponent(key)];
    const existing = theirs[key];
    if (existing === undefined) {
      patch.push({ op: 'add', path: getPointer(path), value });
    } else if (container === '&order' || isSame(value, [])) {
      continue; // The position doesn't matter, and an empty list has nothing to add
    } else if (isItem(key) && isSingleValue) {
      const id =
        key[0] === '#' ? parseFloat(key.substring(1)) : key.substring(1);
      if (toSortedJson({ ..._fromRFC6902(value), id }) !== existing) {
        rejected.push(getPointer(path));
      }
    } else if (isItem(key) || key === '&order' || isList(value)) {
      const items = isObject(existing) ? existing : {}; // An empty list is an array
      addMissing(items, value, path, patch, rejected);
    } else if (!isSame(value, existing)) {
      rejected.push(getPointer(path));
    }
  }
};

const withoutBase = ({ base: _base, ...operation }: OperationWithBase) =>
  operation as Operation;

/** Whether to apply an operation that adds something to the order of a list, or removes it. The item itself may have been rejected. */
const canChangeOrder = (
  { op, path }: Operation,
  current: Json,
  notDeleted: Set<string>
) => {
  const segments = getSegments(path);
  const list = segments.slice(0, segments.indexOf('&order'));
  const id = segments[list.length + 1];
  const isGone = list.length > 1 && !getAt(current, list.slice(0, -1));
  if (isGone) return false;
  if (op === 'remove') {
    // Without an id the whole list was removed, but someone else may have added to it
    if (id === undefined) return false;
    return !['$', '#'].some((p) =>
      notDeleted.has(getPointer([...list, p + id]))
    );
  }
  // Items that are already there keep their place
  return id === undefined || getAt(current, segments) === undefined;
};

/**
 * Splits a patch into what can be applied and what can't.
 *
 * @param patch Made by addBases
 * @param current The parts that the patch touches, loaded with `withRemoved`
 */
export const rejectConflicts = (
  patch: OperationWithBase[],
  current: Json
): Resolution => {
  const added: Operation[] = [];
  const rejected: string[] = [];
  const restore = new Set<string>();
  const notDeleted = new Set<string>();
  const dropped = new Set<Operation>();

  for (const unit of getUnits(patch)) {
    const { type, segments, operations } = unit;
    const [first] = operations;
    const { base = null } = first;
    const bases = Array.isArray(base) ? base : [base];
    const missing = findMissing(current, segments);
    if (!missing && bases.includes(hashUnit(current, unit))) continue;

    for (const operation of operations) dropped.add(operation);
    const pointer = getPointer(segments);
    const value = getAt(current, segments);
    const isNewItem = type === 'item' && first.op === 'add';
    if (isNewItem && missing && isItem(missing.at(-1)!)) {
      restore.add(getPointer(missing));
    } else if (isAlreadyDone(value, unit)) {
      continue;
    } else if (isNewItem && isObject(value)) {
      addMissing(value, first.value, segments, added, rejected);
    } else {
      rejected.push(pointer);
      if (type === 'item' && first.op === 'remove') notDeleted.add(pointer);
    }
  }

  const accepted = patch.filter(
    (operation) =>
      !dropped.has(operation) &&
      (!isOrderOfItem(operation) ||
        canChangeOrder(operation, current, notDeleted))
  );
  return {
    patch: [...accepted.map(withoutBase), ...added],
    rejected: rejected.filter(
      (pointer) => ![...restore].some((item) => pointer.startsWith(item + '/'))
    ),
    restore: Array.from(restore),
  };
};

/** Does both sides' part of the work: finds out which of the changes that were made to `base` can be made to `current` instead */
export const resolveConflicts = async (
  changes: Operation[],
  base: Json,
  current: Json
): Promise<Resolution> =>
  rejectConflicts(
    await addBases(changes, [base]),
    await loadParts(changes, createReader(current), true)
  );
