import { it, describe, expect, beforeEach, afterEach, vi } from 'vitest';
import SharedLib from 'shared-lib';
import network from 'network';
import { GlobalState } from 'state';
import { InMemoryStorage, IndexedDBStorage } from '../src/state-storage';
import StateContainer from 'state-container';
import mockData from './mock.json';

const clone = (v) => JSON.parse(JSON.stringify(v));
const { getHash } = SharedLib.commonUtils;
const { diff, patch } = SharedLib.objectMerge;

/** Behaves like the server's sync endpoint for one session. */
class FakeServer {
  constructor(state) {
    this.state = clone(state);
    this.ancestor = clone(state);
    this.requests = [];
    this.duringRequest = () => {};
  }

  async request(_method, _url, json) {
    const body = JSON.parse(json);
    this.requests.push(body);
    await this.duringRequest();
    this.state = patch(this.state, clone(body.patch), true);
    const response = { checksum: getHash(this.state) };
    if (body.type === 'full') {
      response.base = this.state;
    } else if (body.checksum !== response.checksum) {
      const ancestor = patch(this.ancestor, clone(body.patch), true);
      response.patch = diff(ancestor, this.state);
    }
    this.ancestor = clone(this.state);
    return { status: 200, body: clone(response) };
  }
}

describe('Sync', () => {
  let client, server;

  const teamNames = (state) => state.teams.map((t) => t.name);
  const expectInSync = () => {
    expect(client.getLocalStateChecksum()).toEqual(getHash(server.state));
    expect(client.getAncestorStateChecksum()).toEqual(getHash(server.state));
  };

  beforeEach(() => {
    client = new GlobalState(
      new StateContainer(clone(mockData)),
      undefined,
      new InMemoryStorage()
    );
    client.scheduleSync = () => {}; // Tests sync explicitly
    server = new FakeServer(client.getLocalState());
    vi.spyOn(network, 'request').mockImplementation((...args) =>
      server.request(...args)
    );
  });

  afterEach(() => vi.restoreAllMocks());

  it('sends local edits, and only once', async () => {
    client.addTeam('Local');
    expect(await client.sync()).toEqual(200);
    expect(teamNames(server.state)).toContain('Local');
    expectInSync();

    expect(await client.sync()).toEqual(200);
    expect(server.requests[1].patch).toEqual([]);
  });

  it('receives edits from other devices', async () => {
    client.addTeam('Local');
    server.state.teams.push({
      id: 'remoteTeam0001',
      name: 'Remote',
      games: [],
    });
    expect(await client.sync()).toEqual(200);
    expect(teamNames(client.getLocalState())).toEqual(
      expect.arrayContaining(['Local', 'Remote'])
    );
    expectInSync();
  });

  it.each([
    ['the server has no updates', false],
    ['the server has updates', true],
  ])('keeps edits made during a sync when %s', async (_name, remoteEdit) => {
    client.addTeam('Before');
    if (remoteEdit) {
      server.state.teams.push({
        id: 'remoteTeam0001',
        name: 'Remote',
        games: [],
      });
    }
    server.duringRequest = () => {
      client.addTeam('During');
      server.duringRequest = () => {};
    };
    await client.sync();
    expect(teamNames(client.getLocalState())).toContain('During');
    expect(teamNames(client.getAncestorState())).not.toContain('During');

    await client.sync();
    expect(teamNames(server.state)).toEqual(
      expect.arrayContaining(['Before', 'During'])
    );
    expectInSync();
  });

  it('keeps edits made after a sync starts but before its request is sent', async () => {
    client.addTeam('Before');
    const syncing = client.sync();
    client.addTeam('Early');
    await syncing;
    await client.sync();
    expect(teamNames(server.state)).toEqual(
      expect.arrayContaining(['Before', 'Early'])
    );
    expectInSync();
  });

  it('keeps unsynced edits from a state that was loaded during a sync', async () => {
    const saved = {
      local: clone(client.getLocalState()),
      ancestor: clone(client.getAncestorState()),
    };
    saved.local.teams.push({
      id: 'offlineTeam001',
      name: 'Offline',
      games: [],
    });
    client.storage.getDbState = async () => saved;
    server.duringRequest = async () => {
      server.duringRequest = () => {};
      await client.loadLocalState();
      client.addTeam('After load');
    };
    await client.sync();
    expect(teamNames(client.getLocalState())).toEqual(
      expect.arrayContaining(['Offline', 'After load'])
    );
    await client.sync();
    expect(teamNames(server.state)).toEqual(
      expect.arrayContaining(['Offline', 'After load'])
    );
    expectInSync();
  });

  it('sends edits again if they did not arrive the first time', async () => {
    await client.sync();
    client.addTeam('Offline');
    server.duringRequest = () => {
      server.duringRequest = () => {};
      throw new Error('-1');
    };
    await client.sync();
    expect(teamNames(server.state)).not.toContain('Offline');
    client.addTeam('Later');
    await client.sync();
    expect(teamNames(server.state)).toEqual(
      expect.arrayContaining(['Offline', 'Later'])
    );
    expectInSync();
  });

  it('sends an edit of unknown size', async () => {
    await client.sync();
    client.addTeam('Small');
    client.getLocalState().players[0].name = 'Imported';
    client._onEdit();
    await client.sync();
    expect(server.state.players[0].name).toEqual('Imported');
    expectInSync();
  });

  it('sends unsynced edits that another tab saved', async () => {
    await client.sync();
    const saved = {
      local: clone(client.getLocalState()),
      ancestor: clone(client.getAncestorState()),
    };
    saved.local.players[0].name = 'From another tab';
    client.storage.getDbState = async () => saved;
    await client.loadLocalState();
    client.addTeam('Small');
    await client.sync();
    expect(server.state.players[0].name).toEqual('From another tab');
    expectInSync();
  });

  it('sends everything after an edit of unknown size, even one made during a sync', async () => {
    await client.sync();
    client.addTeam('Small');
    server.duringRequest = () => {
      server.duringRequest = () => {};
      const imported = clone(client.getLocalState());
      imported.players[0].name = 'Imported';
      Object.assign(client.getLocalState(), imported);
      client._onEdit();
    };
    await client.sync();
    client.addTeam('Small 2');
    await client.sync();
    expect(server.state.players[0].name).toEqual('Imported');
    expectInSync();
  });

  describe('that is too large for one request', () => {
    const addLargeTeam = (name, games = 30) => {
      const team = client.addTeam(name);
      for (let i = 0; i < games; i++) {
        const game = client.addGame(team.id, `Opponent ${i}`);
        const player = client.getLocalState().players[i % 5];
        for (let j = 0; j < 5; j++)
          client.addPlateAppearance(player.id, game.id);
      }
      return team;
    };

    beforeEach(() => {
      client.maxUploadSize = 5000;
    });

    it('is sent in several, without splitting games', async () => {
      addLargeTeam('Large');
      addLargeTeam('Large 2');
      client.addPlayer('New', 'F');
      const games = new Map(
        client
          .getLocalState()
          .teams.flatMap((team) => team.games)
          .map((game) => [game.id, clone(game)])
      );
      server.duringRequest = () => {
        // What the previous request left on the server
        for (const game of server.state.teams.flatMap((team) => team.games)) {
          expect(game).toEqual(games.get(game.id));
        }
      };
      expect(await client.sync()).toEqual(200);
      expect(server.requests.length).toBeGreaterThan(5);
      for (const request of server.requests) {
        expect(JSON.stringify(request.patch).length).toBeLessThan(7000);
      }
      expectInSync();
      expect(server.state).toEqual(clone(client.getLocalState()));
    });

    it('leaves what still has to be updated on the server as it was', async () => {
      const { id } = addLargeTeam('Large');
      await client.sync();
      const before = server.requests.length;
      for (const game of client.getTeam(id).games) {
        client.setGameLineup(game.id, [client.getLocalState().players[0].id]);
        client.updatePlateAppearanceResult(game.plateAppearances[0], '3B');
      }
      server.duringRequest = () => {
        const team = server.state.teams.find((t) => t.id === id);
        expect(team.games).toHaveLength(30);
      };
      client.maxUploadSize = 1000;
      expect(await client.sync()).toEqual(200);
      expect(server.requests.length).toBeGreaterThan(before + 2);
      expectInSync();
    });

    it('continues where it was interrupted', async () => {
      addLargeTeam('Large');
      let requests = 0;
      server.duringRequest = () => {
        if (++requests === 3) throw new Error('-1');
      };
      await client.sync();
      const { games } = server.state.teams.find((t) => t.name === 'Large');
      expect(games.length).toBeGreaterThan(0);
      expect(games.length).toBeLessThan(30);
      const before = server.requests.length;
      expect(await client.sync()).toEqual(200);
      const sentAgain = JSON.stringify(server.requests.slice(before));
      expect(sentAgain).not.toContain(`$${games[0].id}`);
      expectInSync();
    });

    it('sends an item that is larger than the limit on its own', async () => {
      client.addPlayer('A', 'F');
      client.addOptimization('x'.repeat(20000));
      client.addPlayer('B', 'F');
      expect(await client.sync()).toEqual(200);
      expectInSync();
    });

    it('sends deletions', async () => {
      const team = addLargeTeam('Large');
      await client.sync();
      const { games } = client.getTeam(team.id);
      for (const { id } of games.slice(0, 20)) client.removeGame(id);
      addLargeTeam('Other');
      expect(await client.sync()).toEqual(200);
      expect(
        server.state.teams.find((t) => t.id === team.id).games
      ).toHaveLength(10);
      expectInSync();
    });
  });

  it.each([
    ['', undefined],
    [' in small pages', 300],
  ])(
    'syncs a random mix of edits here, elsewhere and during syncs%s',
    async (_name, pageSize) => {
      client.maxUploadSize = pageSize ?? client.maxUploadSize;
      let seed = 1;
      const random = (n) => {
        seed = (seed * 48271) % 2147483647;
        return seed % n;
      };
      const pick = (list) => list[random(list.length)];
      const editLocal = () => {
        const state = client.getLocalState();
        const team = pick(state.teams);
        const game = team && pick(team.games);
        switch (random(6)) {
          case 0:
            return client.addTeam(`T${seed}`);
          case 1:
            return team && client.addGame(team.id, `G${seed}`);
          case 2:
            return game && client.removeGame(game.id);
          case 3:
            return (
              game && client.addPlateAppearance(pick(state.players).id, game.id)
            );
          case 4:
            return client.addPlayer(`P${seed}`, 'F');
          default:
            return (
              game && client.setGameLineup(game.id, [pick(state.players).id])
            );
        }
      };
      const editRemote = () => {
        pick(server.state.players).name = `Remote ${seed}`;
        const team = pick(server.state.teams);
        if (random(2)) team.name = `Remote ${seed}`;
      };
      for (let round = 0; round < 60; round++) {
        for (let i = random(4); i > 0; i--) editLocal();
        if (random(3) === 0) editRemote();
        const during = random(3);
        server.duringRequest = () => {
          server.duringRequest = () => {};
          for (let i = during; i > 0; i--) editLocal();
        };
        expect(await client.sync(), `round ${round}`).toEqual(200);
        server.duringRequest = () => {};
        expect(await client.sync(), `round ${round}`).toEqual(200);
        expectInSync();
      }
    }
  );

  it('waits for the saved state before syncing', async () => {
    const saved = {
      local: clone(client.getLocalState()),
      ancestor: clone(client.getAncestorState()),
    };
    saved.local.teams.push({
      id: 'offlineTeam001',
      name: 'Offline',
      games: [],
    });
    const empty = new GlobalState(undefined, undefined, new InMemoryStorage());
    empty.scheduleSync = () => {};
    empty.storage.getDbState = () =>
      new Promise((resolve) => setTimeout(() => resolve(saved), 50));
    const loading = empty.initialize();
    await empty.sync();
    await loading;
    expect(server.requests).toHaveLength(1);
    expect(teamNames(server.state)).toContain('Offline');
  });

  it('keeps an edit made while re-loading', async () => {
    await client.initialize();
    const saved = {
      local: clone(client.getLocalState()),
      ancestor: clone(client.getAncestorState()),
    };
    client.storage.getDbState = async () => saved;
    const loading = client.loadLocalState();
    client.addTeam('Clicked');
    await loading;
    expect(teamNames(client.getLocalState())).toContain('Clicked');
  });

  it('never turns a state re-loaded during a sync into deletions', async () => {
    const stale = clone(client.getLocalState());
    client.addTeam('Local');
    server.duringRequest = () => {
      // e.g. the window regained focus and storage held another tab's state
      client.LOCAL_DB_STATE_CONT.set(stale);
      server.duringRequest = () => {};
    };
    await client.sync();
    await client.sync();
    expect(teamNames(server.state)).toContain('Local');
    expectInSync();
  });
});

