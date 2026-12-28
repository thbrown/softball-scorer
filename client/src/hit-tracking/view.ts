/** Every picture is searched at this width. The path-finding limits were tuned at this size. */
export const PICTURE_WIDTH = 960;

/** The camera being read. Each worker reads exactly one camera, so this is shared by its modules. */
export const view = { height: 540, fps: 30 };

export function setView(height: number, fps: number) {
  view.height = height;
  view.fps = fps;
}

export function median(values: ArrayLike<number>): number {
  const sorted = Array.from(values).sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) {
    return 0;
  }
  return n % 2 ? sorted[n >> 1] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

/** For the tracks and fits inside the search loops, whose shape changes as they are built up */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Loose = any;
