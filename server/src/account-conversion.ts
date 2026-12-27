import { isDeepStrictEqual } from 'util';
import SharedLib from 'shared-lib';
import type AccountStorage from './account-storage';
import type { JsonAccounts } from './account-locations';

const { TLSchemas, validateSchema } = SharedLib.schemaValidation;
const { toStored, fromStored } = SharedLib.storedFormat;

export interface Report {
  /** How many accounts had each outcome */
  totals: Record<string, number>;
  /** What went wrong, by account id. Empty means success. */
  problems: Record<string, string>;
}

const quiet = { log: () => {}, warn: () => {} };

/** The account as the app would see it: upgraded to the latest version, and valid. */
const readJson = async (json: JsonAccounts, id: string) => {
  const account = await json.read(id);
  const result = SharedLib.schemaMigration.updateSchema(
    id,
    account,
    'full',
    quiet
  );
  if (result !== 'OKAY' && result !== 'UPDATED') {
    throw new Error(`Could not be upgraded: ${result}`);
  }
  validateSchema(account, TLSchemas.FULL);
  return account;
};

/** One at a time, because the server doesn't have much memory. One account's problem doesn't stop the others. */
const forEachAccount = async (
  ids: string[],
  run: (id: string) => Promise<string>
): Promise<Report> => {
  const report: Report = { totals: {}, problems: {} };
  for (const id of ids) {
    let outcome: string;
    try {
      outcome = await run(id);
    } catch (e) {
      outcome = 'failed';
      report.problems[id] = String(e?.message ?? e);
    }
    report.totals[outcome] = (report.totals[outcome] ?? 0) + 1;
  }
  return report;
};

/**
 * Accounts that are already there are skipped: they may have been edited since. With `dryRun`, this only checks that each account
 * would come back the same.
 */
export const convert = async (
  json: JsonAccounts,
  accounts: AccountStorage,
  { dryRun = false } = {}
) =>
  await forEachAccount(await json.list(), async (id) => {
    if (await accounts.exists(id)) return 'already there';
    const account = await readJson(json, id);
    if (!isDeepStrictEqual(fromStored(toStored(account)), account)) {
      throw new Error('Would not come back the same');
    }
    if (dryRun) return 'can be converted';
    await accounts.write(id, account);
    return 'converted';
  });

export const verify = async (json: JsonAccounts, accounts: AccountStorage) =>
  await forEachAccount(await json.list(), async (id) => {
    const { content } = await accounts.read(id);
    if (!isDeepStrictEqual(content, await readJson(json, id))) {
      throw new Error('Different');
    }
    return 'the same';
  });

/** For going back. Writes to an empty folder or bucket, so that the original files stay as they are. */
export const convertBack = async (
  accounts: AccountStorage,
  json: JsonAccounts
) => {
  if ((await json.list()).length > 0) {
    throw new Error('The place to write the JSON accounts to is not empty');
  }
  return await forEachAccount(await accounts.list(), async (id) => {
    const { content } = await accounts.read(id);
    validateSchema(content, TLSchemas.FULL);
    await json.create(id, content);
    return 'converted';
  });
};
