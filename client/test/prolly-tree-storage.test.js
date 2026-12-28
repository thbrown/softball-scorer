import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { it, describe, expect, beforeEach, afterEach, vi } from 'vitest';
import { ProllyTreeStore } from 'prolly-tree-store';
import SharedLib from 'shared-lib';
import network from 'network';
import { GlobalState } from 'state';
import StateContainer from 'state-container';
import { IndexedDBStorage } from '../src/state-storage';
import { ProllyTreeStorage } from '../src/prolly-tree-storage';
import {
  createBrowserStorage,
  isProllyTreeStorageEnabled,
} from '../src/browser-storage';
import {
  findChanges,
  getChangesFromPatch,
  toPlainJson,
} from '../src/state-changes';
import mockData from './mock.json';

const clone = (v) => JSON.parse(JSON.stringify(v));

/** What a page that's opened now would load */
const loadFresh = async (Storage = ProllyTreeStorage) => {
  const storage = new Storage();
  await storage.initialize();
  return await storage.getDbState();
};

describe('Prolly tree storage', () => {
  let state;

  /** Saves by replacing everything would hide missing changes, so make those fail */
  const forbidSavingEverything = (storage) => {
    storage.replaceEverything = async () => {
      throw new Error('Should only have saved changes');
    };
    storage.store.put = storage.replaceEverything;
  };

  const expectSaved = async () => {
    await state.storage.flush();
    expect(state.storage.pending).toBeUndefined(); // i.e. the save worked
    const saved = await loadFresh();
    expect(saved.local).toEqual(clone(state.getLocalState()));
    expect(saved.ancestor).toEqual(clone(state.getAncestorState()));
  };

  beforeEach(async () => {
    globalThis.indexedDB = new IDBFactory();
    localStorage.clear();
    state = new GlobalState(
      new StateContainer(clone(mockData)),
      undefined,
      new ProllyTreeStorage()
    );
    state.scheduleSync = () => {};
    await state.storage.initialize();
    state.storage.saveDbState(state.getLocalState(), state.getAncestorState());
    await state.storage.flush();
  });

  afterEach(() => vi.restoreAllMocks());

  it('saves and syncs every kind of edit, by looking only at what changed', async () => {
    let server = clone(state.getLocalState());
    vi.spyOn(network, 'request').mockImplementation(async (_m, _u, json) => {
      server = SharedLib.objectMerge.patch(
        server,
        JSON.parse(json).patch,
        true
      );
      const checksum = SharedLib.commonUtils.getHash(server);
      return { status: 200, body: { checksum } };
    });
    const expectSynced = async () => {
      expect(await state.sync()).toEqual(200);
      expect(server).toEqual(clone(state.getLocalState()));
      expect(state.getAncestorState()).toEqual(server);
    };
    await state.sync(); // The first one always compares everything
    forbidSavingEverything(state.storage);
    const s = state;
    let team, team2, game, game2, player, player2, optimization, pa, override;
    const edits = {
      addTeam: () => (team = s.addTeam('New')),
      addTeam2: () => (team2 = s.addTeam('New 2')),
      replaceTeam: () =>
        s.replaceTeam(team.id, { ...s.getTeam(team.id), name: 'Renamed' }),
      addPlayer: () => (player = s.addPlayer('Zed', 'M')),
      addPlayer2: () => (player2 = s.addPlayer('Zoe', 'F')),
      replacePlayer: () =>
        s.replacePlayer(player.id, { ...player, name: 'Zeb/~x' }),
      addGame: () => (game = s.addGame(team.id, 'Them')),
      addGame2: () => (game2 = s.addGame(team.id, 'Others')),
      setGameLineup: () => s.setGameLineup(game.id, [player.id]),
      addPlayerToLineup: () => s.addPlayerToLineup(game.id, player2.id),
      updateLineup: () => s.updateLineup(game.id, player2.id, 0),
      removePlayerFromLineup: () =>
        s.removePlayerFromLineup(game.id, player2.id),
      replaceGame: () =>
        s.replaceGame(game.id, team.id, {
          ...s.getGame(game.id),
          opponent: 'Changed',
        }),
      setScoreAdjustment: () =>
        s.setScoreAdjustment(s.getGame(game.id), 1, 1, 'scoreUs'),
      setScoreAdjustmentBack: () =>
        s.setScoreAdjustment(s.getGame(game.id), 1, -1, 'scoreUs'),
      addPlateAppearance: () => (pa = s.addPlateAppearance(player.id, game.id)),
      addPlateAppearance2: () => s.addPlateAppearance(player.id, game.id),
      replacePlateAppearance: () =>
        s.replacePlateAppearance(pa.id, game.id, team.id, {
          ...pa,
          result: '2B',
          runners: { '1B': player.id, scored: [player2.id], out: [] },
        }),
      updatePlateAppearanceResult: () =>
        s.updatePlateAppearanceResult(s.INDEX.getPa(pa.id), 'Out'),
      updatePlateAppearanceLocation: () =>
        s.updatePlateAppearanceLocation(s.INDEX.getPa(pa.id), [1.5, 2]),
      removePlateAppearance: () => s.removePlateAppearance(pa.id),
      addOptimization: () =>
        (optimization = s.addOptimization('Opt', [player.id], [team.id])),
      setOptimizationField: () =>
        s.setOptimizationField(optimization.id, 'gameList', [game.id]),
      setOptimizationCustomOptionsDataField: () =>
        s.setOptimizationCustomOptionsDataField(optimization.id, 'innings', 7),
      addOptimizationOverridePlateAppearance: () =>
        (override = s.addOptimizationOverridePlateAppearance(
          optimization.id,
          player.id
        )),
      replaceOptimizationOverridePlateAppearance: () =>
        s.replaceOptimizationOverridePlateAppearance(
          optimization.id,
          player.id,
          override.id,
          {
            ...override,
            result: 'HRo',
          }
        ),
      removeOptimizationOverridePlateAppearance: () =>
        s.removeOptimizationOverridePlateAppearance(
          optimization.id,
          player.id,
          override.id
        ),
      duplicateOptimization: () => s.duplicateOptimization(optimization.id),
      replaceOptimization: () =>
        s.replaceOptimization(optimization.id, {
          ...s.getOptimization(optimization.id),
          name: 'O',
        }),
      removeOptimization: () => s.removeOptimization(optimization.id),
      setAccountOptimizersList: () => s.setAccountOptimizersList([1, 0]),
      removeGame: () => s.removeGame(game.id),
      removeLastGame: () => s.removeGame(game2.id),
      removePlayer: () => s.removePlayer(player.id),
      removeTeam: () => s.removeTeam(team.id),
      removeExistingTeam: () => s.removeTeam('4i7WarrEmtZMxJ'),
    };
    for (const [name, edit] of Object.entries(edits)) {
      const before = JSON.stringify(state.getLocalState());
      edit();
      expect(JSON.stringify(state.getLocalState()), name).not.toEqual(before);
      try {
        await expectSaved();
        await expectSynced();
        await expectSaved();
      } catch (e) {
        e.message = `${name}: ${e.message}`;
        throw e;
      }
    }

    // If you add a function that edits the state, add it to this test
    const editors = Object.getOwnPropertyNames(GlobalState.prototype).filter(
      (name) =>
        !['_onEdit', '_edit'].includes(name) &&
        /_(onE|e)dit\(/.test(GlobalState.prototype[name].toString())
    );
    expect(editors.filter((name) => !edits[name]).sort()).toEqual([
      'deleteAllData',
      'setLocalState',
    ]);
  });

  it('saves several edits together', async () => {
    forbidSavingEverything(state.storage);
    const team = state.addTeam('T');
    const game = state.addGame(team.id, 'G');
    state.addGame(team.id, 'H');
    state.addPlateAppearance('3hw09h7XgjfMK7', game.id);
    state.removeGame(game.id);
    state.addPlayer('P', 'F');
    await expectSaved();
  });

  it('saves what a sync sends and receives', async () => {
    const { diff, patch } = SharedLib.objectMerge;
    const { getHash } = SharedLib.commonUtils;
    forbidSavingEverything(state.storage);
    let server = clone(state.getLocalState());
    let duringRequest = () => {
      state.addTeam('Added meanwhile');
      // Edits from another device
      server.players[0].name = 'Changed elsewhere';
      server.players.push({
        id: 'elsewhere',
        name: 'E',
        gender: 'M',
        songLink: null,
        songStart: null,
      });
      const team = server.teams.find((t) => t.games.length > 0);
      team.games.shift();
    };
    vi.spyOn(network, 'request').mockImplementation(async (_m, url, json) => {
      if (url !== 'server/sync') return { status: 404 };
      const body = JSON.parse(json);
      const ancestor = patch(clone(server), clone(body.patch), true);
      duringRequest();
      duringRequest = () => {};
      server = patch(server, clone(body.patch), true);
      const response = { checksum: getHash(server) };
      if (body.checksum !== response.checksum) {
        response.patch = diff(ancestor, server);
      }
      return { status: 200, body: clone(response) };
    });

    state.addTeam('Sent');
    expect(await state.sync()).toEqual(200);
    expect(state.getLocalState().players.map((p) => p.id)).toContain(
      'elsewhere'
    );
    await expectSaved();

    expect(await state.sync()).toEqual(200);
    expect(state.getAncestorState().teams.map((t) => t.name)).toContain(
      'Added meanwhile'
    );
    await expectSaved();
  });

  it('only loads what it does not know yet', async () => {
    expect(await state.storage.getDbState()).toBeUndefined();

    const otherTab = new ProllyTreeStorage();
    await otherTab.initialize();
    const saved = await otherTab.getDbState();
    saved.local.players[0].name = 'From the other tab';
    otherTab.saveDbState(saved.local, saved.ancestor, {
      local: [['players', saved.local.players[0].id]],
      ancestor: [],
    });
    await otherTab.flush();

    // Saving something else first shouldn't hide it, and what isn't saved yet has to be in there too
    state.addTeam('Mine');
    await state.storage.flush();
    state.addTeam('Mine, not saved yet');
    const { local } = await state.storage.getDbState();
    expect(local.players[0].name).toEqual('From the other tab');
    expect(local.teams.map((t) => t.name)).toEqual(
      expect.arrayContaining(['Mine', 'Mine, not saved yet'])
    );
    expect(await state.storage.getDbState()).toBeUndefined();
  });

  it('loads the new state if another tab replaces it while loading', async () => {
    const otherTab = new ProllyTreeStorage();
    await otherTab.initialize();
    const get = otherTab.store.get.bind(otherTab.store);
    otherTab.store.get = async () => {
      otherTab.store.get = get;
      state.addTeam('Newer');
      await state.storage.flush();
      throw new Error('Blob not found');
    };
    const { local } = await otherTab.getDbState();
    expect(local.teams.map((t) => t.name)).toContain('Newer');
  });

  it('loads two states that share what is the same in both', async () => {
    state.setAncestorState(state.getLocalState());
    state.storage.saveDbState(state.getLocalState(), state.getAncestorState());
    await state.storage.flush();
    const synced = await loadFresh();
    expect(synced.ancestor).toBe(synced.local);

    const [team, otherTeam] = state.getLocalState().teams;
    state.replaceTeam(team.id, { ...team, name: 'Edited' });
    await state.storage.flush();
    const { local, ancestor } = await loadFresh();
    expect(local.teams[0].name).toEqual('Edited');
    expect(ancestor.teams[0].name).toEqual(team.name);
    expect(ancestor.teams[0].games).toBe(local.teams[0].games);
    expect(ancestor.teams.find((t) => t.id === otherTeam.id)).toBe(
      local.teams.find((t) => t.id === otherTeam.id)
    );
  });

  it('loads a state that was never synced', async () => {
    const empty = clone(new GlobalState().getLocalState());
    state.storage.saveDbState(state.getLocalState(), empty);
    await state.storage.flush();
    const diff = vi.spyOn(ProllyTreeStore.prototype, 'diff');
    const saved = await loadFresh();
    expect(saved.local).toEqual(state.getLocalState());
    expect(saved.ancestor).toEqual(empty);
    expect(diff).not.toHaveBeenCalled(); // It would have to look at everything
    diff.mockRestore();
  });

  it('never combines a local state and ancestor from different saves', async () => {
    const otherTab = new ProllyTreeStorage();
    await otherTab.initialize();
    const diff = otherTab.store.diff.bind(otherTab.store);
    otherTab.store.diff = async (...args) => {
      otherTab.store.diff = diff;
      // The local state has been read, the ancestor hasn't
      const { id } = state.addTeam('Newer');
      state.setAncestorState(clone(state.getLocalState()));
      const changes = [['teams', id]];
      state.storage.saveDbState(
        state.getLocalState(),
        state.getAncestorState(),
        { local: changes, ancestor: changes }
      );
      await state.storage.flush();
      return await diff(...args);
    };
    const saved = await otherTab.getDbState();
    expect(saved.local).toEqual(clone(state.getLocalState()));
    expect(saved.ancestor).toEqual(clone(state.getAncestorState()));
  });

  it('ignores saves until it is initialized, since they would replace what is stored', async () => {
    const opening = new ProllyTreeStorage();
    const empty = { ...clone(state.getLocalState()), teams: [], players: [] };
    opening.saveDbState(empty, empty);
    await opening.initialize();
    const { local } = await opening.getDbState();
    expect(local).toEqual(clone(state.getLocalState()));
  });

  it('does not leave old data behind', async () => {
    const count = async () =>
      (await state.storage.store.adapter.listBlobs('')).length;
    const team = state.getAllTeams()[0];
    const before = await count();
    for (let i = 0; i < 30; i++) {
      state.replaceTeam(team.id, { ...team, name: `Name ${i}` });
      await state.storage.flush();
    }
    expect(await count()).toEqual(before);
  });

  it('never leaves a half replaced state', async () => {
    const before = await loadFresh();
    const { store } = state.storage;
    const put = store.put.bind(store);
    store.put = async (key, value) => {
      if (key.endsWith('ancestor')) throw new Error('The browser was closed');
      return await put(key, value);
    };
    state.deleteAllData();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await state.storage.flush();
    expect(await loadFresh()).toEqual(before);

    // And it's saved after all if we do get another chance, even without another edit
    store.put = put;
    await expectSaved();
  });

  it('writes to the local state before the ancestor', async () => {
    const { store } = state.storage;
    const patched = [];
    const patchStore = store.patch.bind(store);
    store.patch = async (key, ops) => {
      patched.push(key.split('-')[1]);
      return await patchStore(key, ops);
    };
    const local = clone(state.getLocalState());
    local.players[0].name = 'X';
    const changes = [['players', local.players[0].id]];
    state.storage.saveDbState(local, clone(local), {
      local: changes,
      ancestor: changes,
    });
    await state.storage.flush();
    expect(patched).toEqual(['local', 'ancestor']);
  });

  it('saves everything if the changes can not be applied', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.storage.store.patch = async () => {
      throw new Error('Nope');
    };
    state.addTeam('T');
    await expectSaved();
  });

  it('does not save something invalid', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = await loadFresh();
    const game = state.getAllTeams()[0].games[0];
    state._edit(() => {
      state._getMutableGame(game.id).date = 'not a number';
    });
    await state.storage.flush();
    expect(await loadFresh()).toEqual(before);
  });

  it('can be turned on and off without losing anything', async () => {
    globalThis.indexedDB = new IDBFactory();
    const classic = new IndexedDBStorage();
    await classic.initialize();
    const local = clone(state.getLocalState());
    local.teams[0].name = 'Not synced yet';
    const ancestor = clone(state.getAncestorState());
    classic.saveDbState(local, ancestor);
    await classic.flush();

    expect(await loadFresh(ProllyTreeStorage)).toEqual({ local, ancestor });

    const prolly = new ProllyTreeStorage();
    await prolly.initialize();
    await prolly.getDbState();
    local.teams[0].name = 'Edited';
    prolly.saveDbState(local, ancestor, {
      local: [['teams', local.teams[0].id]],
      ancestor: [],
    });
    await prolly.flush();

    expect(await loadFresh(IndexedDBStorage)).toEqual({ local, ancestor });
    expect(await loadFresh(IndexedDBStorage)).toEqual({ local, ancestor });
    expect(await loadFresh(ProllyTreeStorage)).toEqual({ local, ancestor });
  });

  it('does not save an edit after all once it is cleared', async () => {
    state.addTeam('Not being saved yet');
    state.storage.clearStorage();
    await state.storage.flush();
    expect(await loadFresh()).toBeUndefined();
  });

  it('forgets everything when cleared', async () => {
    state.addTeam('Still being saved');
    void state.storage.flush();
    state.storage.clearStorage();
    await state.storage.flush();
    expect(await loadFresh()).toBeUndefined();
  });
});

