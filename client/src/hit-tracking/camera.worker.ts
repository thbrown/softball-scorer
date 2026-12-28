/**
 * Watches the camera. For every frame it reports the small things that moved and how far the camera
 * shook. Nothing here knows about softball, and no picture leaves the phone.
 */
import {
  allocate,
  findMovingSpots,
  followCamera,
  makeReference,
} from './moving-spots';
import type { FieldStack, FromCamera, ToCamera } from './types';
import { PICTURE_WIDTH, setView, view } from './view';

const LAG = 3; // Each frame is compared with the ones this far before and after it
const LARGE = 1920;
const PICTURE_EVERY = 0.4;
const PICTURES = 30;

interface Seen {
  d: Uint8ClampedArray;
  k: number;
  t: number;
  shift: { x: number; y: number; ok: boolean };
}

const scope = self as unknown as {
  onmessage: (ev: MessageEvent<ToCamera>) => void;
  postMessage: (message: FromCamera, transfer?: Transferable[]) => void;
};

let context: OffscreenCanvasRenderingContext2D;
let largeContext: OffscreenCanvasRenderingContext2D | null = null;
let ring: Seen[] = [];
let follow: ((d: Uint8ClampedArray) => Seen['shift']) | null = null;
let lastK = -1;
let small: Uint8Array[] = [];
let smallEvery = 6;
let frames = 0;
let large: Uint8Array[] = [];
let largeEvery = 2;
let lastLarge = -99;
let pictures: { t: number; picture: ImageBitmap }[] = [];

function start(height: number, fps: number) {
  setView(height, fps);
  allocate();
  context = new OffscreenCanvas(PICTURE_WIDTH, height).getContext('2d', {
    willReadFrequently: true,
  })!;
  context.imageSmoothingQuality = 'medium';
  largeContext = null;
  ring = [];
  follow = null;
  lastK = -1;
  small = [];
  smallEvery = 6;
  frames = 0;
  large = [];
  largeEvery = 2;
  lastLarge = -99;
  pictures.forEach((p) => p.picture.close());
  pictures = [];
}

/** Every other picture is dropped when there are too many, so they always cover the whole session */
function thin<T>(list: T[], most: number): boolean {
  if (list.length <= most) {
    return false;
  }
  for (let i = list.length - 1; i > 0; i -= 2) {
    list.splice(i - (list.length % 2 ? 1 : 0), 1);
  }
  return true;
}

function keepSmall({ d, shift }: Seen) {
  if (frames++ % smallEvery || !shift.ok) {
    return;
  }
  const W = PICTURE_WIDTH;
  const H = view.height;
  const grey = new Uint8Array(W * H);
  const dx = Math.round(shift.x);
  const dy = Math.round(shift.y);
  for (let y = Math.max(0, -dy); y < Math.min(H, H - dy); y++) {
    for (let x = Math.max(0, -dx); x < Math.min(W, W - dx); x++) {
      const p = ((y + dy) * W + x + dx) * 4;
      grey[y * W + x] = d[p] * 0.3 + d[p + 1] * 0.59 + d[p + 2] * 0.11;
    }
  }
  small.push(grey);
  if (thin(small, 16)) {
    smallEvery *= 2;
  }
}

function keepLarge(frame: CanvasImageSource, t: number, shift: Seen['shift']) {
  if (t - lastLarge < largeEvery || !shift.ok) {
    return;
  }
  lastLarge = t;
  const W = LARGE;
  const H = Math.round((view.height / PICTURE_WIDTH) * W);
  if (!largeContext) {
    largeContext = new OffscreenCanvas(W, H).getContext('2d', {
      willReadFrequently: true,
    })!;
  }
  const scale = W / PICTURE_WIDTH;
  largeContext.drawImage(frame, -shift.x * scale, -shift.y * scale, W, H);
  const d = largeContext.getImageData(0, 0, W, H).data;
  const grey = new Uint8Array(W * H);
  for (let i = 0, p = 0; i < grey.length; i++, p += 4) {
    grey[i] = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8;
  }
  large.push(grey);
  if (thin(large, 15)) {
    largeEvery *= 2;
  }
}

function keepPicture(frame: CanvasImageSource, t: number) {
  const last = pictures[pictures.length - 1];
  if (last && t - last.t < PICTURE_EVERY) {
    return;
  }
  const canvas = new OffscreenCanvas(
    PICTURE_WIDTH / 2,
    Math.round(view.height / 2)
  );
  canvas.getContext('2d')!.drawImage(frame, 0, 0, canvas.width, canvas.height);
  pictures.push({ t, picture: canvas.transferToImageBitmap() });
  if (pictures.length > PICTURES) {
    pictures.shift()!.picture.close();
  }
}

const whole = (v: number) => (Math.abs(v) < 0.7 ? 0 : Math.round(v));

function look(frame: VideoFrame | ImageBitmap, t: number) {
  const k = Math.max(lastK + 1, Math.round(t * view.fps));
  lastK = k;
  context.drawImage(frame, 0, 0, PICTURE_WIDTH, view.height);
  const d = context.getImageData(0, 0, PICTURE_WIDTH, view.height).data;
  if (!follow) {
    follow = followCamera(makeReference(d));
  }
  const shift = follow(d);
  keepLarge(frame, t, shift);
  keepPicture(frame, t);

  ring.push({ d, k, t, shift });
  if (ring.length > LAG * 2 + 1) {
    ring.shift();
  }
  if (ring.length <= LAG * 2) {
    scope.postMessage({ type: 'skipped' });
    return;
  }
  const mid = ring[LAG];
  const from = (other: Seen) => [
    whole(other.shift.x - mid.shift.x),
    whole(other.shift.y - mid.shift.y),
  ];
  const first = ring[0];
  const last = ring[LAG * 2];
  const spots = findMovingSpots(
    first.d,
    mid.d,
    last.d,
    from(first),
    from(last),
    0.6
  );
  for (const spot of spots) {
    spot.x -= mid.shift.x;
    spot.y -= mid.shift.y;
  }
  keepSmall(mid);
  scope.postMessage({
    type: 'report',
    report: { k: mid.k, t: mid.t, shift: mid.shift, spots },
  });
}

scope.onmessage = ({ data }) => {
  if (data.type === 'start') {
    start(data.height, data.fps);
  } else if (data.type === 'frame') {
    look(data.frame, data.t);
    data.frame.close();
  } else if (data.type === 'stack') {
    const stack: FieldStack = {
      small,
      large,
      width: LARGE,
      height: Math.round((view.height / PICTURE_WIDTH) * LARGE),
    };
    scope.postMessage({ type: 'stack', stack });
  } else if (data.type === 'picture') {
    let best = -1;
    pictures.forEach((p, i) => {
      if (
        best < 0 ||
        Math.abs(p.t - data.t) < Math.abs(pictures[best].t - data.t)
      ) {
        best = i;
      }
    });
    if (best < 0) {
      scope.postMessage({ type: 'picture', id: data.id, picture: null });
      return;
    }
    createImageBitmap(pictures[best].picture).then((picture) =>
      scope.postMessage({ type: 'picture', id: data.id, picture }, [picture])
    );
  }
};
