/**
 * The physics. Works out how a ball flew from how it looked.
 *
 * Metres, with home plate at 0,0: x toward first base, y toward centre field, z up.
 * Pictures are scaled to 1920 wide and measured from their centre.
 */
import { Loose } from './view';

export const FT = 0.3048,
  MPH = 0.44704,
  STEP = 1 / 100;

let pitchingDistance = 50;
/** How far away the pitcher stands, in feet. */
export function setPitchingDistance(ft) {
  pitchingDistance = ft;
  TYPICAL[21] = ft * FT - 0.94;
} // how far away the pitcher stands

/** Where the bases are on the field, for a base distance in feet. */
export function baseSpots(ft) {
  const s = ft * FT - 0.19,
    u = Math.SQRT1_2;
  return {
    home: [0, 0.2, 0],
    first: [(s - 0.19) * u, (s + 0.19) * u, 0.05],
    second: [0, ft * FT * Math.SQRT2, 0.05],
    third: [-(s - 0.19) * u, (s + 0.19) * u, 0.05],
    rubber: [0, pitchingDistance * FT, 0.02],
  };
}

/** A point on the field to a point in the picture, seen by camera q = [x, y, z, pan, tilt, roll, log focal length, lens bend]. */
export function toPicture(q, X) {
  const dx = X[0] - q[0],
    dy = X[1] - q[1],
    dz = X[2] - q[2],
    cy = Math.cos(q[3]),
    sy = Math.sin(q[3]),
    cp = Math.cos(q[4]),
    sp = Math.sin(q[4]),
    r = dx * cy - dy * sy,
    d = dx * sy + dy * cy,
    Z = Math.max(0.3, d * cp + dz * sp),
    U = -d * sp + dz * cp;
  let a = r / Z,
    b = -U / Z;
  const f = Math.exp(q[6]) * (1 + q[7] * Math.min(4, a * a + b * b));
  a *= f;
  b *= f;
  const c = Math.cos(q[5]),
    s = Math.sin(q[5]);
  return [a * c - b * s, a * s + b * c];
}

/** Steps a ball through gravity, drag and spin. p = [speed, up angle, side angle, x, y, z, unused, drag, backspin lift, side spin]. */
export function simulateBall(p, air, T, ground?) {
  // gravity, drag and backspin lift
  const K = (0.5 * air * Math.PI * 0.097 * 0.097) / 4 / 0.19,
    ch = Math.cos(p[1]);
  let vx = p[0] * ch * Math.sin(p[2]),
    vy = p[0] * ch * Math.cos(p[2]),
    vz = p[0] * Math.sin(p[1]),
    x = p[3],
    y = p[4],
    z = p[5];
  const o = [x, y, z];
  const acc = () => {
    const s = Math.hypot(vx, vy, vz),
      h = Math.hypot(vx, vy) + 1e-9,
      l = K * p[8] * s,
      d = K * p[7] * s;
    const w = K * (p[9] || 0) * s;
    return [
      -d * vx - (l * vz * vx) / h + w * vy,
      -d * vy - (l * vz * vy) / h - w * vx,
      -d * vz + l * h - 9.8,
    ];
  };
  for (let n = Math.ceil(T / STEP); n > 0; n--) {
    const a = acc(),
      mx = vx + (a[0] * STEP) / 2,
      my = vy + (a[1] * STEP) / 2,
      mz = vz + (a[2] * STEP) / 2;
    x += mx * STEP;
    y += my * STEP;
    z += mz * STEP;
    vx += a[0] * STEP;
    vy += a[1] * STEP;
    vz += a[2] * STEP;
    o.push(x, y, z);
    if (ground && z < 0.05) break;
  }
  return o;
}

/** Position at time t along a simulated flight. */
export const ballAt = (o, t) => {
  const n = o.length / 3 - 1,
    g = Math.min(Math.max(t / STEP, 0), n - 1e-6),
    i = Math.floor(g),
    w = g - i,
    k = i * 3;
  return [
    o[k] + (o[k + 3] - o[k]) * w,
    o[k + 1] + (o[k + 4] - o[k + 1]) * w,
    o[k + 2] + (o[k + 5] - o[k + 2]) * w,
  ];
};

