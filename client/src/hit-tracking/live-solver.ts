/**
 * Turns what the camera saw into plays, while the camera keeps running.
 *
 * It looks for a pitch every half second. A pitch is held for a few seconds, so that the ball can finish
 * its flight, and then reported once with its hit. The camera's position is worked out along the way.
 */
import { fitAllPitches, findChalkLines, pinToBags, placeBases } from './bases';
import {
  baseSpots,
  pictureToGround,
  setPitchingDistance,
  solveFlight,
  toPicture,
} from './flight';
import { findPitch, hitFromPitch } from './paths';
import { SkyTrack, fillIn, findFalling } from './sky';
import type { Crack } from './sound';
import {
  DEFAULT_FIELD,
  FieldSettings,
  FieldStack,
  FrameReport,
  FromSolver,
  HitNumbers,
  Marks,
  PitchNumbers,
  Placement,
  Play,
  PlayKind,
  Sighting,
  SkyReport,
  Spot,
} from './types';
import { Loose, PICTURE_WIDTH, setView, view } from './view';

const FLIGHT = 3; // Seconds after a pitch ends before it is reported
const SKY = 9; // Seconds after a pitch to keep watching for a high fly ball
const MEMORY = 20; // Seconds of frames to keep
const TAP_SLIP = 2.5; // Taps are this many times less exact than bases found in the picture
const BASES: Spot[] = ['home', 'first', 'second', 'third'];
// After this many pitches, work out the camera's position again
const PLACE_AFTER = [1, 2, 3, 4, 6, 9, 14, 20];

interface Pending {
  pitch: Loose;
  from: number;
  to: number;
}

type Event = Omit<Play, 'kind' | 'hit' | 'pitch' | 'last'> & {
  loud: number;
  quiet: boolean;
  /** Index in path of the first bounce of a ground ball */
  firstBounce: number;
  land: Sighting | null;
  hit: HitNumbers | null;
  pitch: PitchNumbers | null;
  last: [number, number] | null;
  /** When the ball should be down, if it went out over the top of the picture */
  lookUntil: number;
  /** The rest of the solved flight, which can't leave this thread */
  flight: Loose;
};

const nothing: Loose[] = [];

export class LiveSolver {
  private field = DEFAULT_FIELD;
  private spots: Loose[][] = [];
  private frames: (FrameReport | undefined)[] = [];
  private oldest = 0;
  private newest = -1;
  private step = 0;
  private cracks: Crack[] = [];
  private sky: SkyReport[] = [];
  private pending: Pending[] = [];
  private done: Pending[] = [];
  private events: Event[] = [];
  private nextId = 1;

  private marks: Marks = {};
  private chosen: Marks = {}; // Spots the person marked
  private placement: Placement = 'none';

  constructor(private post: (message: FromSolver) => void) {}

  start(height: number, fps: number, field: FieldSettings) {
    setView(height, fps);
    this.step = Math.round(0.7 * fps);
    this.setField(field);
  }

  setField(field: FieldSettings) {
    this.field = field;
    setPitchingDistance(field.rod);
    this.solveAgain();
  }

  /** Home and two others are enough on their own. Home and the pitcher's spot also need a pitch. */
  setMarks(marks: Marks) {
    this.chosen = marks;
    const count = BASES.filter((spot) => marks[spot]).length;
    if (marks.home && count >= 3) {
      this.place('marked', { ...marks });
    } else if (this.events.length) {
      this.placement = 'none';
      this.marks = {};
      this.post({ type: 'want-stack' });
    } else {
      this.place('none', {});
    }
  }

  hear(crack: Crack) {
    this.cracks.push(crack);
    if (this.cracks.length > 200) {
      this.cracks.shift();
    }
  }

  seeSky(report: SkyReport) {
    this.sky.push(report);
    while (this.sky[0].t < report.t - MEMORY) {
      this.sky.shift();
    }
    this.lookForFalling(report.t);
  }

