import React, { useSyncExternalStore } from 'react';
import { getGlobalState } from 'state';
import type { SyncProgress } from 'sync-progress';

const toMB = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);

const getText = ({ direction, bytes, total }: SyncProgress) => {
  if (direction === 'download') return `Downloading: ${toMB(bytes)} MB so far`;
  return bytes >= total!
    ? 'Uploading: almost done'
    : `Uploading: ${toMB(bytes)} of ${toMB(total!)} MB`;
};

/** Shows what's going on during a large sync. You can keep using the app in the meantime. */
export default function SyncProgressBar() {
  const { syncProgress } = getGlobalState();
  const progress = useSyncExternalStore(
    syncProgress.subscribe,
    syncProgress.get
  );
  if (!progress) return null;

  const percent =
    progress.fraction === undefined
      ? undefined
      : Math.floor(progress.fraction * 100);
  return (
    <div
      id="sync-progress"
      role="progressbar"
      aria-label={getText(progress)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      style={{
        position: 'fixed',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 9,
        pointerEvents: 'none',
        textAlign: 'center',
        fontSize: '14px',
        color: 'white',
        backgroundColor: 'rgba(0, 0, 0, 0.75)',
      }}
    >
      <div style={{ padding: '6px' }}>{getText(progress)}</div>
      <div
        style={{
          height: '4px',
          width: `${percent ?? 0}%`,
          backgroundColor: 'white',
          transition: 'width 0.3s',
        }}
      />
    </div>
  );
}
