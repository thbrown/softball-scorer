import { createHash } from 'crypto';
import { hasher } from 'node-object-hash';

export const factorial = function (n: number): number {
  if (n < 0 || n > 20) {
    throw Error('Factorial out of range' + n);
  }
  const fact = [
    1, 1, 2, 6, 24, 120, 720, 5040, 40320, 362880, 3628800, 39916800, 479001600,
    6227020800, 87178291200, 1307674368000, 20922789888000, 355687428096000,
    6402373705728000, 121645100408832000, 2432902008176640000,
  ];
  return fact[n];
};

export const binomial = function (n: number, k: number): number {
  if (n === 0) {
    return 0;
  }
  if (k > n) {
    return 0;
  }
  return (
    factorial(n) / (factorial(k) * factorial(n - k))
  );
};

// https://stackoverflow.com/questions/8211744/convert-time-interval-given-in-seconds-into-more-human-readable-form
export const secondsToString = function (seconds: number): string {
  function numberEnding(number: number): string {
    return number > 1 ? 's' : '';
  }

  var years = Math.floor(seconds / 31536000);
  if (years) {
    return years + ' year' + numberEnding(years);
  }
  var days = Math.floor((seconds %= 31536000) / 86400);
  if (days) {
    return days + ' day' + numberEnding(days);
  }
  var hours = Math.floor((seconds %= 86400) / 3600);
  if (hours) {
    return hours + ' hour' + numberEnding(hours);
  }
  var minutes = Math.floor((seconds %= 3600) / 60);
  if (minutes) {
    return minutes + ' minute' + numberEnding(minutes);
  }
  var seconds = seconds % 60;
  if (seconds) {
    return seconds.toFixed(0) + ' second' + numberEnding(seconds);
  }
  return 'less than a second';
};

// I've tried other hashes here (like javascript xxHash) but md5 is faster in the browser and much faster on the server.
const objectHasher = hasher({
  alg: 'md5',
  sort: {
    array: false,
    typedArray: false,
    object: true,
    set: false,
    map: false,
    bigint: false, // Not sure about this one, how do you sort an int?
  },
  coerce: false,
  enc: 'base64',
});

// Calculate the hash of the data and return the result as a base64 string
export const getHash = function (data: unknown): string {
  return objectHasher.hash(data).slice(0, -2); // Remove trailing '=='
};

// Deep enough to split our documents by game (teams -> team -> games -> game)
const HASH_SPLIT_DEPTH = 4;

// Yields the string that getHash hashes, in pieces
function* getHashPieces(data: unknown, depth = 0): Generator<string> {
  if (depth < HASH_SPLIT_DEPTH && Array.isArray(data)) {
    yield '[';
    for (let i = 0; i < data.length; i++) {
      if (i > 0) yield ',';
      yield* getHashPieces(data[i], depth + 1);
    }
    yield ']';
  } else if (depth < HASH_SPLIT_DEPTH && data?.constructor === Object) {
    const object = data as Record<string, unknown>;
    let separator = '{';
    for (const key of Object.keys(object).sort()) {
      yield separator + key + ':';
      yield* getHashPieces(object[key], depth + 1);
      separator = ',';
    }
    yield separator === '{' ? '{}' : '}';
  } else {
    yield objectHasher.sort(data);
  }
}

/**
 * Returns the same thing as getHash, but calls (and waits for) `pause` every few milliseconds so that hashing a large
 * document doesn't freeze the page. The data must not change until this is done.
 */
export const getHashWithPauses = async function (
  data: unknown,
  pause: () => Promise<void>,
  maxMsBetweenPauses = 8
): Promise<string> {
  const hash = createHash('md5');
  const encoder = new TextEncoder(); // Much faster than the browser polyfill's own string encoding
  let lastPause = Date.now();
  let pending = '';
  for (const piece of getHashPieces(data)) {
    pending += piece;
    if (pending.length > 8192) {
      hash.update(encoder.encode(pending));
      pending = '';
      if (Date.now() - lastPause >= maxMsBetweenPauses) {
        await pause();
        lastPause = Date.now();
      }
    }
  }
  hash.update(encoder.encode(pending));
  return hash.digest('base64').slice(0, -2); // Remove trailing '=='
};

// Get the string representation of an object for hashing, sorts properties of objects so representation is stable
export const getObjectString = function (data: unknown): string {
  var objectHasher = hasher({
    alg: 'md5',
    sort: true,
    coerce: false,
    enc: 'base64',
  });
  // Don't compute the hash, instead get the string that would be hashed
  return objectHasher.sortObject(data);
};

// Concatenate arrays and remove duplicates
export const merge = function <T>(array1: T[], array2: T[]): T[] {
  return [...new Set([...array1, ...array2])];
};

export const truncate = function (str: string, n: number): string {
  return str.length > n ? str.substr(0, n - 1) : str;
};

export const round = function (toRound: number, decimalPlaces?: number): number {
  decimalPlaces = decimalPlaces ? decimalPlaces : 0;
  return (
    Math.round(toRound * Math.pow(10, decimalPlaces)) /
    Math.pow(10, decimalPlaces)
  );
};

export const formatPercentage = function (value: number | string, decimalPlaces?: number): string {
  decimalPlaces = decimalPlaces ? decimalPlaces : 0;
  if (isNaN(Number(value))) {
    return '-%';
  }
  return (parseFloat(String(value)) * 100).toFixed(decimalPlaces) + '%';
};

export const calculateFormattedAverage = function (numerator: number, denominator: number): string {
  if (denominator === 0) {
    return '.000';
  } else if (numerator === denominator) {
    return '1.000';
  } else {
    return (numerator / denominator).toFixed(3).substr(1);
  }
};

export function percentageIncrease(start: number, end: number): string | null {
  if (start === 0) {
    // Avoid division by zero if the starting value is zero
    console.warn(
      'Cannot calculate percentage increase when the starting value is zero.'
    );
    return null;
  }

  // Calculate the percentage increase formula: ((end - start) / start) * 100
  const percentageIncrease = (end - start) / Math.abs(start);

  return formatPercentage(percentageIncrease);
}

export const sortJson = function sortJson(object: unknown): unknown {
  if (Array.isArray(object)) {
    let result: unknown[] = [];
    for (let el of object) {
      result.push(sortJson(el));
    }
    return result;
  } else if (isObject(object)) {
    let keys = Object.keys(object);
    keys.sort();
    var newObject: Record<string, unknown> = {};
    for (let key of keys) {
      newObject[key] = sortJson((object as Record<string, unknown>)[key]);
    }
    return newObject;
  } else {
    return object;
  }
};

export const isObject = function isObject(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
};

export const sleep = async function (ms: number): Promise<number> {
  return new Promise(function (resolve) {
    setTimeout(function () {
      resolve(ms);
    }, ms);
  });
};

export const insertNewlines = function (str: string, maxLength: number = 120): string {
  var result = '';
  for (var i = 0; i < str.length; i += maxLength) {
    result += str.substring(i, i + maxLength) + '\n';
  }
  return result;
};