  /** A high fly ball often drops back into the picture. That pins down where it landed. */
  private lookForFalling(now: number) {
    for (const event of this.events) {
      if (!event.lookUntil || now < event.lookUntil) {
        continue;
      }
      event.lookUntil = 0;
      const from = event.path[event.path.length - 1].t + 0.25;
      const reports = this.sky.filter(
        (report) => report.t >= from && report.t <= now
      );
      if (this.addFalling(event, reports)) {
        this.sendPlays();
      }
    }
  }

  private addFalling(event: Event, reports: SkyReport[]): boolean {
    const before = { ...event };
    const height = view.height / PICTURE_WIDTH;
    let best: { miss: number; track: SkyTrack } | null = null;
    for (const track of findFalling(reports, height, view.fps)) {
      event.back = track;
      this.solve(event);
      const f = event.flight;
      // Only a real fly ball fits both ends
      if (
        f &&
        f.backMiss < 6 &&
        f.miss < 6 &&
        f.ev > 15 &&
        f.ev < 115 &&
        (!best || f.backMiss < best.miss)
      ) {
        best = { miss: f.backMiss, track };
      }
    }
    if (!best) {
      Object.assign(event, before);
      return false;
    }
    event.back = best.track;
    this.solve(event);
    // Follow the solved flight to pick up sightings that weren't joined
    for (let i = 0; i < 7; i++) {
      const more = fillIn(event.back, event.flight, event.t, reports, height);
      if (more.length < 6 || (i && more.length <= event.back.length)) {
        break;
      }
      const last = { ...event };
      event.back = more;
      this.solve(event);
      const f = event.flight;
      if (!f || f.backMiss > 6 || f.miss > 6) {
        Object.assign(event, last);
        break;
      }
    }
    return true;
  }

  see(report: FrameReport) {
    for (let k = this.newest + 1; k < report.k; k++) {
      this.spots[k] = nothing;
    }
    this.newest = report.k;
    this.spots[report.k] = report.spots;
    this.frames[report.k] = report;
    const hold = MEMORY * view.fps;
    for (; this.oldest < this.newest - hold; this.oldest++) {
      this.spots[this.oldest] = nothing;
      delete this.frames[this.oldest];
    }
    while (this.step + 0.1 * view.fps < this.newest) {
      this.lookForPitch(this.step);
      this.step += Math.round(0.5 * view.fps);
    }
    this.report(FLIGHT * view.fps);
  }

  /** The session is over, so nothing more is coming */
  finish() {
    this.lookForPitch(this.newest);
    this.report(0);
    this.lookForFalling(Infinity);
  }

  private lookForPitch(step: number) {
    const pitch = findPitch(this.spots, step);
    if (!pitch.ok) {
      return;
    }
    const from = pitch.tr[0].i;
    const to = pitch.tr[pitch.tr.length - 1].i;
    const overlaps = (p: Pending) => p.from < to && from < p.to;
    if (this.done.some(overlaps)) {
      return;
    }
    const end = this.nearest(to).t;
    // A ball needs a second to go up and come back
    this.post({ type: 'watch-sky', from: end + 1, until: end + SKY });
    const same = this.pending.findIndex(overlaps);
    if (same < 0) {
      this.pending.push({ pitch, from, to });
    } else if (pitch.S > this.pending[same].pitch.S) {
      this.pending[same] = { pitch, from, to };
    }
  }

  private report(wait: number) {
    const ready = this.pending.filter((p) => p.to + wait <= this.newest);
    if (!ready.length) {
      return;
    }
    this.pending = this.pending.filter((p) => !ready.includes(p));
    for (const p of ready.sort((a, b) => a.from - b.from)) {
      this.done.push(p);
      const event = this.toEvent(p.pitch);
      this.solve(event);
      if (event.hit && !event.ground && event.hit.ev < 15) {
        // Nobody swings this softly: it was the catcher picking up the pitch
        event.path = [];
        this.solve(event);
      }
      this.watchForFalling(event);
      this.events.push(event);
    }
    this.done = this.done.slice(-20);
    this.sendPlays();
    const pitches = this.events.length;
    if (
      this.placement !== 'marked' &&
      PLACE_AFTER.some((n) => n > pitches - ready.length && n <= pitches)
    ) {
      this.post({ type: 'want-stack' });
    }
  }

