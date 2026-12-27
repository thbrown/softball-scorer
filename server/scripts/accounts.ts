/**
 * Converts accounts between one JSON file each and prolly trees. Locations are gs://bucket, gs://bucket/folder or a local folder.
 *
 *   yarn accounts convert      --json <location> --tree <location> [--dry-run]
 *   yarn accounts verify       --json <location> --tree <location>
 *   yarn accounts convert-back --tree <location> --json <empty location>
 *
 * Prints totals only. Which accounts had problems is written to accounts-report.json. Stop the server first, or edits made in the
 * meantime can be missed.
 */
import fs from 'fs';
import { parseArgs } from 'util';
import AccountStorage from '../src/account-storage';
import { convert, convertBack, verify } from '../src/account-conversion';
import { openAdapter, openJsonAccounts } from '../src/account-locations';

const main = async () => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: 'string' },
      tree: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  const [command] = positionals;
  if (!values.json || !values.tree) {
    throw new Error('Both --json and --tree are required');
  }
  const json = openJsonAccounts(values.json);
  const accounts = new AccountStorage(openAdapter(values.tree));

  const commands = {
    convert: () => convert(json, accounts, { dryRun: values['dry-run'] }),
    verify: () => verify(json, accounts),
    'convert-back': () => convertBack(accounts, json),
  };
  const run = commands[command];
  if (!run) {
    throw new Error(`Use one of: ${Object.keys(commands).join(', ')}`);
  }
  if (values['dry-run'] && command !== 'convert') {
    throw new Error('--dry-run is only for convert');
  }

  const report = await run();
  console.log(command, report.totals);
  const failed = Object.keys(report.problems).length;
  if (failed > 0) {
    fs.writeFileSync(
      'accounts-report.json',
      JSON.stringify(report.problems, null, 2)
    );
    console.error(`${failed} failed, see accounts-report.json`);
    process.exitCode = 1;
  }
};

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