export const SPREAD = [
  3,
  4,
  0.8,
  0.8,
  0.3,
  0.05,
  0.25,
  0.05,
  20 * MPH,
  0.5,
  0.6,
  0.25,
  0.4,
  0.25,
  0.03,
  0.06,
  0.08,
  6 * MPH,
  0.35,
  0.08,
  0.7,
  1.2,
  0.8,
  1e-4,
  0.06,
  0.1,
  0.1,
]; // camera, hit, pitch

const CAMERA_SPOTS = [
  [0, -8],
  [12, 1],
  [-12, 1],
  [7, -6],
  [-7, -6],
]; // backstop, first-base dugout, third-base dugout, and between

export const TYPICAL = [
  0,
  -8,
  2.3,
  0,
  -0.05,
  0,
  Math.log(950),
  0,
  60 * MPH,
  0.3,
  0,
  0,
  0.5,
  0.8,
  -0.03,
  0.35,
  0.08,
  25 * MPH,
  0.75,
  Math.PI,
  0,
  14.3,
  1.6,
  0,
  0.35,
  0,
  0,
];

function solveLinear(A, b) {
  const n = b.length;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++)
      if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]];
    [b[i], b[p]] = [b[p], b[i]];
    const d = A[i][i] || 1e-12;
    for (let r = i + 1; r < n; r++) {
      const f = A[r][i] / d;
      if (f) {
        for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
        b[r] -= f * b[i];
      }
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    for (let c = i + 1; c < n; c++) s -= A[i][c] * b[c];
    b[i] = s / (A[i][i] || 1e-12);
  }
  return b;
}

/** Levenberg-Marquardt over the parameters in idx, in units of their spread. */
export function leastSquares(fn, q, iters, idx, free = false) {
  // Levenberg-Marquardt over the parameters in idx, in units of their priors
  let r = fn(q),
    c = r.reduce((s, v) => s + v * v, 0),
    lam = 0.01;
  for (let it = 0; it < iters; it++) {
    const n = idx.length,
      J = idx.map((k) => {
        const p = q.slice(),
          h = SPREAD[k] * 1e-4;
        p[k] += h;
        const z = fn(p);
        return z.map((v, i) => (v - r[i]) / 1e-4);
      });
    const A = J.map((a, i) =>
      J.map((b, j) => {
        if (j < i) return 0;
        let s = 0;
        for (let m = 0; m < a.length; m++) s += a[m] * b[m];
        return s;
      })
    );
    for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) A[i][j] = A[j][i];
    const g = J.map((a) => {
      let s = 0;
      for (let m = 0; m < a.length; m++) s -= a[m] * r[m];
      return s;
    });
    let moved = 0;
    for (let t = 0; t < 7; t++) {
      const B = A.map((a, i) => {
          const x = a.slice();
          x[i] += lam * (a[i] + 1e-9);
          return x;
        }),
        d = solveLinear(B, g.slice()),
        p = q.slice();
      idx.forEach((k, i) => (p[k] += d[i] * SPREAD[k]));
      if (!free) {
        p[13] = Math.max(0.25, p[13]);
        p[8] = Math.min(62, Math.max(3, p[8]));
        p[9] = Math.min(1.5, Math.max(-1.2, p[9]));
        p[15] = Math.max(0.05, p[15]);
        p[17] = Math.min(25, Math.max(4, p[17]));
        p[24] = Math.max(0.05, p[24]);
      }
      p[2] = Math.max(0.3, p[2]);
      const z = fn(p),
        e = z.reduce((s, v) => s + v * v, 0);
      if (e < c) {
        moved = c - e;
        q = p;
        r = z;
        c = e;
        lam = Math.max(1e-7, lam * 0.2);
        break;
      }
      lam *= 6;
    }
    if (moved < 1e-4 * c + 1e-6) break;
  }
  return { q, c, r };
}

/** Where a picture point sits on the ground, in feet. */
export function pictureToGround(q, px, py) {
  // where a picture point sits on the field, in metres
  const c = Math.cos(q[5]),
    s = Math.sin(q[5]),
    f = Math.exp(q[6]);
  let a = (px * c + py * s) / f,
    b = (-px * s + py * c) / f;
  const k = 1 / (1 + q[7] * Math.min(4, a * a + b * b));
  a *= k;
  b *= k;
  const up = Math.sin(q[4]) - b * Math.cos(q[4]),
    fw = Math.cos(q[4]) + b * Math.sin(q[4]);
  if (up > -0.004) return null;
  const m = -q[2] / up,
    R = a * m,
    D = fw * m;
  return [
    (q[0] + R * Math.cos(q[3]) + D * Math.sin(q[3])) / FT,
    (q[1] - R * Math.sin(q[3]) + D * Math.cos(q[3])) / FT,
  ];
}