  private watchForFalling(event: Event) {
    const n = event.path.length;
    if (n < 2 || event.ground || !event.steady) {
      return;
    }
    const last = event.path[n - 1];
    const leftOverTop = last.y <= 0.1 && last.y < event.path[n - 2].y;
    if (leftOverTop) {
      const hang = event.hit ? event.hit.hang : 4;
      const until = event.t + hang * 1.5 + 0.6;
      event.lookUntil = Math.min(until, event.t + SKY - 0.5);
    }
  }

  private nearest(k: number): FrameReport {
    const i = Math.round(k);
    for (let d = 0; d <= this.newest - this.oldest; d++) {
      const frame = this.frames[i - d] || this.frames[i + d];
      if (frame) {
        return frame;
      }
    }
    return {
      k: i,
      t: i / view.fps,
      shift: { x: 0, y: 0, ok: false },
      spots: [],
    };
  }

  private toSighting(z: Loose): Sighting {
    const { k, t, shift } = this.nearest(z.i);
    const H = view.height;
    return {
      t: t + (z.i - k) / view.fps,
      x: (z.x + shift.x) / PICTURE_WIDTH,
      y: (z.y + shift.y) / H,
      a: z.A || 0,
      sx: shift.x / PICTURE_WIDTH,
      sy: shift.y / H,
    };
  }

  private toEvent(pitch: Loose): Event {
    const heard: Loose[] = [];
    for (const crack of this.cracks) {
      const near = Math.round(crack.t * view.fps);
      if (Math.abs(near - pitch.tr[pitch.tr.length - 1].i) > 2 * view.fps) {
        continue;
      }
      let i = near - 6;
      while (i < this.newest && !(this.nearest(i).t >= crack.t - 0.03)) {
        i++;
      }
      heard.push({ ...crack, i });
    }
    const play: Loose = hitFromPitch(this.spots, heard, pitch);
    const pitchPath: Sighting[] = play.p.tr.map((z) => this.toSighting(z));
    const path: Sighting[] = play.h
      ? play.h.tr.map((z) => this.toSighting(z))
      : [];
    const end = pitchPath[pitchPath.length - 1].t;
    let t = play.s ? play.s.t : end + 0.05;
    if (path.length && (!play.s || t > path[0].t + 0.09)) {
      t = (end + path[0].t) / 2 + 0.02; // The sound can lag the picture
    }
    let ok = 0;
    let all = 0;
    const until = path.length ? play.h.tr[play.h.tr.length - 1].i : 0;
    const last = Math.max(until, play.p.tr[play.p.tr.length - 1].i);
    for (let i = play.p.tr[0].i; i <= last; i++) {
      const frame = this.frames[i];
      if (frame) {
        all++;
        ok += frame.shift.ok ? 1 : 0;
      }
    }
    return {
      id: this.nextId++,
      t,
      loud: play.s ? play.s.s : 0,
      quiet: !play.s,
      ground: !!play.gr,
      firstBounce: play.gr ? play.h.first : -1,
      steady: ok / Math.max(1, all) > 0.7,
      land: play.p.bounce && !play.h ? this.toSighting(play.p.bounce) : null,
      last: null,
      hit: null,
      pitch: null,
      path,
      back: [],
      pitchPath,
      lookUntil: 0,
      flight: null,
    };
  }

  /** Pixels of a 1920-wide picture, from its centre, with the camera shake taken out */
  private toPixels(path: Sighting[], t0: number): Loose[] {
    const h = (view.height / PICTURE_WIDTH) * 1920;
    return path.map((p) => ({
      t: p.t - t0,
      x: (p.x - p.sx) * 1920 - 960,
      y: (p.y - p.sy) * h - h / 2,
      s: 2 * Math.sqrt((p.a || 9) / Math.PI) * (1920 / PICTURE_WIDTH),
    }));
  }

