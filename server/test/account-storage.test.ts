import { test, describe, beforeEach, afterEach, expect } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import SharedLib from 'shared-lib';
import AccountStorage, { withAccountStorage } from '../src/account-storage';
import { convert, convertBack, verify } from '../src/account-conversion';
import { openAdapter, openJsonAccounts } from '../src/account-locations';
import DatabaseCallsFileSystem from '../src/database-calls-file-system';

const { diff } = SharedLib.objectMerge;
const clone = (value: any) => JSON.parse(JSON.stringify(value));
const oldAccount = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, '../../shared-lib/test/data/migration-test-data.json'),
    'utf-8'
  )
);

let directory: string;
let accounts: AccountStorage;
const at = (name: string) => path.join(directory, name);

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-'));
  accounts = new AccountStorage(openAdapter(at('tree')));
});
afterEach(() => fs.rmSync(directory, { recursive: true }));

describe('Account storage', { timeout: 60000 }, () => {
  let database: DatabaseCallsFileSystem;
  let accountId: string;

  beforeEach(async () => {
    database = withAccountStorage(
      new DatabaseCallsFileSystem(at('database')),
      accounts
    );
    ({ accountId } = await database.signup('a@b.c', 'secretHash', 'tokenHash'));
  });

  const addTeam = async (id: string) =>
    await database.patchState(
      diff(
        { teams: [] } as any,
        { teams: [{ id, name: id, games: [] }] } as any
      ),
      accountId
    );

  test('does the same as storing accounts as JSON', async () => {
    const jsonDatabase = new DatabaseCallsFileSystem(at('json'));
    const full = clone(oldAccount);
    SharedLib.schemaMigration.updateSchema(null, full, 'full');
    await jsonDatabase.setState(accountId, clone(full));
    await database.setState(accountId, clone(full));

    let seed = 5;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let client = await database.getClientState(accountId);
    for (let i = 0; i < 40; i++) {
      const edited = clone(client);
      const team = edited.teams[random(edited.teams.length)];
      const game = team.games[random(team.games.length || 1)];
      const kind = random(6);
      if (kind === 0)
        edited.teams.push({ id: `t${i}`, name: 'New', games: [] });
      else if (kind === 1) team.name = `Name ${i}`;
      else if (game && kind === 2)
        team.games.splice(team.games.indexOf(game), 1);
      else if (game && kind === 3) game.plateAppearances.pop();
      else if (game && kind === 4) game.lineup = [...game.lineup].reverse();
      else if (game) game.opponent = `Opponent ${i}`;

      const patch = diff(client, edited);
      await jsonDatabase.patchState(clone(patch), accountId);
      await database.patchState(clone(patch), accountId);
      client = await database.getClientState(accountId);
      expect(client).toEqual(await jsonDatabase.getClientState(accountId));
    }
    expect(client).not.toEqual(oldAccount);
  });

  test('keeps private fields out of what clients have, so that root hashes can match', async () => {
    const stored = JSON.stringify(
      await accounts.store.get(`${accountId}/current` as any)
    );
    expect(stored).not.toContain('secretHash');
    expect(stored).not.toContain('tokenHash');
    const account: any = await database.getAccountById(accountId);
    expect(account.passwordHash).toEqual('secretHash');

    const client = await database.getClientState(accountId);
    const browser = await accounts.store.put(
      'browser/local' as any,
      SharedLib.storedFormat.toStored(client)
    );
    expect(browser).toEqual(
      await accounts.store.getRootHash(`${accountId}/current` as any)
    );
  });

  test('keeps every one of several changes made at once', async () => {
    await Promise.all([
      addTeam('one'),
      addTeam('two'),
      database.setPasswordHashAndExpireToken(accountId, 'newHash'),
      database.confirmEmail(accountId),
    ]);
    const { teams, account }: any = await database.getClientState(accountId);
    expect(teams.map((t) => t.id).sort()).toEqual(['one', 'two']);
    expect(account.emailConfirmed).toEqual(true);
    const full: any = await database.getAccountById(accountId);
    expect(full.passwordHash).toEqual('newHash');
  });

  test('a small change writes little of a large account', async () => {
    const state: any = (await accounts.read(accountId)).content;
    const upToDate = clone(oldAccount);
    SharedLib.schemaMigration.updateSchema(null, upToDate, 'full');
    const [game] = upToDate.teams.flatMap((t) => t.games);
    state.teams = Array.from({ length: 10 }, (_, t) => ({
      id: `t${t}`,
      name: 'T',
      games: Array.from({ length: 60 }, (_, g) => ({
        ...clone(game),
        id: `g${t}x${g}`,
        plateAppearances: Array.from({ length: 50 }, (_, p) => ({
          ...clone(game.plateAppearances[0]),
          id: `pa${t}x${g}x${p}`,
        })),
      })),
    }));
    await database.setState(accountId, state);
    const before = await accounts.adapter.listBlobVersions!('');
    await database.patchState(
      [{ op: 'replace', path: '/_teams/$t5/_name', value: 'Changed' }],
      accountId
    );
    const old = new Set(before.map((b) => b.key + b.version));
    const written = (await accounts.adapter.listBlobVersions!('')).filter(
      (b) => !old.has(b.key + b.version)
    );
    expect(before.length).toBeGreaterThan(20);
    expect(written.length).toBeLessThanOrEqual(4);
  });

  test('deleting an account leaves nothing behind', async () => {
    await addTeam('one');
    await database.deleteAccount(accountId);
    expect(await accounts.adapter.listBlobs!('')).toEqual([]);
    await expect(accounts.read(accountId)).rejects.toMatchObject({ code: 404 });
  });
});

