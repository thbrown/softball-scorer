import { describe, expect, it } from 'vitest';
import { CrackDetector, HOP } from 'hit-tracking/sound';
import { LiveSolver } from 'hit-tracking/live-solver';
import {
  FT,
  ballAt,
  baseSpots,
  simulateBall,
  solveFlight,
  toPicture,
} from 'hit-tracking/flight';
import { DEFAULT_FIELD } from 'hit-tracking/types';
import clip from './data/pitch-and-hit.json';

const FIELD = { ...DEFAULT_FIELD, elev: 5000 };

/** Plays the recorded clip into a solver, the way the workers do */
function replay({ marks, before = 0 } = {}) {
  const said = [];
  const solver = new LiveSolver((message) => said.push(message));
  solver.start(clip.height, clip.fps, FIELD);
  if (marks) {
    solver.setMarks(marks);
  }
  clip.cracks.forEach((crack) =>
    solver.hear({ ...crack, t: crack.t + before })
  );
  const add = Math.round(before * clip.fps);
  for (const [k, t, x, y, ok, spots] of clip.frames) {
    solver.see({
      k: k + add,
      t: t + before,
      shift: { x, y, ok: !!ok },
      spots: spots.map(([x, y, A, yel, iso]) => ({ x, y, A, yel, iso: !!iso })),
    });
  }
  // Nothing else moves while the ball is in the air
  const last = clip.frames[clip.frames.length - 1];
  for (let i = 1; i < 6 * clip.fps; i++) {
    const t = last[1] + i / clip.fps + before;
    const k = last[0] + i + add;
    solver.see({ k, t, shift: { x: 0, y: 0, ok: true }, spots: [] });
  }
  /** The ball drops back into the picture, and the session ends */
  const dropBackIn = () => {
    clip.sky.forEach(([t, specks]) => solver.seeSky({ t: t + before, specks }));
    solver.finish();
  };
  return {
    solver,
    said,
    dropBackIn,
    plays: () => said.filter((m) => m.type === 'plays').pop()?.plays || [],
    placement: () => said.filter((m) => m.type === 'placement').pop(),
  };
}

describe('Hit tracking', () => {
  it('hears one crack in steady noise, at the right time', () => {
    const detector = new CrackDetector();
    const levels = Array.from({ length: 3000 }, (_, i) => -50 + (i % 7) * 0.8);
    [-15, -20, -26, -31].forEach((level, i) => (levels[1500 + i] = level));
    const found = [];
    for (let i = 0; i < levels.length; i += 20) {
      found.push(...detector.push(i * HOP, levels.slice(i, i + 20)));
    }
    expect(found).toHaveLength(1);
    expect(found[0].t).toBeCloseTo(1500 * HOP, 5);
  });

  it('works out a hit it could only partly see', () => {
    // A camera on the backstop, and a 70 mph hit at 30 degrees that is only seen for its first second
    const camera = [0.5, -8, 2.3, 0.05, -0.02, 0, Math.log(1100), 0];
    const ball = [
      70 * 0.44704,
      Math.PI / 6,
      0.2,
      0,
      0.4,
      0.8,
      0,
      0.35,
      0.08,
      0,
    ];
    const air = 1.225 * Math.exp((-5000 * FT) / 8500);
    const flight = simulateBall(ball, air, 9, true);
    const end = flight.length - 3;
    const distance = Math.hypot(flight[end], flight[end + 1]) / FT;

    const at = baseSpots(65);
    const marks = {};
    for (const spot of ['home', 'first', 'second', 'third']) {
      marks[spot] = toPicture(camera, at[spot]);
    }
    const seen = Array.from({ length: 30 }, (_, i) => {
      const t = i / 30;
      const [x, y] = toPicture(camera, ballAt(flight, t));
      return { t, x, y, s: 0 };
    });
    const { hit } = solveFlight(marks, seen, null, FIELD);
    expect(hit.ev).toBeGreaterThan(66);
    expect(hit.ev).toBeLessThan(74);
    expect(Math.abs(hit.la - 30)).toBeLessThan(2);
    expect(Math.abs(hit.dist - distance) / distance).toBeLessThan(0.08);
  });

  it('finds the pitch and the hit in a real clip, once', () => {
    const run = replay({ marks: clip.bases });
    const plays = run.plays();
    expect(plays).toHaveLength(1);
    expect(plays[0].kind).toBe('hit');
    expect(plays[0].t).toBeGreaterThan(2);
    expect(plays[0].t).toBeLessThan(2.5);
    expect(plays[0].pitch.speed).toBeGreaterThan(20);
    expect(plays[0].pitch.speed).toBeLessThan(35);

    // Watching for longer must not report it again
    run.solver.finish();
    expect(run.plays()).toHaveLength(1);
  });

  it('corrects the landing when a high fly ball drops back into the picture', () => {
    const run = replay({ marks: clip.bases });
    run.dropBackIn();
    const [play] = run.plays();
    expect(play.back.length).toBeGreaterThan(5);
    // It landed a little right of centre, about 229 ft out
    expect(play.hit.dist).toBeGreaterThan(210);
    expect(play.hit.dist).toBeLessThan(245);
    expect(play.hit.x).toBeGreaterThan(0);
  });

  it('gives a rough distance with no bases, and a better one from two marks', () => {
    const distance = (marks) => {
      const run = replay({ marks });
      expect(run.said.some((m) => m.type === 'want-stack')).toBe(true);
      run.solver.findBases({ small: [], large: [], width: 1920, height: 1080 });
      run.dropBackIn();
      return [run.placement().placement, run.plays()[0].hit.dist];
    };
    const [rough, roughDistance] = distance();
    expect(rough).toBe('rough');
    expect(Math.abs(roughDistance - 229)).toBeLessThan(60);

    const [marked, markedDistance] = distance(clip.spots);
    expect(marked).toBe('spots');
    expect(Math.abs(markedDistance - 229)).toBeLessThan(30);
  });

  it('gives the same answer an hour into a session', () => {
    const early = replay({ marks: clip.bases }).plays()[0];
    const late = replay({ marks: clip.bases, before: 3600 }).plays()[0];
    expect(late.t - early.t).toBeCloseTo(3600, 1);
    expect(late.hit.dist).toBeCloseTo(early.hit.dist, 0);
  });
});
