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