  private solve(event: Event) {
    event.hit = null;
    event.pitch = null;
    event.last = null;
    event.flight = null;
    if (this.placement === 'none') {
      return;
    }
    const h = (view.height / PICTURE_WIDTH) * 1920;
    const marks: Loose = {};
    for (const spot in this.marks) {
      const mark = this.marks[spot as Spot]!;
      marks[spot] = [mark[0] * 1920 - 960, mark[1] * h - h / 2];
    }
    const pitch: Loose = this.toPixels(event.pitchPath, event.t);
    if (event.land) {
      pitch.land = this.toPixels([event.land], event.t)[0];
    }
    const path = event.path.length ? this.toPixels(event.path, event.t) : null;
    let hit: Loose[] | null = path;
    if (path && event.back.length) {
      // Too small to measure, so no size
      const back = this.toPixels(event.back, event.t);
      hit = [...path, ...back.map((p) => ({ ...p, s: 0 }))];
    }
    if (path && event.ground) {
      // Only the part before the first bounce flies like a ball
      hit =
        event.firstBounce >= 2 ? path.slice(0, event.firstBounce + 1) : null;
    }
    const tap = { marked: 4, bags: 6 }[this.placement as string] || 14;
    const fly = (a: Loose[] | null, b: Loose[] | null) => {
      try {
        const f = solveFlight(marks, a, b, { ...this.field, tap });
        if (f.hit && !(isFinite(f.hit.ev) && isFinite(f.hit.dist))) {
          f.hit = null;
        }
        if (f.pitch && (!isFinite(f.pitch.landY) || f.pitch.miss > 12)) {
          f.pitch = null;
        }
        return f;
      } catch (error) {
        console.warn('[HIT-TRACKING] Could not solve a play', error);
        return null;
      }
    };
    let found = fly(hit, pitch);
    if (hit && (!found || !found.pitch || !found.hit)) {
      found = fly(hit, null);
    }
    if (!found) {
      return;
    }
    if (found.hit) {
      // Functions can't be sent between threads
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { at, up, ...numbers } = found.hit;
      event.hit = numbers;
      event.flight = found.hit;
    }
    event.pitch = found.pitch;
    if (path && event.ground) {
      const end = path[path.length - 1];
      const at = pictureToGround(found.cam, end.x, end.y + 6);
      if (at) {
        const far = Math.hypot(at[0], at[1]);
        const k = Math.min(1, 150 / far); // Too far to measure beyond this
        event.last = [at[0] * k, at[1] * k];
      }
    }
  }

  private solveAgain() {
    this.events.forEach((event) => this.solve(event));
    if (this.events.length) {
      this.sendPlays();
    }
  }

  private kind(event: Event): PlayKind {
    const { hit, pitch } = event;
    if (event.path.length) {
      const wide =
        hit &&
        !event.ground &&
        hit.dist > 8 &&
        Math.abs(Math.atan2(hit.x, hit.y)) > 0.87;
      return wide ? 'foul' : 'hit';
    }
    if (event.land) {
      return 'taken';
    }
    if (event.loud >= 29) {
      return 'lost';
    }
    const end = event.pitchPath[event.pitchPath.length - 1];
    if (this.marks.home && end.y - end.sy >= this.marks.home[1] - 0.02) {
      return 'taken'; // Already down at the plate
    }
    if (event.quiet || !pitch) {
      return 'pitch';
    }
    return pitch.atSound > 1 ? 'lost' : 'taken';
  }

  private sendPlays() {
    const plays = this.events
      .filter((event) => {
        // Nowhere near the plate: not a pitch to this batter
        const p = event.pitch;
        return (
          !p ||
          this.placement === 'rough' ||
          (Math.abs(p.side) < 90 && Math.abs(p.landY) < 150 && p.peak > 4)
        );
      })
      .map((event): Play => ({
        id: event.id,
        t: event.t,
        kind: this.kind(event),
        ground: event.ground,
        steady: event.steady,
        last: event.last,
        hit: event.hit,
        pitch: event.pitch,
        path: event.path,
        back: event.back,
        pitchPath: event.pitchPath,
      }));
    this.post({ type: 'plays', plays });
  }

  private place(placement: Placement, marks: Marks) {
    this.placement = placement;
    this.marks = marks;
    this.post({ type: 'placement', placement, marks });
    this.solveAgain();
  }