const randomNormal = (() => {
  let s = 7;
  const u = () => (s = (s * 16807) % 2147483647) / 2147483647;
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(6.2832 * u());
})();

const battedBall = (q) => [...q.slice(8, 17), q[26]];

const soundDelay = (q) => Math.hypot(q[0], q[1], q[2]) / 343; // sound reaches the camera late

/** Finds the camera and the ball together. marks: {home: [x, y], ...} in the picture. hit and pitch: [{t, x, y, s}] in the same pixels, with t counted from the sound. Either may be null. */
export function solveFlight(marks, hit, pitch, opt) {
  const B = baseSpots(opt.base),
    keys = Object.keys(marks),
    air = 1.225 * Math.exp((-opt.elev * FT) / 8500),
    TAP = opt.tap || 4,
    n = hit ? hit.length : 0,
    m = pitch ? pitch.length : 0;
  const see = (k) => 2.5 * Math.max(1, Math.sqrt(k / 8)),
    shr = (k) => 0.2 * Math.max(1, Math.sqrt(k / 8)),
    HT = hit ? hit[n - 1].t + 0.3 : 0,
    PT = pitch ? 0.3 - pitch[0].t : 0;
  const cam = [0, 1, 2, 3, 4, 5, 6, 7],
    hi = hit ? [8, 9, 10, 11, 12, 13, 14, 15, 16, 26] : [],
    pi = pitch ? [17, 18, 19, 20, 21, 22, 24, 25] : [],
    all = [...cam, ...hi, ...pi];
  const track = (o, q, P, tr, t0, k) => {
    const Q: Loose[] = [];
    let mean = 0;
    const big = P.reduce((c, p) => c + (p.s > 0), 0);
    for (const p of P) {
      const X = ballAt(tr, p.t - t0),
        z = toPicture(q, X),
        g =
          p.s > 0
            ? Math.log(
                (p.s * Math.hypot(X[0] - q[0], X[1] - q[1], X[2] - q[2])) /
                  0.097
              ) - q[6]
            : NaN;
      if (p.s > 0) {
        Q.push(g);
        mean += g / big;
      }
      const a = (z[0] - p.x) / see(k),
        b = (z[1] - p.y) / see(k),
        e = Math.hypot(a, b),
        w = e > 3 ? Math.sqrt(6 * e - 9) / e : 1;
      o.push(a * w, b * w);
    }
    for (const g of Q) {
      const e = (g - mean) / shr(k);
      o.push(
        Math.abs(e) > 2 ? Math.sign(e) * Math.sqrt(4 * Math.abs(e) - 4) : e
      );
    }
  }; // shrink or growth; true size is not trusted
  const make =
    (M, H, P, mu) =>
    (q, want = 3) => {
      const o: Loose[] = [];
      for (const k of keys) {
        const z = toPicture(q, B[k]);
        o.push((z[0] - M[k][0]) / TAP, (z[1] - M[k][1]) / TAP);
      }
      for (let i = 0; i < 8; i++) o.push((q[i] - mu[i]) / SPREAD[i]);
      const h = want & 1 && H,
        p = want & 2 && P;
      let a: Loose, b: Loose;
      if (p) {
        b = simulateBall(q.slice(17, 26), air, PT);
        track(o, q, P, b, P[0].t, m);
        for (const i of pi) o.push((q[i] - mu[i]) / SPREAD[i]);
        if (P.land) {
          const X = ballAt(b, P.land.t - P[0].t),
            z = toPicture(q, X);
          o.push(
            (X[2] - 0.048) / 0.015,
            (z[0] - P.land.x) / 1.5,
            (z[1] - P.land.y) / 3
          );
        }
      }
      if (h) {
        a = simulateBall(battedBall(q), air, HT);
        track(o, q, H, a, q[14] - soundDelay(q), n);
        for (const i of hi) o.push((q[i] - mu[i]) / SPREAD[i]);
        if (p) {
          const X = ballAt(b, q[14] - soundDelay(q) - P[0].t);
          for (let i = 0; i < 3; i++) o.push((q[11 + i] - X[i]) / 0.15);
        }
      } // the bat meets the pitch
      return o;
    };
  let c0: Loose = null,
    mu0: Loose,
    f: Loose;
  for (const [px, py] of CAMERA_SPOTS)
    for (const lf of [6.75, 7.2]) {
      const u = TYPICAL.slice();
      u[0] = px;
      u[1] = py;
      u[3] = Math.atan2(-px, 14 - py);
      const g = make(marks, hit, pitch, u),
        q = u.slice();
      q[6] = lf;
      const r = leastSquares((v) => g(v, 0), q, 30, cam);
      if (!c0 || r.c < c0.c) {
        c0 = r;
        mu0 = u;
        f = g;
      }
    }
  let q = c0.q;
  if (pitch) {
    let b: Loose = null;
    for (const la of [0.5, 0.9, 1.15]) {
      const p = q.slice();
      p[18] = la;
      const r = leastSquares((v) => f(v, 2), p, 15, pi);
      if (!b || r.c < b.c) b = r;
    }
    q = leastSquares((v) => f(v, 2), b.q, 25, [...cam, ...pi]).q;
  }
  if (hit) {
    let b: Loose = null;
    for (const la of [0.05, 0.35, 0.8])
      for (const az of [-0.4, 0, 0.4]) {
        const p = q.slice();
        p[9] = la;
        p[10] = az;
        const r = leastSquares((v) => f(v, 1), p, 12, hi);
        if (!b || r.c < b.c) b = r;
      }
    q = b.q;
  }
  q = leastSquares(f, q, 40, all).q;
  const HI = (q) => {
    const p = battedBall(q),
      o = simulateBall(p, air, 9, true),
      k = o.length - 3;
    return {
      ev: p[0] / MPH,
      la: (p[1] * 180) / Math.PI,
      x: o[k] / FT,
      y: o[k + 1] / FT,
      dist: Math.hypot(o[k], o[k + 1]) / FT,
      o,
      t0: q[14] - soundDelay(q),
    };
  };
  const PI_ = (q) => {
    const o = simulateBall(q.slice(17, 26), air, 5, true),
      N = o.length / 3;
    let peak = 0,
      k = N - 1;
    for (let i = 0; i < N; i++) peak = Math.max(peak, o[i * 3 + 2]);
    for (let i = 1; i < N; i++)
      if (o[i * 3 + 1] <= 0.432) {
        k = i;
        break;
      }
    const a = (i, j) => o[i * 3 + j],
      w = k < N - 1 ? (a(k - 1, 1) - 0.432) / (a(k - 1, 1) - a(k, 1) || 1) : 1,
      v = [0, 1, 2].map((j) => (a(k, j) - a(k - 1, j)) / STEP),
      L = N - 1,
      lw =
        a(L - 1, 2) > a(L, 2)
          ? Math.min(1.5, (a(L - 1, 2) - 0.048) / (a(L - 1, 2) - a(L, 2)))
          : 1,
      at = (j) => a(L - 1, j) + (a(L, j) - a(L - 1, j)) * lw;
    return {
      speed: q[17] / MPH,
      peak: peak / FT,
      short: k === N - 1,
      high: (a(k - 1, 2) + (a(k, 2) - a(k - 1, 2)) * w) / FT,
      side: (a(k - 1, 0) + (a(k, 0) - a(k - 1, 0)) * w) / 0.0254,
      drop: (Math.atan2(-v[2], Math.hypot(v[0], v[1])) * 180) / Math.PI,
      slant: (Math.atan2(v[0], -v[1]) * 180) / Math.PI,
      landX: at(0) / 0.0254,
      landY: at(1) / 0.0254,
      landT: (L - 1 + lw) * STEP + pitch[0].t,
      atSound: ballAt(o, -0.03 - soundDelay(q) - pitch[0].t)[2] / FT,
      o,
    };
  };
  const S: Loose[] = [];
  for (let i = 0; i < (opt.n ?? 24); i++) {
    // shake every input by its likely error and solve again
    const M: Loose = {};
    for (const k of keys)
      M[k] = [
        marks[k][0] + TAP * randomNormal(),
        marks[k][1] + TAP * randomNormal(),
      ];
    const sh = (P, k) => {
        if (!P) return P;
        const o = P.map((p) => ({
          t: p.t,
          s: p.s,
          x: p.x + see(k) * randomNormal(),
          y: p.y + see(k) * randomNormal(),
        }));
        if (P.land)
          o.land = {
            t: P.land.t + 0.006 * randomNormal(),
            x: P.land.x + 3 * randomNormal(),
            y: P.land.y + 6 * randomNormal(),
          };
        return o;
      },
      mu = mu0.map((v, k) => v + SPREAD[k] * randomNormal());
    mu[2] = Math.max(1, mu[2]);
    mu[15] = Math.max(0.15, mu[15]);
    mu[24] = Math.max(0.15, mu[24]);
    mu[22] = Math.max(0.5, mu[22]);
    const r = leastSquares(
      make(M, sh(hit, n), sh(pitch, m), mu),
      q.slice(),
      8,
      all
    );
    S.push([hit && HI(r.q), pitch && PI_(r.q)]);
  }
  const rng = (b, k, w, lo) => {
    const c = b ? 1 : 0,
      v = (c ? P0 : H0)[k],
      a = S.map((s) => s[c][k]).sort((x, y) => x - y),
      l = a[Math.floor(a.length * 0.1)],
      h = a[Math.ceil(a.length * 0.9) - 1];
    return [
      Math.max(lo, Math.min(v, v + (l - v) * w)),
      Math.max(v, v + (h - v) * w),
    ];
  };
  const far = (P) => {
      const o: Loose[] = [];
      for (let i = 0; i < P.length; i += 15)
        o.push([P[i] / FT, P[i + 1] / FT, P[i + 2] / FT]);
      return o;
    },
    H0 = hit && HI(q),
    P0 = pitch && PI_(q),
    out: Loose = { cam: q.slice(0, 8), tap: 0, hit: null, pitch: null };
  for (const k of keys) {
    const z = toPicture(q, B[k]);
    out.tap = Math.max(
      out.tap,
      Math.hypot(z[0] - marks[k][0], z[1] - marks[k][1])
    );
  }
  const miss = (P, tr, t0) =>
    Math.sqrt(
      P.reduce((s, p) => {
        const z = toPicture(q, ballAt(tr, p.t - t0));
        return s + (z[0] - p.x) ** 2 + (z[1] - p.y) ** 2;
      }, 0) / P.length
    );
  if (hit) {
    const w = 1 + (4 / Math.max(8, n)) * 1.6,
      pts = far(H0.o);
    pts.push([H0.x, H0.y, 0]);
    let peak = 0;
    for (let i = 2; i < H0.o.length; i += 3)
      peak = Math.max(peak, H0.o[i] / FT);
    out.hit = {
      ev: H0.ev,
      la: H0.la,
      dist: H0.dist,
      x: H0.x,
      y: H0.y,
      peak,
      hang: (H0.o.length / 3) * STEP,
      evR: rng(0, 'ev', w, 0),
      laR: rng(0, 'la', w, -90),
      distR: rng(0, 'dist', w, 0),
      cloud: S.map((s) => [s[0].x, s[0].y]),
      pts,
      seen: ballAt(H0.o, hit[n - 1].t - H0.t0).map((v) => v / FT),
      miss: miss(hit, simulateBall(battedBall(q), air, HT), H0.t0),
      at: (t) => toPicture(q, ballAt(H0.o, t - H0.t0)),
      up: (t) => ballAt(H0.o, t - H0.t0)[2],
      backMiss: hit.some((p) => !p.s)
        ? miss(
            hit.filter((p) => !p.s),
            simulateBall(battedBall(q), air, HT),
            H0.t0
          )
        : 0,
      from: [q[11], q[12], q[13]].map((v) => v / FT),
    };
  }
  if (pitch) {
    const w = 1.3,
      pts = far(P0.o);
    pts.push([P0.landX / 12, P0.landY / 12, 0]);
    out.pitch = {
      ...P0,
      o: undefined,
      pts,
      speedR: rng(1, 'speed', w, 0),
      peakR: rng(1, 'peak', w, 0),
      highR: rng(1, 'high', w, 0),
      sideR: rng(1, 'side', w, -999),
      dropR: rng(1, 'drop', w, 0),
      cloud: S.map((s) => [s[1].landX, s[1].landY]),
      landXR: rng(1, 'landX', w, -999),
      landYR: rng(1, 'landY', w, -999),
      bounced: !!pitch.land,
      miss: miss(pitch, simulateBall(q.slice(17, 26), air, PT), pitch[0].t),
    };
  }
  return out;
}