describe('The setting that turns it on', () => {
  const openUrl = (search) => vi.stubGlobal('location', { search });

  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    localStorage.clear();
    openUrl('?prollyTreeStorage=on');
  });

  afterEach(() => vi.unstubAllGlobals());

  it('is remembered by a browser that has never opened the app', async () => {
    await createBrowserStorage().initialize();
    openUrl('');
    expect(isProllyTreeStorageEnabled()).toEqual(true);
  });

  it('is on unless it was turned off', () => {
    localStorage.clear();
    openUrl('');
    expect(createBrowserStorage()).toBeInstanceOf(ProllyTreeStorage);
    openUrl('?prollyTreeStorage=off');
    expect(createBrowserStorage()).toBeInstanceOf(IndexedDBStorage);
    openUrl('');
    expect(createBrowserStorage()).toBeInstanceOf(IndexedDBStorage);
  });

  it('keeps using the old storage as long as the state can not be moved', async () => {
    const classic = new IndexedDBStorage();
    await classic.initialize();
    const synced = clone(
      new GlobalState(new StateContainer(mockData)).getLocalState()
    );
    const saved = clone(synced);
    saved.teams[0].name = 'Not synced yet';
    classic.saveDbState(saved, synced);
    await classic.flush();

    const open = async () => {
      const app = new GlobalState(undefined, undefined, createBrowserStorage());
      app.scheduleSync = () => {};
      await app.initialize();
      return app;
    };
    const put = vi
      .spyOn(ProllyTreeStore.prototype, 'put')
      .mockRejectedValue(new Error('QuotaExceededError'));
    let app = await open();
    expect(app.storage).toBeInstanceOf(IndexedDBStorage);
    expect(app.getLocalState().teams[0].name).toEqual('Not synced yet');
    app.addTeam('Added');
    await app.storage.flush();
    put.mockRestore();

    app = await open();
    expect(app.storage).toBeInstanceOf(ProllyTreeStorage);
    expect(app.getLocalState().teams[0].name).toEqual('Not synced yet');
    expect(app.getAllTeams().map((team) => team.name)).toContain('Added');
    expect(app.getAncestorState()).toEqual(synced);
  });

  it('is remembered after logging out', async () => {
    const storage = createBrowserStorage();
    expect(storage).toBeInstanceOf(ProllyTreeStorage);
    await storage.initialize();
    storage.saveDbState(clone(mockData), clone(mockData));
    await storage.flush();
    storage.clearStorage();
    await storage.flush();
    openUrl('');

    const reopened = createBrowserStorage();
    await reopened.initialize();
    expect(await reopened.getDbState()).toBeUndefined();
    expect(isProllyTreeStorageEnabled()).toEqual(true);
  });

  it('is kept when old data is deleted from localStorage', async () => {
    localStorage.setItem('SCHEMA_VERSION', '1');
    localStorage.setItem('LOCAL_DB_STATE', '{}');
    await createBrowserStorage().initialize();
    expect(localStorage.getItem('SCHEMA_VERSION')).toBeNull();
    expect(localStorage.getItem('LOCAL_DB_STATE')).toBeNull();
    openUrl('');
    expect(isProllyTreeStorageEnabled()).toEqual(true);
  });
});

