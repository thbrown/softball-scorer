import { test, describe, beforeEach, afterEach, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MemoryStorageAdapter, ProllyTreeStore } from 'prolly-tree-store';
import SharedLib from 'shared-lib';
import AccountStorage, { withAccountStorage } from '../src/account-storage';
import DatabaseCallsFileSystem from '../src/database-calls-file-system';
import FileStorageAdapter from '../src/file-storage-adapter';

const { diff } = SharedLib.objectMerge;
const { applyStoredPatch, toStored } = SharedLib.storedFormat;
const clone = (value: any) => JSON.parse(JSON.stringify(value));
const EMPTY = { teams: [], players: [], optimizations: [] };

let directory: string;
let accounts: AccountStorage;
let database: DatabaseCallsFileSystem;
let accountId: string;
const at = (name: string) => path.join(directory, name);

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-sync-'));
  accounts = new AccountStorage(new FileStorageAdapter(at('tree')));
  database = withAccountStorage(
    new DatabaseCallsFileSystem(at('database')),
    accounts
  );
  ({ accountId } = await database.signup('a@b.c', 'secretHash', 'tokenHash'));
  const account = JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        '../../shared-lib/test/data/migration-test-data.json'
      ),
      'utf-8'
    )
  );
  SharedLib.schemaMigration.updateSchema(null, account, 'full');
  Object.assign(account.account, await database.getAccountById(accountId));
  await database.setState(accountId, account);
});
afterEach(() => fs.rmSync(directory, { recursive: true }));

/** What the browser's root hash would be */
const getHash = async (state: any) =>
  await new ProllyTreeStore({ adapter: new MemoryStorageAdapter() }).put(
    ProllyTreeStore.asKey('state'),
    toStored(state)
  );
const getServerState = async () => await database.getClientState(accountId);

/** Does what the browser does */
class Device {
  local: any = EMPTY;
  ancestor: any = EMPTY;
  hash: string | null = null;
  receivedPages = 0;
  corrections = 0;
  constructor(readonly id: string) {}

  async request(request: any) {
    // Like it would after going through JSON
    return clone(
      await database.treeSync!.sync(accountId, this.id, clone(request))
    );
  }

  edit(change: (state: any) => void) {
    this.local = clone(this.local);
    change(this.local);
  }

  async sync({ loseResponse = false } = {}) {
    const patch = diff(this.ancestor, this.local);
    let response = await this.request({ ancestorHash: this.hash, patch });
    if (loseResponse) return;
    if (!response.patch && (await getHash(this.local)) !== response.hash) {
      // The server didn't accept everything as we sent it
      this.corrections++;
      response = await this.request({
        ancestorHash: this.hash,
        page: { hash: response.hash },
      });
    }

    if (response.patch) {
      const received = response.patch;
      this.receivedPages = 1;
      while (response.next) {
        response = await this.request({
          ancestorHash: response.baseHash,
          page: { hash: response.hash, after: response.next },
        });
        received.push(...response.patch);
        this.receivedPages++;
      }
      this.ancestor = await applyStoredPatch(
        response.baseHash === null ? null : this.ancestor,
        received
      );
    } else {
      this.ancestor = this.local;
    }
    this.local = this.ancestor;
    this.hash = response.hash;
    expect(await getHash(this.ancestor)).toEqual(this.hash);
  }
}

/** Lists the files that are read and written while running something */
const measure = async (run: () => Promise<unknown>) => {
  const requests: string[] = [];
  const spies = (['readBlobVersioned', 'persistBlob'] as const).map((name) => {
    const original: any = FileStorageAdapter.prototype[name];
    return vi
      .spyOn(FileStorageAdapter.prototype, name)
      .mockImplementation(async function (this: any, ...args: any[]) {
        requests.push(
          `${name === 'persistBlob' ? 'write' : 'read'} ${args[0]}`
        );
        return await original.apply(this, args);
      });
  });
  await run();
  for (const spy of spies) spy.mockRestore();
  return {
    reads: requests.filter((request) => request.startsWith('read')),
    writes: requests.filter((request) => request.startsWith('write')),
  };
};

