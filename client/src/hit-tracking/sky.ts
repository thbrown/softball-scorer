/**
 * Finds a high fly ball on its way back down.
 *
 * A ball that leaves over the top of the picture often drops back in, only 2 or 3 pixels wide. That is too
 * small for the ordinary search, so for a few seconds after a pitch the sky is also searched at full size.
 */
import type { Sighting, SkyReport } from './types';
import { Loose } from './view';

const WIDTH = 1920;
/** How much of the picture is searched, from the top */
export const SKY_PART = 0.42;
const CHANGE = 5; // Out of 255
const MOST_PIXELS = 9000; // More than this is the camera moving

export type SkyTrack = Sighting[];

/** Finds specks in a run of grey pictures. Give each one the same size. */
export class SkyWatcher {
  private ring: { t: number; grey: Uint8Array }[] = [];

  /** The picture that can be written over next, to save making new ones */
  spare(size: number): Uint8Array {
    const old = this.ring.length > 6 ? this.ring.shift()!.grey : null;
    return old && old.length === size ? old : new Uint8Array(size);
  }

  /** Returns the specks seen three pictures ago, as fractions of a picture that is `whole` pixels high */
  look(grey: Uint8Array, W: number, whole: number, t: number) {
    this.ring.push({ t, grey });
    if (this.ring.length < 7) {
      return null;
    }
    const [a, u, , f, , v, b] = this.ring.map((seen) => seen.grey);
    const on = new Set<number>();
    for (let i = 0; i < f.length && on.size <= MOST_PIXELS; i++) {
      const p = f[i] - a[i];
      if (p < CHANGE && p > -CHANGE) {
        continue;
      }
      const q = f[i] - b[i];
      const x = f[i] - u[i];
      const y = f[i] - v[i];
      if (p > 0 ? q > 4 && x > 4 && y > 4 : q < -4 && x < -4 && y < -4) {
        on.add(i);
      }
    }
    const specks: [number, number][] = [];
    if (on.size <= MOST_PIXELS) {
      for (const start of on) {
        const stack = [start];
        on.delete(start);
        let n = 0;
        let sx = 0;
        let sy = 0;
        while (stack.length) {
          const j = stack.pop()!;
          const x = j % W;
          const y = (j - x) / W;
          n++;
          sx += x;
          sy += y;
          for (let ny = -1; ny < 2; ny++) {
            for (let nx = -1; nx < 2; nx++) {
              const m = j + ny * W + nx;
              if (on.has(m)) {
                on.delete(m);
                stack.push(m);
              }
            }
          }
        }
        if (n < 70) {
          specks.push([sx / n / W, sy / n / whole]);
        }
      }
    }
    return { t: this.ring[3].t, specks };
  }
}

/** Specks that fall smoothly, longest first. ratio is the picture's height divided by its width. */
export function findFalling(
  reports: SkyReport[],
  ratio: number,
  fps: number
): SkyTrack[] {
  const whole = WIDTH * ratio;
  const F = reports.map(({ t, specks }) => {
    const all = specks.map(([x, y]) => ({ t, x: x * WIDTH, y: y * whole }));
    // A ball is on its own
    return all.filter(
      (p) =>
        all.filter((q) => Math.abs(p.x - q.x) < 32 && Math.abs(p.y - q.y) < 32)
          .length < 4
    );
  });
  const found: Loose[][] = [];
  const used = new Set<Loose>();
  F.forEach((frame, i) => {
    for (const p of frame) {
      for (let j = i + 1; j < Math.min(F.length, i + 4); j++) {
        for (const q of F[j]) {
          if (used.has(p) && used.has(q)) {
            continue;
          }
          const dt = q.t - p.t;
          const vy = (q.y - p.y) / dt;
          if (vy < 20 || Math.hypot((q.x - p.x) / dt, vy) > 1300) {
            continue;
          }
          const track = extend([p, q], F, j);
          const n = track.length;
          const seconds = track[n - 1].t - p.t;
          if (
            n < 6 ||
            seconds < 0.15 ||
            n / (seconds * fps + 1) < 0.4 ||
            track[n - 1].y - p.y < 20
          ) {
            continue;
          }
          track.forEach((o) => used.add(o));
          found.push(track);
        }
      }
    }
  });
  return found
    .sort((a, b) => b.length - a.length)
    .slice(0, 5)
    .map((track) => track.map((p) => toSighting(p, whole)));
}

function extend(track: Loose[], F: Loose[][], from: number): Loose[] {
  let missed = 0;
  for (let m = from + 1; m < F.length && missed < 9; m++) {
    if (!F[m].length) {
      missed++;
      continue;
    }
    const a = track[Math.max(0, track.length - 6)];
    const b = track[track.length - 1];
    const ahead = (F[m][0].t - b.t) / (b.t - a.t);
    const x = b.x + (b.x - a.x) * ahead;
    const y = b.y + (b.y - a.y) * ahead;
    let near = 2.6 + (track.length < 4 ? 1.5 : 0) + missed * 0.5;
    let next: Loose = null;
    for (const o of F[m]) {
      const off = Math.hypot(o.x - x, o.y - y);
      if (off < near) {
        near = off;
        next = o;
      }
    }
    if (next) {
      track.push(next);
      missed = 0;
    } else {
      missed++;
    }
  }
  return track;
}

/** Every speck that lies on an already solved flight */
export function fillIn(
  track: SkyTrack,
  flight: Loose,
  t0: number,
  reports: SkyReport[],
  ratio: number
): SkyTrack {
  const whole = WIDTH * ratio;
  const first = track[0].t - 0.2;
  const last = track[track.length - 1].t;
  const end = Math.min(t0 + flight.hang, last + 0.8);
  const out: SkyTrack = [];
  for (const { t, specks } of reports) {
    if (t < first || t > end || flight.up(t - t0) < 2.7) {
      continue;
    }
    const [px, py] = flight.at(t - t0);
    const x = px + WIDTH / 2;
    const y = py + whole / 2;
    let near = 5 + 16 * Math.max(0, t - last);
    let next: Loose = null;
    for (const [sx, sy] of specks) {
      const off = Math.hypot(sx * WIDTH - x, sy * whole - y);
      if (off < near) {
        near = off;
        next = { t, x: sx * WIDTH, y: sy * whole };
      }
    }
    if (next) {
      out.push(toSighting(next, whole));
    }
  }
  return out;
}

/** The shake was already taken out, so the shift is zero */
const toSighting = (p: Loose, whole: number): Sighting => ({
  t: p.t,
  x: p.x / WIDTH,
  y: p.y / whole,
  a: 3,
  sx: 0,
  sy: 0,
});