describe('getChangesFromPatch', () => {
  it.each([
    [['/_teams/$t/_games/$g/_opponent'], [['teams', 't', 'games', 'g']]],
    [['/_teams/$t/_games/$g'], [['teams', 't', 'games', 'g']]],
    [['/_teams/$t/_games/&order/g'], [['teams', 't', 'games']]],
    [['/_teams/$t/_games'], [['teams', 't']]],
    [['/_teams/$t/_name'], [['teams', 't']]],
    [['/_players/#5/_name', '/_players/#5/_gender'], [['players', 5]]],
    [['/_players/$a~1b/_name'], [['players', 'a/b']]],
    [['/_players/&order/x'], [['players']]],
    [['/_account/_optimizers/%1'], [['account']]],
    [['/_teams'], undefined],
    [[''], undefined],
    [[], []],
  ])('%j', (paths, expected) => {
    expect(getChangesFromPatch(paths.map((path) => ({ path })))).toEqual(
      expected
    );
  });
});

describe('findChanges', () => {
  const base = clone(mockData);
  const team = base.teams.find((t) => t.games.length > 1);
  const editTeam = (edit) => ({
    ...base,
    teams: base.teams.map((t) => (t === team ? { ...t, ...edit } : t)),
  });

  it.each([
    ['nothing', () => base, []],
    [
      'something inside of a game',
      () =>
        editTeam({
          games: team.games.map((g, i) => (i ? g : { ...g, lineup: [] })),
        }),
      [['teams', team.id, 'games', team.games[0].id]],
    ],
    ['a team', () => editTeam({ name: 'X' }), [['teams', team.id]]],
    [
      'removed',
      () => ({ ...base, players: base.players.slice(1) }),
      [['players', base.players[0].id]],
    ],
    [
      'replaced by something with another id',
      () => ({
        ...base,
        players: [{ ...base.players[0], id: 'new' }, ...base.players.slice(1)],
      }),
      [['players', 'new'], ['players', base.players[0].id], ['players']],
    ],
    [
      'the order',
      () => ({ ...base, players: [...base.players].reverse() }),
      [['players']],
    ],
    ['the account', () => ({ ...base, account: {} }), [['account']]],
    [
      'unknown, because an id is repeated',
      () => ({ ...base, players: [...base.players, base.players[0]] }),
      undefined,
    ],
  ])('%s', (_name, edit, expected) => {
    expect(findChanges(base, edit())).toEqual(expected);
  });
});

describe('toPlainJson', () => {
  it('does the same as converting to JSON and back', () => {
    const value = { a: undefined, b: [undefined, { c: undefined, d: 1 }, NaN] };
    expect(toPlainJson(value)).toStrictEqual(clone(value));
    expect(toPlainJson(value, clone(value))).toStrictEqual(clone(value));
  });

  it('keeps what does not need converting', () => {
    const value = { a: { b: [1, null, 'x'] }, c: { d: undefined } };
    const plain = toPlainJson(value);
    expect(plain.a).toBe(value.a);
    expect(toPlainJson(plain)).toBe(plain);
  });
});