describe('Tree sync', { timeout: 60000 }, () => {
  test('downloads the account the first time, and nothing after that', async () => {
    const device = new Device('a');
    await device.sync();
    expect(device.local).toEqual(await getServerState());
    expect(device.receivedPages).toEqual(1);

    device.receivedPages = 0;
    device.edit((state) => (state.teams[0].name = 'Mine'));
    await device.sync();
    expect(device.receivedPages).toEqual(0);
    expect((await getServerState()).teams[0].name).toEqual('Mine');
  });

  test('ends up with the same account as the regular sync, whatever several devices do', async () => {
    const regular = new DatabaseCallsFileSystem(at('regular'));
    const full: any = (await accounts.read(accountId)).content;
    await regular.setState(accountId, clone(full));

    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const pick = (list: any[]) => list[random(list.length || 1)];
    const move = (list: any[]) =>
      list.length && list.splice(random(list.length), 0, list.pop());
    const newGame = () => ({
      ...clone(full.teams[0].games[0]),
      id: `g${seed}`,
    });
    const editRandomly = (state: any) => {
      const team = pick(state.teams);
      const game = team && pick(team.games);
      const pa = game && pick(game.plateAppearances);
      const edits = [
        () => state.teams.push({ id: `t${seed}`, name: 'N', games: [] }),
        () =>
          state.teams.unshift({
            id: `t${seed}`,
            name: 'N',
            games: [newGame()],
          }),
        () => team && (team.name = `Name ${seed}`),
        () => team && team.games.splice(random(3), 0, newGame()),
        () => team && team.games.splice(random(team.games.length || 1), 1),
        () => random(4) === 0 && state.teams.splice(random(3), 1),
        () => random(4) === 0 && team && (team.games = []),
        () => game && (game.opponent = `Opponent ${seed}`),
        () =>
          game && (game.lineup = random(2) ? [] : [...game.lineup].reverse()),
        () => game && game.plateAppearances.pop(),
        () => game && move(game.plateAppearances),
        () => pa && (pa.result = pick(['1B', '2B', 'Out'])),
        () => pa && (pa.location = { x: seed % 9, y: 1 }),
        () => team && move(team.games),
        () => move(state.players),
        () => pick(state.players) && (pick(state.players).name = `P${seed}`),
        () => (state.account.optimizers = [random(3)]),
      ];
      pick(edits)();
    };

    const devices = ['a', 'b', 'c'].map((id) => new Device(id));
    for (const device of devices) await device.sync();
    for (let i = 0; i < 100; i++) {
      const device = pick(devices);
      device.edit((state) => {
        for (let n = random(4); n > 0; n--) editRandomly(state);
      });
      await regular.patchState(
        clone(diff(device.ancestor, device.local)),
        accountId
      );
      await device.sync({ loseResponse: random(8) === 0 });
      expect(await getServerState(), `step ${i}`).toEqual(
        await regular.getClientState(accountId)
      );
    }
    for (const device of devices) {
      await device.sync();
      expect(device.local).toEqual(await getServerState());
      expect(device.corrections).toEqual(0); // They only cost time, but they shouldn't be needed for normal edits
    }
  });

  test('only sends what changed, also after a response got lost', async () => {
    const [a, b] = [new Device('a'), new Device('b')];
    await a.sync();
    await b.sync();
    a.edit((state) => (state.teams[0].name = 'From a'));
    await a.sync();

    b.edit((state) => (state.players[0].name = 'From b'));
    await b.sync({ loseResponse: true });
    const response = await b.request({ ancestorHash: b.hash });
    expect(response.baseHash).toEqual(b.hash);
    expect(response.patch).toHaveLength(2);
    await b.sync();
    expect(b.local.teams[0].name).toEqual('From a');
    expect(b.local).toEqual(await getServerState());
  });

  test('keeps everything when devices sync at the same time', async () => {
    const devices = ['a', 'b', 'c', 'd'].map((id) => new Device(id));
    for (const device of devices) await device.sync();
    for (const device of devices) {
      const { id } = device;
      device.edit((state) =>
        state.teams.push({ id: `team-${id}`, name: `From ${id}`, games: [] })
      );
    }
    await Promise.all(devices.map((device) => device.sync()));
    for (const device of devices) {
      await device.sync();
      expect(device.local).toEqual(await getServerState());
      expect(device.corrections).toEqual(0);
    }
    const { teams } = await getServerState();
    expect(teams.map((t: any) => t.name)).toEqual(
      expect.arrayContaining(['From a', 'From b', 'From c', 'From d'])
    );
  });

  test.each(['patch', 'snapshot'] as const)(
    'notices if another device syncs right before it calls %s',
    async (method) => {
      const [a, b] = [new Device('a'), new Device('b')];
      await a.sync();
      await b.sync();
      const add = (device: Device) =>
        device.edit((state) =>
          state.teams.push({ id: device.id, name: device.id, games: [] })
        );
      add(a);
      add(b);
      const original: any = ProllyTreeStore.prototype[method];
      const spy = vi
        .spyOn(ProllyTreeStore.prototype, method)
        .mockImplementation(async function (this: any, ...args: any[]) {
          spy.mockRestore();
          await b.sync();
          return await original.apply(this, args);
        });
      await a.sync();
      // If it was after a's edit was saved, then a gets it the next time
      await a.sync();
      expect(a.local).toEqual(await getServerState());
      expect(
        a.local.teams
          .slice(-2)
          .map((t: any) => t.id)
          .sort()
      ).toEqual(['a', 'b']);
      expect(a.corrections).toEqual(0);
    }
  );

  test('only sends what changed after logging in again, which looks like another device', async () => {
    const [a, b] = [new Device('a'), new Device('b')];
    await a.sync();
    await b.sync();
    const again = Object.assign(new Device('a2'), {
      local: a.local,
      ancestor: a.ancestor,
      hash: a.hash,
    });
    await again.sync();
    b.edit((state) => (state.teams[0].name = 'From b'));
    await b.sync();
    const { baseHash } = await again.request({ ancestorHash: again.hash });
    expect(baseHash).toEqual(a.hash);
  });

  test('upgrades accounts that were saved by an older version', async () => {
    await accounts.store.patch(
      `${accountId}/current` as any,
      '[{"op":"replace","path":"/_metadata/_version","value":5}]' as any
    );
    const device = new Device('a');
    await device.sync();
    expect(device.local.metadata.version).toEqual(
      SharedLib.schemaMigration.CURRENT_VERSION
    );
  });

  test('sends large accounts in pages, which stay the same if someone else syncs in between', async () => {
    const [a, b] = [new Device('a'), new Device('b')];
    await a.sync();
    a.edit((state) => {
      for (let i = 0; i < 60; i++) {
        state.optimizations.push({
          ...state.optimizations[0],
          status: undefined, // Clients may not set these
          pause: undefined,
          id: `large${i}`,
          name: 'x'.repeat(150000),
        });
      }
    });
    await a.sync();

    const { request } = b;
    b.request = async (body) => {
      const response = await request.call(b, body);
      a.edit((state) => (state.teams[0].name += '!'));
      await a.sync();
      return response;
    };
    await b.sync();
    expect(b.receivedPages).toBeGreaterThan(2);
    b.request = request;
    await b.sync();
    expect(b.local).toEqual(a.local);
  });

  test('can still explain a difference that the client did not expect', async () => {
    const device = new Device('a');
    await device.sync();
    const ancestorHash = device.hash;
    device.edit((state) => (state.teams[0].name = 'Mine'));
    await device.sync();
    const { patch } = await device.request({
      ancestorHash,
      page: { hash: device.hash },
    });
    expect(patch).toHaveLength(1);
    await expect(
      device.request({ ancestorHash, page: { hash: 'something else' } })
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  test('reads and writes little of a large account', async () => {
    const [a, b] = [new Device('a'), new Device('b')];
    await a.sync();
    a.edit((state) => {
      const template = state.teams.flatMap((t) => t.games)[0];
      for (let i = 0; i < 400; i++) {
        state.teams[0].games.push({ ...template, id: `game${i}` });
      }
    });
    await a.sync();
    await b.sync();

    const edit = async () => {
      a.edit((state) => (state.teams[0].games[200].opponent += '!'));
      await a.sync();
    };
    const sent = await measure(edit);
    // Requests are what takes time: the three root pointers, the changed chunks, and the two pointers to the new version
    expect(sent.reads).toHaveLength(3);
    expect(sent.writes.length).toBeLessThan(6);
    const received = await measure(() => b.sync());
    expect(b.local).toEqual(a.local);
    expect(received.reads).toHaveLength(3);
    expect(received.writes).toHaveLength(1);

    // Without anything in memory it still only reads a few chunks
    accounts = new AccountStorage(new FileStorageAdapter(at('tree')));
    withAccountStorage(database, accounts);
    expect((await measure(edit)).reads.length).toBeLessThan(12);
  });

  test('does not let clients change what only the server may change, or save something invalid', async () => {
    const device = new Device('a');
    await device.sync();
    const send = async (op: any) =>
      await device.request({ ancestorHash: device.hash, patch: [op] });
    await send({ op: 'replace', path: '/_account/_email', value: 'x@y.z' });
    await send({ op: 'replace', path: '/_account/_passwordHash', value: 'x' });
    expect((await database.getAccountById(accountId)) as any).toMatchObject({
      email: 'a@b.c',
      passwordHash: expect.not.stringMatching(/^x$/),
    });

    const team = device.local.teams[0].id;
    for (const op of [
      { op: 'replace', path: `/_teams/$${team}/_name`, value: 5 },
      { op: 'remove', path: `/_teams/$${team}/_name` },
      { op: 'add', path: '/_teams/$new', value: {} },
      { op: 'add', path: '/_players/$new', value: { _name: 'No gender' } },
      { op: 'add', path: '/_unknown', value: 1 },
    ]) {
      await expect(send(op), JSON.stringify(op)).rejects.toThrow();
    }
    expect(await getServerState()).toEqual(device.local);
  });

  test('deletes old data, but only after a while', async () => {
    const device = new Device('a');
    await device.sync();
    for (let i = 0; i < 20; i++) {
      device.edit((state) => (state.teams[0].name = `Name ${i}`));
      await device.sync();
    }
    const count = async () => (await accounts.adapter.listBlobs!('')).length;
    const before = await count();
    const gcOptions = { graceMs: -60000, settleMs: 0 };
    await accounts.cleanUp(Date.now(), gcOptions);
    expect(await count()).toEqual(before);

    const hour = 60 * 60 * 1000;
    await accounts.cleanUp(Date.now() + 3 * hour, gcOptions);
    expect(await count()).toBeLessThan(before - 20);
    // The device still only gets what changed
    const { baseHash } = await device.request({
      ancestorHash: device.hash,
      patch: diff(
        { teams: [] },
        { teams: [{ id: 'x', name: 'X', games: [] }] }
      ),
    });
    expect(baseHash).toBeUndefined();
    await device.sync();
    expect(device.local).toEqual(await getServerState());

    await accounts.cleanUp(Date.now() + 100 * 24 * hour, gcOptions);
    expect(
      await accounts.adapter.listBlobs!(`__root__/${accountId}/`)
    ).toHaveLength(1);
    await device.sync();
    expect(device.local).toEqual(await getServerState());
  });

  test('leaves nothing behind when an account is deleted', async () => {
    ({ accountId } = await database.signup('c@d.e', 'hash', 'token'));
    await new Device('a').sync();
    await database.deleteAccount(accountId);
    const left = await accounts.adapter.listBlobs!('');
    expect(left.filter((key) => key.includes(accountId))).toEqual([]);
  });
});
