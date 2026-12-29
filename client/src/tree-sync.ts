import SharedLib, { type TopLevelClient } from 'shared-lib';
import type { Operation } from 'fast-json-patch';
import { DownloadEstimator } from './sync-progress';

/** The server doesn't store this account in a way that allows syncing like this */
export class TreeSyncUnavailableError extends Error {}

export interface TreeSyncResult {
  /** Root hash of the server's current version, which our new ancestor should have too */
  hash: string;
  /** The new ancestor, or undefined if it's just what we sent */
  ancestor?: TopLevelClient;
  /** What the server sent. Undefined if that's everything. */
  received?: Operation[];
}

/** See TreeSyncResponse in the server's tree-sync.ts */
interface Response {
  hash: string;
  patch?: Operation[];
  baseHash?: string | null;
  next?: string | null;
}

/** A download that didn't finish, e.g. because the connection was lost */
interface PartialDownload {
  hash: string;
  baseHash: string | null | undefined;
  ancestor: TopLevelClient;
  received: Operation[];
  next: string;
  estimator: DownloadEstimator;
}

/** Keeps track of downloads that consist of several pages. Use the same one for all syncs. */
export class DownloadTracker {
  /** To continue with if the next sync has to download the same thing */
  unfinished?: PartialDownload;

  constructor(readonly showProgress: (progress: DownloadEstimator) => void) {}
}

type Send = (body: {
  patch?: Operation[];
}) => Promise<{ status: number; body?: unknown }>;

const request = async (
  send: Send,
  body: {
    ancestorHash: string | null | undefined;
    patch?: Operation[];
    page?: { hash: string; after?: string };
  }
): Promise<Response> => {
  const response = await send(body);
  if (response.status === 404) throw new TreeSyncUnavailableError();
  // Another tab synced in the meantime. That's not an error, we just have to try again.
  if (response.status === 409) throw new Error('503');
  if (response.status !== 200) throw new Error(String(response.status));
  const result = response.body as Response | undefined;
  if (typeof result?.hash !== 'string') throw new TreeSyncUnavailableError();
  return result;
};

const receive = async (
  send: Send,
  ancestor: TopLevelClient,
  response: Response,
  downloads: DownloadTracker
): Promise<TreeSyncResult> => {
  const { hash, baseHash } = response;
  let received = [...(response.patch ?? [])];
  let next = response.next;
  let estimator = new DownloadEstimator();

  const { unfinished } = downloads;
  downloads.unfinished = undefined;
  if (
    next &&
    unfinished?.hash === hash &&
    unfinished.baseHash === baseHash &&
    unfinished.ancestor === ancestor
  ) {
    ({ received, next, estimator } = unfinished);
  } else if (next) {
    estimator.add(received);
  }

  while (next) {
    downloads.showProgress(estimator);
    // Kept until it's done, in case this request fails
    downloads.unfinished = {
      hash,
      baseHash,
      ancestor,
      received,
      next,
      estimator,
    };
    const page = await request(send, {
      ancestorHash: baseHash,
      page: { hash, after: next },
    });
    const patch = page.patch ?? [];
    for (const operation of patch) received.push(operation);
    estimator.add(patch);
    next = page.next;
  }
  downloads.unfinished = undefined;
  const isEverything = baseHash === null;
  return {
    hash,
    ancestor: await SharedLib.storedFormat.applyStoredPatch(
      isEverything ? null : ancestor,
      received
    ),
    received: isEverything ? undefined : received,
  };
};

/**
 * Sends our changes, and gets what others changed since the ancestor. Neither side has to look at the parts that nobody changed.
 *
 * @param ancestorHash The ancestor's root hash, or null to get the whole account
 * @param patch What changed since the ancestor, made by objectMerge.diff
 */
export const syncTree = async (
  send: Send,
  ancestor: TopLevelClient,
  ancestorHash: string | null,
  patch: Operation[],
  downloads: DownloadTracker
): Promise<TreeSyncResult> => {
  const response = await request(send, { ancestorHash, patch });
  if (!response.patch) return { hash: response.hash };
  return await receive(send, ancestor, response, downloads);
};

/** Gets the difference between the ancestor and the version that the last sync ended up with */
export const getTreeChanges = async (
  send: Send,
  ancestor: TopLevelClient,
  ancestorHash: string | null,
  hash: string,
  downloads: DownloadTracker
): Promise<TreeSyncResult> =>
  await receive(
    send,
    ancestor,
    await request(send, { ancestorHash, page: { hash } }),
    downloads
  );
