import { describe, test, expect, beforeEach } from 'vitest';
import SharedLib from 'shared-lib';
import DatabaseCallsGcpBuckets from '../src/database-calls-gcp-buckets';
import BlobLocation from '../src/database-calls-abstract-blob-types';

const httpError = (code: number) =>
  Object.assign(new Error(String(code)), { code });

/** In-memory bucket that honors save options the way GCS does: only preconditionOpts makes a write conditional. */
class FakeBucket {
  name = 'fake';
  blobs = new Map<string, { data: string; generation: number }>();
  nextGeneration = 1;
  conflicts = 0;
  /** Runs after each read, to slip a competing write in before the reader saves */
  afterRead: (() => Promise<void>) | null = null;

  file(name: string) {
    const file = {
      metadata: {} as { generation?: string },
      get: async () => {
        const blob = this.blobs.get(name);
        if (!blob) throw httpError(404);
        file.metadata = { generation: String(blob.generation) };
        return [file];
      },
      download: async () => {
        const data = this.blobs.get(name)!.data;
        await this.afterRead?.();
        return [Buffer.from(data)];
      },
      save: async (data: string, options: any = {}) => {
        const expected = options.preconditionOpts?.ifGenerationMatch;
        const current = this.blobs.get(name)?.generation ?? 0;
        if (expected !== undefined && String(expected) !== String(current)) {
          this.conflicts++;
          throw httpError(412);
        }
        this.blobs.set(name, { data, generation: this.nextGeneration++ });
      },
      delete: async () => {
        if (!this.blobs.delete(name)) throw httpError(404);
      },
      exists: async () => [this.blobs.has(name)],
    };
    return file;
  }
}

describe('concurrent writes to the GCP bucket database', () => {
  let db: DatabaseCallsGcpBuckets;
  let data: FakeBucket;
  let publicIds: FakeBucket;
  let accountId: string;

  const makeTeam = (id: string) => ({ id, name: id, games: [] });
  const patchAdding = async (team: object) => {
    const state = await db.getClientState(accountId);
    const changed = structuredClone(state);
    changed.teams.push(team as any);
    return SharedLib.objectMerge.diff(state, changed);
  };
  const teamIds = async () =>
    (await db.getClientState(accountId)).teams.map((t) => t.id).sort();

  beforeEach(async () => {
    db = new DatabaseCallsGcpBuckets('d', 'e', 't', 'p');
    data = new FakeBucket();
    publicIds = new FakeBucket();
    db.blobMap = {
      [BlobLocation.DATA]: data,
      [BlobLocation.EMAIL_LOOKUP]: new FakeBucket(),
      [BlobLocation.TOKEN_LOOKUP]: new FakeBucket(),
      [BlobLocation.PUBLIC_ID_LOOKUP]: publicIds,
    } as any;
    accountId = (await db.signup('a@example.com', 'hash', 'token')).accountId;
  });

  test('patches saved at the same time are all kept', async () => {
    const ids = ['teamA', 'teamB', 'teamC'];
    const patches = await Promise.all(
      ids.map((id) => patchAdding(makeTeam(id)))
    );
    await Promise.all(patches.map((p) => db.patchState(p, accountId)));

    expect(data.conflicts).toBeGreaterThan(0);
    expect(await teamIds()).toEqual(ids);
  });

  test('a sync does not undo an email confirmation, or the reverse', async () => {
    const patch = await patchAdding(makeTeam('teamA'));
    await Promise.all([
      db.patchState(patch, accountId),
      db.confirmEmail(accountId),
    ]);
    expect(await teamIds()).toEqual(['teamA']);
    expect((await db.getAccountById(accountId)).emailConfirmed).toBe(true);
  });

  test('retrying a public team toggle does not create extra public ids', async () => {
    await db.patchState(await patchAdding(makeTeam('teamA')), accountId);
    let interrupted = false;
    data.afterRead = async () => {
      if (interrupted) return;
      interrupted = true;
      await db.confirmEmail(accountId);
    };
    await db.togglePublicTeam(accountId, 'teamA', true);

    expect(data.conflicts).toBe(1);
    expect(publicIds.blobs.size).toBe(1);
    const [team] = (await db.getClientState(accountId)).teams as any[];
    expect(publicIds.blobs.has(team.publicId)).toBe(true);
  });

  test('saving to an account whose schema is out of date works', async () => {
    const patch = await patchAdding(makeTeam('teamA'));
    const blob = data.blobs.get(accountId)!;
    const old = JSON.parse(blob.data);
    old.metadata.version--;
    data.blobs.set(accountId, { ...blob, data: JSON.stringify(old) });

    await db.patchState(patch, accountId);
    expect(await teamIds()).toEqual(['teamA']);
  });

  test('gives up with a 503 instead of overwriting or retrying forever', async () => {
    const patch = await patchAdding(makeTeam('teamA'));
    data.afterRead = async () => {
      const blob = data.blobs.get(accountId)!;
      data.blobs.set(accountId, {
        ...blob,
        generation: data.nextGeneration++,
      });
    };
    await expect(db.patchState(patch, accountId)).rejects.toMatchObject({
      statusCode: 503,
    });
    data.afterRead = null;
    expect(await teamIds()).toEqual([]);
  }, 20000);
});
