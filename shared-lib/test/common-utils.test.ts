import { test, expect } from 'vitest';
import * as utils from '../utils/common-utils';

test('Nested object sorting works', () => {
  const BASE = {
    account: {
      optimizers: [{ oranges: 2, apples: 1 }, 1, 2],
    },
    teams: [],
    players: [],
    optimizations: [],
    metadata: {
      scope: 'client',
      version: 2,
    },
  };
  const COMP = {
    account: {
      optimizers: [{ apples: 1, oranges: 2 }, 1, 2],
    },
    teams: [],
    players: [],
    optimizations: [],
    metadata: {
      version: 2,
      scope: 'client',
    },
  };

  expect(utils.sortJson(COMP)).toEqual(utils.sortJson(BASE));
});

test('Hashing with pauses gives the same hash', async () => {
  const documents = [
    {},
    [],
    null,
    'text',
    { b: [], a: {}, c: [1, [2, [3, [4, [5, { z: 1, y: undefined }]]]]] },
    {
      teams: Array.from({ length: 30 }, (_, i) => ({
        name: `Équipe ${i} ⚾️`,
        id: `team${i}`,
        games: Array.from({ length: 5 }, (_, j) => ({
          id: j,
          scoreUs: { 2: 1, 1: 0.5 },
          lineup: ['a', 'b'],
          plateAppearances: [{ result: null, done: true, id: 'pa' }],
        })),
      })),
    },
  ];
  for (const document of documents) {
    let pauses = 0;
    const pause = async () => {
      pauses++;
    };
    expect(await utils.getHashWithPauses(document, pause, 0)).toEqual(
      utils.getHash(document)
    );
    expect(pauses > 0).toEqual(JSON.stringify(document).length > 10000);
  }
});
