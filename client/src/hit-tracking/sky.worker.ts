/**
 * Watches the sky at full size for a few seconds after each pitch. It has its own thread, so that it can't
 * slow down the search for the hit itself.
 */
import { SKY_PART, SkyWatcher } from './sky';
import type { FromSky, ToSky } from './types';

const WIDTH = 1920;

const scope = self as unknown as {
  onmessage: (ev: MessageEvent<ToSky>) => void;
  postMessage: (message: FromSky) => void;
};

let watcher = new SkyWatcher();
let lastT = -1;
let context: OffscreenCanvasRenderingContext2D | null = null;
let planes = new Uint8Array(0);
let queue = Promise.resolve();

/** The brightness is already in the frame on most devices, which is much quicker than drawing it */
async function copyBrightness(
  frame: VideoFrame | ImageBitmap,
  rows: number
): Promise<Uint8Array | null> {
  if (!('copyTo' in frame) || !['I420', 'NV12'].includes(frame.format || '')) {
    return null;
  }
  const box = frame.visibleRect;
  if (box?.width !== WIDTH || frame.displayWidth !== WIDTH) {
    return null;
  }
  const rect = { x: box.x, y: box.y, width: WIDTH, height: rows };
  const size = frame.allocationSize({ rect });
  if (planes.length < size) {
    planes = new Uint8Array(size);
  }
  const [{ offset, stride }] = await frame.copyTo(planes, { rect });
  const grey = watcher.spare(WIDTH * rows);
  for (let y = 0; y < rows; y++) {
    const from = offset + y * stride;
    grey.set(planes.subarray(from, from + WIDTH), y * WIDTH);
  }
  return grey;
}

function drawBrightness(
  frame: VideoFrame | ImageBitmap,
  rows: number,
  whole: number
): Uint8Array {
  if (!context || context.canvas.height !== rows) {
    context = new OffscreenCanvas(WIDTH, rows).getContext('2d', {
      willReadFrequently: true,
    })!;
  }
  context.drawImage(frame, 0, 0, WIDTH, whole);
  const d = context.getImageData(0, 0, WIDTH, rows).data;
  const grey = watcher.spare(WIDTH * rows);
  for (let i = 0, p = 0; i < grey.length; i++, p += 4) {
    grey[i] = (d[p] + 2 * d[p + 1] + d[p + 2]) >> 2;
  }
  return grey;
}

async function look({ frame, t, shift, ratio }: ToSky) {
  try {
    if (t - lastT > 0.5) {
      watcher = new SkyWatcher();
    }
    lastT = t;
    const whole = Math.round(WIDTH * ratio);
    const rows = Math.round((whole * SKY_PART) / 2) * 2;
    const grey =
      (await copyBrightness(frame, rows).catch(() => null)) ||
      drawBrightness(frame, rows, whole);
    const seen = watcher.look(grey, WIDTH, whole, t);
    scope.postMessage({
      type: 'sky',
      report: seen && {
        t: seen.t,
        specks: seen.specks.map(([x, y]) => [x - shift.x, y - shift.y]),
      },
    });
  } finally {
    frame.close();
  }
}

scope.onmessage = ({ data }) => {
  queue = queue.then(() =>
    look(data).catch((error) => {
      console.warn('[HIT-TRACKING] Could not search the sky', error);
      scope.postMessage({ type: 'sky', report: null });
    })
  );
};
