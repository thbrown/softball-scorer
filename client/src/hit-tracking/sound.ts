import { median } from './view';

/** Seconds between loudness readings */
export const HOP = 0.005;
const AROUND = 100; // Readings on each side that make up the background level
const LOUD_ENOUGH = 18; // Decibels above the background
const APART = 30; // Readings between two separate cracks

export interface Crack {
  t: number;
  s: number;
}

/**
 * Finds sharp cracks, such as a bat meeting a ball, in a stream of loudness readings.
 * A crack stands out both from the second around it and from the 40 ms just before it.
 * It answers half a second late, because it needs to hear what comes after.
 */
export class CrackDetector {
  private levels: number[] = [];
  private times: number[] = [];
  private next = 0; // The reading to judge next
  private background = 0;
  private pending: (Crack & { i: number }) | null = null;

  push(startedAt: number, levels: number[]): Crack[] {
    levels.forEach((level, i) => {
      this.levels.push(level);
      this.times.push(startedAt + i * HOP);
    });
    const found: Crack[] = [];
    for (; this.next + AROUND < this.levels.length; this.next++) {
      const i = this.next;
      if (i % 10 === 0) {
        this.background = median(
          this.levels.slice(Math.max(0, i - AROUND), i + AROUND + 1)
        );
      }
      let before = -200;
      for (let j = Math.max(0, i - 8); j < Math.max(1, i - 1); j++) {
        before = Math.max(before, this.levels[j]);
      }
      const s = Math.min(
        this.levels[i] - this.background,
        this.levels[i] - before
      );
      if (this.pending && i - this.pending.i >= APART) {
        found.push({ t: this.pending.t, s: this.pending.s });
        this.pending = null;
      }
      if (s >= LOUD_ENOUGH && (!this.pending || s > this.pending.s)) {
        this.pending = { t: this.times[i], s, i };
      }
    }
    // Forget what can't matter any more
    const old = this.next - 2 * AROUND;
    if (old >= 1000) {
      const drop = old - (old % 10);
      this.levels.splice(0, drop);
      this.times.splice(0, drop);
      this.next -= drop;
      if (this.pending) {
        this.pending.i -= drop;
      }
    }
    return found;
  }
}
