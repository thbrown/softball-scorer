import SharedLib, { type TopLevelClient } from 'shared-lib';
import type { Operation } from 'fast-json-patch';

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

type Send = (body: unknown) => Promise<{ status: number; body?: unknown }>;

const request = async (send: Send, body: unknown): Promise<Response> => {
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
  response: Response
): Promise<TreeSyncResult> => {
  const { hash, baseHash } = response;
  const received = [...(response.patch ?? [])];
  while (response.next) {
    response = await request(send, {
      ancestorHash: baseHash,
      page: { hash, after: response.next },
    });
    for (const operation of response.patch ?? []) received.push(operation);
  }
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
  patch: Operation[]
): Promise<TreeSyncResult> => {
  const response = await request(send, { ancestorHash, patch });
  if (!response.patch) return { hash: response.hash };
  return await receive(send, ancestor, response);
};

/** Gets the difference between the ancestor and the version that the last sync ended up with */
export const getTreeChanges = async (
  send: Send,
  ancestor: TopLevelClient,
  ancestorHash: string | null,
  hash: string
): Promise<TreeSyncResult> =>
  await receive(
    send,
    ancestor,
    await request(send, { ancestorHash, page: { hash } })
  );