describe('Converting accounts', () => {
  const write = (id: string, content: unknown) => {
    fs.mkdirSync(at('json'), { recursive: true });
    fs.writeFileSync(path.join(at('json'), id), JSON.stringify(content));
  };

  test('there and back again', async () => {
    write('old', oldAccount);
    const upToDate = clone(oldAccount);
    SharedLib.schemaMigration.updateSchema(null, upToDate, 'full');
    upToDate.teams.reverse();
    write('current', upToDate);
    const json = openJsonAccounts(at('json'));

    const dryRun = await convert(json, accounts, { dryRun: true });
    expect(dryRun).toEqual({ totals: { 'can be converted': 2 }, problems: {} });
    expect(await accounts.list()).toEqual([]);

    expect((await convert(json, accounts)).totals).toEqual({ converted: 2 });
    expect((await verify(json, accounts)).totals).toEqual({ 'the same': 2 });

    await convertBack(accounts, openJsonAccounts(at('back')));
    expect(await openJsonAccounts(at('back')).read('current')).toEqual(
      upToDate
    );
    // The originals are never touched
    expect(await json.read('old')).toEqual(oldAccount);
  });

  test('reports accounts it cannot convert, and converts the others', async () => {
    write('bad', { ...oldAccount, teams: 'not a list' });
    write('good', oldAccount);
    const report = await convert(openJsonAccounts(at('json')), accounts);
    expect(report.totals).toEqual({ converted: 1, failed: 1 });
    expect(Object.keys(report.problems)).toEqual(['bad']);
  });

  test('running it again keeps edits made since, and verifying notices them', async () => {
    write('one', oldAccount);
    const json = openJsonAccounts(at('json'));
    await convert(json, accounts);
    const { content, generation } = await accounts.read('one');
    content.teams[0].name = 'Edited';
    await accounts.write('one', content, generation);

    expect((await convert(json, accounts)).totals).toEqual({
      'already there': 1,
    });
    expect((await accounts.read('one')).content.teams[0].name).toEqual(
      'Edited'
    );
    expect((await verify(json, accounts)).totals).toEqual({ failed: 1 });
  });

  test('does not write back over existing files', async () => {
    write('one', oldAccount);
    const json = openJsonAccounts(at('json'));
    await convert(json, accounts);
    await expect(convertBack(accounts, json)).rejects.toThrow('not empty');
  });

  test('works from the command line', () => {
    // This loads everything the way the server does in production, which is different from how tests load it
    write('one', oldAccount);
    const output = execFileSync(
      process.execPath,
      [
        require.resolve('tsx/cli'),
        '--tsconfig',
        path.join(__dirname, '../tsconfig.json'),
        path.join(__dirname, '../scripts/accounts.ts'),
        'convert',
        '--json',
        at('json'),
        '--tree',
        at('tree'),
      ],
      { cwd: directory, encoding: 'utf-8' }
    );
    expect(output).toContain('convert { converted: 1 }');
  }, 30000);
});
