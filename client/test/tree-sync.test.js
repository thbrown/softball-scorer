import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { it, describe, expect, beforeEach, afterEach, vi } from 'vitest';
import SharedLib from 'shared-lib';
import dialog from 'dialog';
import { GlobalState } from 'state';
import { ProllyTreeStorage } from '../src/prolly-tree-storage';
import AccountStorage, {
  withAccountStorage,
} from '../../server/src/account-storage';
import DatabaseCallsFileSystem from '../../server/src/database-calls-file-system';
import FileStorageAdapter from '../../server/src/file-storage-adapter';
import mockData from './mock.json';

// It would load the server's config
vi.mock('../../server/src/logger', () => ({
  default: { log() {}, warn() {}, error() {} },
}));

const clone = (v) => JSON.parse(JSON.stringify(v));

/** These use the real server code, except for what's between it and the network */
describe('Syncing by root hash', { timeout: 60000 }, () => {
  let directory, server, accountId, requests, onRequest, onResponse;

  const send = async (client, url, json) => {
    if (url !== 'server/sync/tree') throw new Error(`Not allowed: ${url}`);
    const body = JSON.parse(json);
    requests.push(body);
    await onRequest(client, body);
    try {
      const result = clone(
        await server.treeSync.sync(accountId, client.deviceId, body)
      );
      await onResponse(client, result);
      return { status: 200, body: result };
    } catch (e) {
      if (!e.statusCode) throw e;
      return { status: e.statusCode };
    }
  };

  const openApp = async (deviceId, indexedDB = new IDBFactory()) => {
    globalThis.indexedDB = indexedDB;
    const client = new GlobalState(
      undefined,
      undefined,
      new ProllyTreeStorage()
    );
    client.scheduleSync = () => {};
    client.deviceId = deviceId;
    client.requestAuth = (_method, url, json) => send(client, url, json);
    await client.initialize();
    await client.storage.store.adapter.listBlobs(''); // It's opened when it's first used
    return client;
  };

  const getServerState = async () => await server.getClientState(accountId);
  const expectInSync = async (client) => {
    const state = await getServerState();
    expect(clone(client.getLocalState())).toEqual(state);
    expect(clone(client.getAncestorState())).toEqual(state);
  };
  const downloads = () => requests.filter((r) => r.ancestorHash === null);

  beforeEach(async () => {
    requests = [];
    onRequest = onResponse = () => {};
    localStorage.clear();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'client-tree-sync-'));
    server = withAccountStorage(
      new DatabaseCallsFileSystem(path.join(directory, 'database')),
      new AccountStorage(new FileStorageAdapter(path.join(directory, 'tree')))
    );
    const account = await server.signup('a@b.c', 'hash', 'token');
    accountId = account.accountId;
    const state = clone(mockData);
    SharedLib.schemaMigration.updateSchema(null, state, 'client');
    await server.setState(accountId, {
      ...state,
      account,
      metadata: { ...state.metadata, scope: 'full' },
    });
  });

  afterEach(() => fs.rmSync(directory, { recursive: true }));

  it('downloads everything once, and only changes after that', async () => {
    const indexedDB = new IDBFactory();
    let phone = await openApp('phone', indexedDB);
    const laptop = await openApp('laptop');
    for (const client of [phone, laptop]) {
      expect(await client.sync()).toEqual(200);
      await expectInSync(client);
    }
    expect(downloads()).toHaveLength(2);

    phone.addTeam('From the phone');
    expect(await phone.sync()).toEqual(200);
    expect(await laptop.sync()).toEqual(200);
    await expectInSync(phone);
    await expectInSync(laptop);

    // Also after closing the app and editing offline
    phone.addPlayer('Offline', 'F');
    await phone.storage.flush();
    phone = await openApp('phone', indexedDB);
    laptop.addPlayer('Meanwhile', 'M');
    await laptop.sync();
    expect(await phone.sync()).toEqual(200);
    await expectInSync(phone);
    const names = phone.getLocalState().players.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(['Offline', 'Meanwhile']));
    expect(downloads()).toHaveLength(2);
  });

  it('syncs a random mix of edits on several devices, during syncs, and with a bad connection', async () => {
    let seed = 3;
    const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
    const pick = (list) => list[random(list.length || 1)];
    // Only what someone deleted on purpose may be gone at the end
    const added = new Set();
    const mayBeGone = new Set();
    const remove = (games, run) => {
      for (const { plateAppearances } of games) {
        for (const { id } of plateAppearances) mayBeGone.add(id);
      }
      run();
    };
    const edit = (client) => {
      const { teams, players } = client.getLocalState();
      const team = pick(teams);
      const game = team && pick(team.games);
      const pa = game && pick(game.plateAppearances);
      const addToGame = () => {
        if (!game) return;
        const { id } = client.addPlateAppearance(pick(players).id, game.id);
        added.add(id);
      };
      const edits = [
        () => client.addTeam(`T${seed}`),
        () => team && client.addGame(team.id, `G${seed}`),
        () => game && remove([game], () => client.removeGame(game.id)),
        () =>
          random(5) === 0 &&
          team &&
          remove(team.games, () => client.removeTeam(team.id)),
        addToGame,
        addToGame,
        addToGame,
        () => team && client.addGame(team.id, `H${seed}`),
        () => pa && client.updatePlateAppearanceResult(pa, '2B'),
        () =>
          pa &&
          remove([{ plateAppearances: [pa] }], () =>
            client.removePlateAppearance(pa.id)
          ),
        () => client.addPlayer(`P${seed}`, 'F'),
        () => game && client.setGameLineup(game.id, [pick(players).id]),
        () =>
          team && client.replaceTeam(team.id, { ...team, name: `N${seed}` }),
      ];
      pick(edits)();
    };

    const clients = [
      await openApp('a'),
      await openApp('b'),
      await openApp('c'),
    ];
    for (const client of clients) await client.sync();
    const failed = [];
    onRequest = (client) => {
      if (random(3) === 0) edit(client);
      if (random(12) === 0) throw new Error('-1');
    };
    onResponse = (client) => {
      if (random(3) === 0) edit(client);
      if (random(12) === 0) throw new Error('-1');
    };
    for (let i = 0; i < 150; i++) {
      const client = pick(clients);
      client.maxUploadSize = random(4) === 0 ? 300 : 4 * 1024 * 1024;
      for (let n = random(4); n > 0; n--) edit(client);
      const status = await client.sync();
      if (status !== 200) failed.push(status);
    }
    expect(failed.length).toBeGreaterThan(5);
    expect(failed.every((status) => status === -1)).toEqual(true);

    onRequest = onResponse = () => {};
    for (const client of [...clients, ...clients]) {
      expect(await client.sync()).toEqual(200);
    }
    for (const client of clients) await expectInSync(client);
    expect(downloads()).toHaveLength(clients.length);

    const { teams } = await getServerState();
    const kept = new Set(
      teams.flatMap((team) =>
        team.games.flatMap((game) => game.plateAppearances.map((pa) => pa.id))
      )
    );
    const lost = [...added].filter((id) => !kept.has(id) && !mayBeGone.has(id));
    expect(added.size).toBeGreaterThan(20);
    expect(lost).toEqual([]);
  });

  describe('when someone else changed the same thing', () => {
    let phone, laptop, game, player;
    const messages = (client) => client.conflictMessages.splice(0);
    const getGame = (client) => client.getGame(game.id);
    const syncAll = async (...clients) => {
      for (const client of clients) expect(await client.sync()).toEqual(200);
    };
    const expectAllInSync = async () => {
      await syncAll(phone, laptop);
      await expectInSync(phone);
      await expectInSync(laptop);
    };

    beforeEach(async () => {
      // Leaves the messages where we can look at them
      vi.spyOn(dialog, 'is_visible').mockReturnValue(true);
      phone = await openApp('phone');
      laptop = await openApp('laptop');
      await phone.sync();
      player = phone.addPlayer('Al', 'M');
      const team = phone.addTeam('Team');
      game = phone.addGame(team.id, 'Tigers');
      for (let i = 0; i < 3; i++) phone.addPlateAppearance(player.id, game.id);
      await syncAll(phone, laptop);
    });
    afterEach(() => vi.restoreAllMocks());

    it('keeps the first change to a value, however old the second one is', async () => {
      phone.replacePlayer(player.id, { ...player, name: 'Alan' });
      phone.addPlayer('New', 'F');
      laptop.replacePlayer(player.id, { ...player, name: 'Al B', gender: 'F' });
      await syncAll(laptop);
      // The server doesn't remember what the phone has anymore
      const storage = path.join(directory, 'tree');
      for (const file of fs.readdirSync(storage, { recursive: true })) {
        if (String(file).includes('device-')) {
          fs.rmSync(path.join(storage, String(file)), { recursive: true });
        }
      }
      server = withAccountStorage(
        new DatabaseCallsFileSystem(path.join(directory, 'database')),
        new AccountStorage(new FileStorageAdapter(storage))
      );

      await syncAll(phone);
      expect(messages(phone)).toEqual([
        'Player "Al B": name is now "Al B". You had "Alan".',
      ]);
      await expectAllInSync();
      const { players } = phone.getLocalState();
      expect(players.map((p) => p.name)).toEqual(
        expect.arrayContaining(['Al B', 'New'])
      );

      // Now that they've seen it, they can change it
      phone.replacePlayer(player.id, { ...player, name: 'Alan' });
      await expectAllInSync();
      expect(laptop.getPlayer(player.id).name).toEqual('Alan');
      expect([...messages(phone), ...messages(laptop)]).toEqual([]);
    });

    it('does not mix two changes to one plate appearance, but keeps the ones to others', async () => {
      const [first, second] = getGame(phone).plateAppearances;
      phone.updatePlateAppearanceResult(first, '2B');
      phone.updatePlateAppearanceLocation(first, [1, 1]);
      phone.updatePlateAppearanceResult(second, 'HRo');
      laptop.updatePlateAppearanceResult(first, 'Out');
      await syncAll(laptop, phone);
      expect(messages(phone)).toEqual([
        'Plate appearance of Al in game "Tigers": result is now "Out". You had "2B".',
        expect.stringContaining('location was also changed'),
      ]);
      await expectAllInSync();
      const [a, b] = getGame(laptop).plateAppearances;
      expect(a.result).toEqual('Out');
      expect(a.location).toEqual(first.location);
      expect(b.result).toEqual('HRo');
    });

    it('does not delete something that was changed', async () => {
      phone.removeGame(game.id);
      laptop.addPlateAppearance(player.id, game.id);
      await syncAll(laptop, phone);
      expect(messages(phone)).toEqual([
        'Game "Tigers" wasn\'t deleted, because it was changed on another device.',
      ]);
      await expectAllInSync();
      expect(getGame(phone).plateAppearances).toHaveLength(4);

      phone.removeGame(game.id);
      await expectAllInSync();
      expect(getGame(laptop)).toBeFalsy();
    });

    it('restores a deleted game that someone added to, also if two people did', async () => {
      const tablet = await openApp('tablet');
      await tablet.sync();
      const ids = [phone, tablet].map(
        (client) => client.addPlateAppearance(player.id, game.id).id
      );
      laptop.removeGame(game.id);
      await syncAll(laptop, phone, tablet, phone);
      expect(messages(phone)).toHaveLength(1);
      await expectAllInSync();
      const all = getGame(laptop).plateAppearances;
      expect(all.map((pa) => pa.id)).toEqual(expect.arrayContaining(ids));
      expect(all).toHaveLength(5);
    });

    it('does not restore a deleted game for a change to something in it', async () => {
      const [pa] = getGame(phone).plateAppearances;
      phone.updatePlateAppearanceResult(pa, '2B');
      laptop.removeGame(game.id);
      await syncAll(laptop, phone);
      expect(messages(phone)).toEqual([
        expect.stringContaining('was deleted on another device'),
      ]);
      await expectAllInSync();
      expect(getGame(phone)).toBeFalsy();
    });

    it('does not mistake its own changes for those of someone else', async () => {
      const [pa] = getGame(phone).plateAppearances;
      phone.updatePlateAppearanceResult(pa, '1B');
      const newId = phone.addPlateAppearance(player.id, game.id).id;
      onResponse = () => {
        throw new Error('-1');
      };
      expect(await phone.sync()).toEqual(-1);
      onResponse = () => {};
      phone.updatePlateAppearanceResult(
        getGame(phone).plateAppearances[0],
        '3B'
      );
      phone.updatePlateAppearanceResult(
        getGame(phone).plateAppearances.find((v) => v.id === newId),
        '2B'
      );
      await expectAllInSync();
      expect(messages(phone)).toEqual([]);
      const results = getGame(laptop).plateAppearances.map((v) => v.result);
      expect(results).toHaveLength(4);
      expect([results[0], results[3]]).toEqual(['3B', '2B']);
    });

    it('has the same rules for edits that are made during the sync', async () => {
      const [first] = getGame(phone).plateAppearances;
      laptop.updatePlateAppearanceResult(first, 'Out');
      await syncAll(laptop);
      onRequest = () => {
        onRequest = () => {};
        phone.updatePlateAppearanceResult(first, '2B');
      };
      await syncAll(phone);
      expect(messages(phone)).toHaveLength(1);
      expect(getGame(phone).plateAppearances[0].result).toEqual('Out');

      laptop.removeGame(game.id);
      await syncAll(laptop);
      let added;
      onRequest = () => {
        onRequest = () => {};
        added = phone.addPlateAppearance(player.id, game.id);
      };
      await syncAll(phone);
      expect(messages(phone)).toHaveLength(1);
      await expectAllInSync();
      const ids = getGame(laptop).plateAppearances.map((pa) => pa.id);
      expect(ids).toHaveLength(4);
      expect(ids).toContain(added.id);
    });

    it('combines changes that do not affect each other', async () => {
      const added = [phone, laptop].map(
        (client) => client.addPlateAppearance(player.id, game.id).id
      );
      const [first] = getGame(phone).plateAppearances;
      phone.removePlateAppearance(first.id); // Moves the others up
      phone.setScoreAdjustment(getGame(phone), 1, 1, 'scoreThem');
      laptop.setScoreAdjustment(getGame(laptop), 2, 1, 'scoreThem');
      await syncAll(laptop, phone);
      await expectAllInSync();
      const { plateAppearances, scoreThem } = getGame(laptop);
      const ids = plateAppearances.map((pa) => pa.id);
      expect(ids).toHaveLength(4);
      expect(ids).toEqual(expect.arrayContaining(added));
      expect(scoreThem).toEqual({ 1: 1, 2: 1 });
      expect(messages(phone)).toEqual([]);
    });

    it('keeps the first of two changes to the order of a lineup', async () => {
      const ids = ['A', 'B', 'C'].map((name) => phone.addPlayer(name, 'F').id);
      phone.setGameLineup(game.id, ids);
      await syncAll(phone, laptop);
      const [a, b, c] = ids;
      phone.setGameLineup(game.id, [c, b, a]);
      laptop.setGameLineup(game.id, [b, a, c]);
      await syncAll(laptop, phone);
      expect(messages(phone)).toEqual([
        expect.stringContaining('the order of the lineup was also changed'),
      ]);
      await expectAllInSync();
      expect(getGame(phone).lineup).toEqual([b, a, c]);
    });
  });

  describe('of a large account', () => {
    const fill = (client) => {
      const template = mockData.teams.flatMap((t) => t.games)[0];
      const large = clone(client.getLocalState());
      for (let t = 0; t < 4; t++) {
        const games = Array.from({ length: 60 }, (_, g) => ({
          ...clone(large.teams[0]?.games[0] ?? template),
          id: `game${t}-${g}`,
          opponent: 'x'.repeat(10000),
        }));
        large.teams.push({ id: `team${t}`, name: `Team ${t}`, games });
      }
      client.setLocalState(large);
    };
    const recordProgress = (client) => {
      const all = [];
      client.syncProgress.subscribe(() => all.push(client.syncProgress.get()));
      return all;
    };
    const expectToIncrease = (numbers) =>
      expect(numbers).toEqual([...numbers].sort((a, b) => a - b));

    it('shows the progress in both directions', async () => {
      const [client, other] = [await openApp('a'), await openApp('b')];
      await client.sync();
      fill(client);
      client.maxUploadSize = 1024 * 1024;
      const { requestAuth } = client;
      client.requestAuth = async (...args) => {
        const [, , body, , , onUploadProgress] = args;
        onUploadProgress?.(body.length / 2);
        return await requestAuth(...args);
      };
      const uploads = recordProgress(client);
      expect(await client.sync()).toEqual(200);
      expect(uploads.at(-1)).toBeUndefined();
      const shown = uploads.slice(0, -1);
      expect(shown.every((p) => p.direction === 'upload')).toEqual(true);
      expect(shown.length).toBeGreaterThan(4);
      expectToIncrease(shown.map((p) => p.fraction));
      expect(shown.at(-1).fraction).toBeGreaterThan(0.6);
      const totals = shown.map((p) => p.total);
      expect(Math.max(...totals) / Math.min(...totals)).toBeLessThan(1.05);

      const downloads = recordProgress(other);
      expect(await other.sync()).toEqual(200);
      expect(downloads.at(-1)).toBeUndefined();
      const fractions = downloads.slice(0, -1).map((p) => p.fraction);
      expect(fractions.length).toBeGreaterThan(1);
      expectToIncrease(fractions);
      expect(fractions[0]).toBeGreaterThan(0.1);
      expect(fractions[0]).toBeLessThan(0.7);
      expect(fractions.at(-1)).toBeGreaterThan(0.6);
      await expectInSync(other);

      uploads.length = 0;
      client.addTeam('Small');
      await client.sync();
      expect(uploads).toEqual([]);
    });

    it('continues a download where it lost the connection', async () => {
      const [client, other] = [await openApp('a'), await openApp('b')];
      await client.sync();
      fill(client);
      await client.sync();

      const pages = () =>
        requests.filter((r) => r.page).map((r) => r.page.after);
      requests = [];
      onRequest = () => {
        if (pages().length === 2) throw new Error('-1');
      };
      expect(await other.sync()).toEqual(-1);
      expect(other.syncProgress.get()).toBeUndefined();
      const [firstPage, lostPage] = pages();
      onRequest = () => {};
      requests = [];
      expect(await other.sync()).toEqual(200);
      expect(pages()[0]).toEqual(lostPage);
      expect(pages()).not.toContain(firstPage);
      await expectInSync(other);
    });

    it('starts over if the account changed since the connection was lost', async () => {
      const [client, other] = [await openApp('a'), await openApp('b')];
      await client.sync();
      fill(client);
      await client.sync();
      onRequest = (from, body) => {
        if (from === other && body.page) throw new Error('-1');
      };
      expect(await other.sync()).toEqual(-1);
      onRequest = () => {};
      client.addTeam('Meanwhile');
      await client.sync();
      expect(await other.sync()).toEqual(200);
      await expectInSync(other);
    });
  });

  it('goes back to what the server has if it did not accept an edit', async () => {
    const client = await openApp('a');
    await client.sync();
    const [{ id }] = client.getLocalState().teams;
    client._edit(() => {
      const team = client.getLocalState().teams[0];
      team.name = 'Allowed';
      team.publicIdEnabled = true; // Only the server can do this
    });
    expect(await client.sync()).toEqual(200);
    await expectInSync(client);
    expect(client.getTeam(id).name).toEqual('Allowed');
    expect(client.getTeam(id).publicIdEnabled).not.toEqual(true);
    expect(downloads()).toHaveLength(1);
  });

  it('downloads everything again if something went wrong', async () => {
    const other = await openApp('b');
    await other.sync();
    const client = await openApp('a');
    await client.sync();
    other.addTeam('Other');
    await other.sync();
    requests = [];
    client.addTeam('Unsynced');
    let isBroken = true;
    onResponse = (_client, response) => {
      if (isBroken) response.hash = 'wrong';
      isBroken = false;
    };
    expect(await client.sync()).toEqual(200);
    await expectInSync(client);
    expect((await getServerState()).teams.map((t) => t.name)).toContain(
      'Unsynced'
    );
    expect(downloads()).toHaveLength(1);
  });

  it('downloads everything again if a correction does not help either', async () => {
    const client = await openApp('a');
    await client.sync();
    client._edit(() => {
      const team = client.getLocalState().teams[0];
      team.name = 'Allowed';
      team.publicIdEnabled = true; // Only the server can do this
    });
    onResponse = (_client, response) => {
      if (requests.at(-1).page) response.patch = [];
    };
    expect(await client.sync()).toEqual(200);
    await expectInSync(client);
    expect(downloads()).toHaveLength(2);
  });

  it('tries again later if another tab synced in the middle of a download', async () => {
    const [client, other] = [await openApp('a'), await openApp('b')];
    await other.sync();
    const { sync } = server.treeSync;
    server.treeSync.sync = async (id, deviceId, body) => {
      if (body.page)
        throw Object.assign(new Error('Gone'), { statusCode: 409 });
      return {
        ...(await sync.call(server.treeSync, id, deviceId, body)),
        next: 'x',
      };
    };
    let isScheduled = false;
    client.scheduleSync = () => (isScheduled = true);
    expect(await client.sync()).toEqual(503);
    expect(isScheduled).toEqual(true);
    server.treeSync.sync = sync;
    expect(await client.sync()).toEqual(200);
    await expectInSync(client);
  });

  it('does not mistake what another tab saved for its own', async () => {
    const indexedDB = new IDBFactory();
    const tab = await openApp('a', indexedDB);
    await tab.sync();
    const otherTab = await openApp('a', indexedDB);
    const { storage } = tab;
    const hash = await storage.getAncestorHash(tab.getAncestorState());
    expect(hash).toBeTruthy();
    expect(
      await storage.getAncestorHash(clone(tab.getAncestorState()))
    ).toEqual(null);

    otherTab.addTeam('Other');
    await otherTab.sync();
    expect(await storage.getAncestorHash(tab.getAncestorState())).toEqual(null);
    tab.addTeam('Mine');
    expect(await tab.sync()).toEqual(200);
    await expectInSync(tab);
    expect(tab.getAllTeams().map((t) => t.name)).toEqual(
      expect.arrayContaining(['Other', 'Mine'])
    );
  });

  it.each([
    ['the server does not support it', () => ({ status: 404 })],
    [
      'it keeps failing',
      async (...args) => {
        const response = await send(...args);
        if (response.body) response.body.hash = 'wrong';
        return response;
      },
    ],
  ])('syncs the regular way if %s', async (_name, sendTree) => {
    const client = await openApp('a');
    const urls = [];
    client.requestAuth = async (_method, url, json) => {
      urls.push(url);
      if (url !== 'server/sync') return await sendTree(client, url, json);
      const { patch } = JSON.parse(json);
      await server.patchState(patch, accountId);
      const base = await getServerState();
      return {
        status: 200,
        body: { base, checksum: SharedLib.commonUtils.getHash(base) },
      };
    };
    client.addTeam('Mine');
    expect(await client.sync()).toEqual(200);
    await expectInSync(client);
    expect(urls.length).toBeLessThan(5);

    client.addTeam('Mine too');
    urls.length = 0;
    expect(await client.sync()).toEqual(200);
    await expectInSync(client);
    expect(urls).toEqual(['server/sync']);
  });

  it('still works after an update of the app upgrades what is stored', async () => {
    const indexedDB = new IDBFactory();
    let client = await openApp('a', indexedDB);
    await client.sync();
    client.addTeam('Unsynced');
    await client.storage.flush();
    // Make it look like something older
    const { store } = client.storage;
    const slot = await client.storage.getSlot();
    for (const name of ['local', 'ancestor']) {
      await store.patch(
        `state/${slot}-${name}`,
        '[{"op":"replace","path":"/_metadata/_version","value":5}]'
      );
    }

    client = await openApp('a', indexedDB);
    expect(client.getLocalState().metadata.version).toEqual(
      SharedLib.schemaMigration.CURRENT_VERSION
    );
    const saved = await store.get(
      `state/${await client.storage.getSlot()}-ancestor`
    );
    expect(saved._metadata._version).toEqual(
      SharedLib.schemaMigration.CURRENT_VERSION
    );
    expect(await client.sync()).toEqual(200);
    await expectInSync(client);
    expect(client.getAllTeams().map((t) => t.name)).toContain('Unsynced');
  });
});
