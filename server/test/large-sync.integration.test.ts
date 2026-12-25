import { test, describe, beforeAll, afterAll, expect } from 'vitest';
import SharedLib from 'shared-lib';
import {
  startServer,
  stopServer,
  randomId,
  signup,
  login,
  deleteAccount,
  sync,
} from './test-utils';

const range = <T>(length: number, make: (i: number) => T) =>
  Array.from({ length }, (_, i) => make(i));

/** Each team is about 0.5 MB */
const makeTeam = (t: number) => ({
  id: `team${t}`,
  name: `Team ${t}`,
  games: range(60, (g) => ({
    id: `game${t}x${g}`,
    opponent: `Opponent ${g}`,
    date: 1700000000 + g,
    lineup: [],
    lineupType: 0,
    scoreUs: {},
    scoreThem: {},
    plateAppearances: range(60, (p) => ({
      id: `pa${t}x${g}x${p}`,
      playerId: 'player00000001',
      result: '1B',
      location: { x: 100, y: 200 },
      runners: { '1B': 'player00000001' },
    })),
  })),
});

describe('Large accounts', () => {
  beforeAll(async () => {
    await startServer();
  });

  afterAll(async () => {
    await stopServer();
  });

  test('the first sync can be over 10 MB', async () => {
    const patch = SharedLib.objectMerge.diff(
      { teams: [] },
      { teams: range(25, makeTeam) }
    );
    expect(JSON.stringify(patch).length).toBeGreaterThan(11 * 1024 * 1024);

    const email = `largeSyncTest${randomId(10)}@softball.app`;
    await signup(email, 'pizza');
    const session = await login(email, 'pizza');
    const response = await sync(session, 'unknown', patch);
    expect(response.statusCode).toEqual(200);
    await deleteAccount(session);
  }, 60000);
});