describe('IndexedDB saves', () => {
  let storage, stored, saves;

  beforeEach(() => {
    vi.useFakeTimers();
    stored = {};
    saves = 0;
    storage = new IndexedDBStorage();
    storage.db = {
      transaction: (_stores, mode) => {
        if (mode === 'readwrite') saves++;
        return {
          objectStore: () => ({
            put: (value, key) => (stored[key] = clone(value)),
            get: async (key) => stored[key],
          }),
          done: Promise.resolve(),
        };
      },
    };
  });

  afterEach(() => vi.useRealTimers());

  it('does not save over stored data before the database is open', async () => {
    const { db } = storage;
    storage.db = null;
    storage.saveDbState(makeState('empty'), makeState('empty'));
    storage.db = db;
    await storage.getDbState();
    expect(saves).toEqual(0);
  });

  const makeState = (name) => {
    const state = clone(
      new GlobalState(new StateContainer(clone(mockData))).getLocalState()
    );
    state.teams[0].name = name;
    return state;
  };

  it('combines a burst of edits into one save of the latest state', async () => {
    const ancestor = makeState('ancestor');
    for (const name of ['one', 'two', 'three']) {
      storage.saveDbState(makeState(name), ancestor);
    }
    expect(saves).toEqual(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(saves).toEqual(1);
    expect(stored.LOCAL_DB_STATE.teams[0].name).toEqual('three');
  });

  it('still saves regularly when edits never pause', async () => {
    const ancestor = makeState('ancestor');
    for (let i = 0; i < 40; i++) {
      storage.saveDbState(makeState(`edit ${i}`), ancestor);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(saves).toBeGreaterThanOrEqual(2);
  });

  it('saves right away on flush, and not again afterwards', async () => {
    storage.saveDbState(makeState('edited'), makeState('ancestor'));
    await storage.flush();
    expect(stored.LOCAL_DB_STATE.teams[0].name).toEqual('edited');
    await vi.advanceTimersByTimeAsync(1000);
    expect(saves).toEqual(1);
  });

  it('includes a save that is still waiting when loading', async () => {
    storage.saveDbState(makeState('old'), makeState('ancestor'));
    await storage.flush();
    storage.saveDbState(makeState('new'), makeState('ancestor'));
    expect((await storage.getDbState()).local.teams[0].name).toEqual('new');
  });
});
