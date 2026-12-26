import { describe, test, expect } from 'vitest';
import fs from 'fs';
import { schemaMigration, storedFormat } from '../../shared-lib';

const { toStored, fromStored } = storedFormat;

const load = () => {
  const account = JSON.parse(
    fs.readFileSync(__dirname + '/data/migration-test-data.json', 'utf-8')
  );
  schemaMigration.updateSchema(null, account, 'client');
  return account;
};

describe('Stored format', () => {
  test('an account comes back the same, including the order of its lists', () => {
    const account = load();
    for (const team of account.teams) {
      team.games.reverse();
      for (const game of team.games) game.plateAppearances.reverse();
    }
    account.teams.push({ id: 'empty', name: 'No games', games: [] });
    expect(fromStored(toStored(account))).toEqual(account);
  });

  test('is the same whatever order the keys were added in, since the root hash depends on it', () => {
    const reverseKeys = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reverseKeys)
        : value !== null && typeof value === 'object'
          ? Object.fromEntries(
              Object.entries(value)
                .reverse()
                .map(([k, v]) => [k, reverseKeys(v)])
            )
          : value;
    const account = load();
    expect(toStored(reverseKeys(account))).toEqual(toStored(account));
  });
});