  /** Whether bases that were found are near the ones the person marked, if any */
  private agrees(found: Marks): boolean {
    return BASES.every((spot) => {
      const mark = this.chosen[spot];
      return (
        !mark ||
        Math.hypot(found[spot]![0] - mark[0], found[spot]![1] - mark[1]) < 0.04
      );
    });
  }

  /** Works out where the camera is from the pitches so far, plus whatever else can be seen */
  findBases(stack: FieldStack) {
    if (this.placement === 'marked') {
      return;
    }
    const h = (view.height / PICTURE_WIDTH) * 1920;
    const pitches = this.events
      .filter((event) => event.pitchPath.length > 11)
      .map((event) => this.toPixels(event.pitchPath, 0));
    if (!pitches.length) {
      return;
    }
    const toMarks = (found: Loose) => {
      const marks: Marks = {};
      for (const spot of BASES) {
        const [x, y] = found[spot];
        marks[spot] = [(x + 960) / 1920, (y + h / 2) / h];
      }
      return marks;
    };

    const lines = stack.small.length > 2 ? findChalkLines(stack.small) : [];
    const field: Loose = placeBases(pitches, lines, this.field);
    const most = field && field.used.length > 1 ? 4 * field.used.length : 3.5;
    const good =
      field && field.lines === 2 && field.cam[2] >= 1 && field.score <= most;
    if (field && stack.large.length > 4) {
      const m = middlePicture(stack.large);
      const w: Loose = pinToBags(
        m,
        stack.width,
        stack.height,
        field,
        pitches,
        this.field
      );
      if (
        w &&
        w.sure &&
        w.n &&
        w.raw < 14 &&
        w.cam[2] >= 1 &&
        (good || w.n > 1) &&
        this.agrees(toMarks(w.marks))
      ) {
        this.place('bags', toMarks(w.marks));
        return;
      }
    }
    if (good && this.agrees(toMarks(field.marks))) {
      if (this.placement !== 'bags') {
        this.place('lines', toMarks(field.marks));
      }
      return;
    }
    if (this.placement === 'bags' || this.placement === 'lines') {
      return; // Don't swap a good answer for a rough one
    }

    // No bases to go by: the pitches alone, plus any spot the person marked
    const c: Loose = placeBases(pitches, [], this.field);
    if (!c) {
      return;
    }
    let clear = pitches.filter((p, i) => p.length > 14 && !c.odd.includes(i));
    if (!clear.length) {
      clear = pitches.slice();
    }
    clear = clear.sort((a, b) => b.length - a.length).slice(0, 4);
    const spots: Loose = {};
    for (const spot in this.chosen) {
      const mark = this.chosen[spot as Spot]!;
      spots[spot] = [mark[0] * 1920 - 960, mark[1] * h - h / 2, TAP_SLIP];
    }
    let best: Loose = null;
    for (const q of [c.cam, ...c.top.map((w) => w.q)]) {
      const fit = fitAllPitches(q, clear, null, null, this.field, spots);
      if (!best || fit.c < best.c) {
        best = fit;
      }
    }
    if (!(best.q[2] > 0.5 && best.q[2] < 12)) {
      return;
    }
    const at = baseSpots(this.field.base);
    const found: Loose = {};
    for (const spot of BASES) {
      found[spot] = toPicture(best.q, at[spot]);
    }
    const helped = this.chosen.home && this.chosen.rubber;
    this.place(helped ? 'spots' : 'rough', toMarks(found));
  }
}

/** The middle value of each pixel, which takes out anyone who moved */
function middlePicture(pictures: Uint8Array[]): Uint8Array {
  const n = pictures.length;
  const sorted = new Uint8Array(n);
  const out = new Uint8Array(pictures[0].length);
  for (let i = 0; i < out.length; i++) {
    for (let k = 0; k < n; k++) {
      const v = pictures[k][i];
      let at = k;
      while (at && sorted[at - 1] > v) {
        sorted[at] = sorted[at - 1];
        at--;
      }
      sorted[at] = v;
    }
    out[i] = sorted[n >> 1];
  }
  return out;
}
