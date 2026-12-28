/**
 * Works out where the camera is, and so where the bases are, without anyone marking them.
 * Pitches alone give a rough answer, because gravity sets the scale. Chalk lines and bags sharpen it.
 */
import {
  FT,
  SPREAD,
  TYPICAL,
  ballAt,
  baseSpots,
  leastSquares,
  pictureToGround,
  simulateBall,
  toPicture,
} from './flight';
import { Loose, PICTURE_WIDTH, view } from './view';

/** Foul lines in a stack of lined-up grey pictures. Also tries shorter stretches, in case the camera turned a little. */
export function findChalkLines(F) {
  // the whole video, and shorter stretches in case the camera turned a little
  const n = F.length,
    out = chalkInStack(F);
  if (n >= 6)
    for (const g of [F.slice(0, 3), F.slice(n >> 1, (n >> 1) + 3), F.slice(-3)])
      for (const s of chalkInStack(g)) {
        const y = (q, x) => q.y0 + q.g * (x - q.x0),
          same = out.find(
            (q) =>
              Math.abs(q.g - s.g) < 0.03 &&
              Math.abs(y(q, s.x0) - s.y0) < 7 &&
              Math.abs(y(q, s.x1) - s.y1) < 7
          );
        if (!same) out.push(s);
        else if (s.len > same.len * 1.15) out[out.indexOf(same)] = s;
      }
  return out.sort((a, b) => b.len - a.len).slice(0, 18);
}

/** Long, thin, bright lines that slope like foul lines. */
function chalkInStack(F) {
  // F: a few lined-up grey pictures. Finds long thin bright lines that slope like foul lines.
  const W = PICTURE_WIDTH,
    H = view.height,
    n = F.length,
    m = new Uint8Array(W * H),
    t = new Uint8Array(n);
  for (let i = 0; i < m.length; i++) {
    for (let k = 0; k < n; k++) {
      let v = F[k][i],
        j = k;
      while (j && t[j - 1] > v) {
        t[j] = t[j - 1];
        j--;
      }
      t[j] = v;
    }
    m[i] = t[n >> 1];
  }
  let P: Loose[] = [];
  const V0 = new Float32Array(W * H);
  for (const sl of [0, 0.2, -0.2, 0.42, -0.42]) {
    const b = new Float32Array(W * H),
      o = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5].map(
        (j) => Math.round(sl * j) * W + j
      ); // smooth along the line's own slope
    for (let y = 5; y < H - 5; y++)
      for (let x = 6; x < W - 6; x++) {
        const i = y * W + x;
        let s = 0;
        for (let k = 0; k < 11; k++) s += m[i + o[k]];
        b[i] = s / 11;
      }
    for (let y = Math.round(H * 0.3); y < H * 0.95; y++)
      for (let x = 6; x < W - 6; x++) {
        const i = y * W + x;
        if (m[i] <= 40) continue;
        let v = 0;
        for (const w of [2, 3, 5]) {
          const u = b[i] - Math.max(b[i - w * W], b[i + w * W]);
          if (u > v) v = u;
        }
        if (v > 1.5 && v > V0[i]) V0[i] = v;
      }
  }
  // chalk stands out from the dirt around it; raked dirt and gravel are busy everywhere
  {
    const bw = 48,
      bh = 12,
      cw = Math.ceil(W / bw),
      ch = Math.ceil(H / bh),
      B = new Float32Array(cw * ch);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++)
        B[((y / bh) | 0) * cw + ((x / bw) | 0)] += V0[y * W + x] / (bw * bh);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const v = V0[y * W + x];
        if (v < 2.5) continue;
        const cx = (x / bw) | 0,
          cy = (y / bh) | 0;
        let q = 0,
          n = 0;
        for (let j = -1; j < 2; j++)
          for (let i = -1; i < 2; i++) {
            const X = cx + i,
              Y = cy + j;
            if (X >= 0 && Y >= 0 && X < cw && Y < ch) {
              q += B[Y * cw + X];
              n++;
            }
          }
        const z = v / (1.6 + (5 * q) / n);
        if (z > 1) P.push([x, y, Math.min(3, z)]);
      }
  }
  const A: Loose[] = [];
  for (let a = 2.5; a < 42; a += a < 20 ? 0.4 : 0.8) {
    A.push(a, -a);
  }
  const out: Loose[] = [];
  for (let k = 0; k < 20 && P.length > 40; k++) {
    let best: Loose = null;
    for (const a of A) {
      const s = Math.tan((a * Math.PI) / 180),
        V = new Float32Array(3 * H);
      for (const p of P) {
        const c = Math.round(p[1] - s * (p[0] - W / 2) + H);
        if (c > 0 && c < 3 * H - 1) V[c] += p[2];
      }
      for (let c = 1; c < 3 * H - 1; c++) {
        const v = V[c] + 0.6 * (V[c - 1] + V[c + 1]);
        if (!best || v > best.v) best = { v, s, c: c - H, a };
      }
    }
    if (best.v < 30) break;
    const on = P.filter(
      (p) => Math.abs(p[1] - best.s * (p[0] - W / 2) - best.c) < 2.2
    ).sort((p, q) => p[0] - q[0]);
    let r: Loose = null,
      i = 0;
    for (let j = 1; j <= on.length; j++)
      if (j === on.length || on[j][0] - on[j - 1][0] > 16) {
        const u = on.slice(i, j),
          L = u[u.length - 1][0] - u[0][0],
          full = new Set(u.map((p) => p[0])).size / (L + 1);
        if (L > 42 && full > 0.5 && (!r || L * full > r.L * r.full))
          r = { u, L, full };
        i = j;
      }
    if (r) {
      let sw = 0,
        sx = 0,
        sy = 0,
        xx = 0,
        xy = 0;
      for (const [x, y, w] of r.u) {
        sw += w;
        sx += w * x;
        sy += w * y;
        xx += w * x * x;
        xy += w * x * y;
      }
      const g = (sw * xy - sx * sy) / (sw * xx - sx * sx),
        c = (sy - g * sx) / sw,
        x0 = r.u[0][0],
        x1 = r.u[r.u.length - 1][0],
        h = view.height / 2,
        k2 = 1920 / PICTURE_WIDTH;
      if (Math.abs(g) > 0.035)
        out.push({
          x0: (x0 - W / 2) * k2,
          y0: (c + g * x0 - h) * k2,
          x1: (x1 - W / 2) * k2,
          y1: (c + g * x1 - h) * k2,
          len: r.L * k2,
          g,
        });
      const near = (p) =>
        Math.abs(p[1] - c - g * p[0]) < 4 && p[0] >= x0 - 12 && p[0] <= x1 + 12;
      P = P.filter((p) => !near(p));
    } else
      P = P.filter(
        (p) => Math.abs(p[1] - best.s * (p[0] - W / 2) - best.c) >= 1.2
      );
  }
  return out;
}

/** Starts from the single pitch that fits best, then adds the others that agree with it. */
export function placeBases(pitches, segs, opt) {
  // start from the single pitch that fits best, then add the others that agree with it
  const L = pitches
    .map((p, i) => ({ p, i }))
    .filter((z) => z.p.length > 11)
    .sort((a, b) => b.p.length - a.p.length)
    .slice(0, 5);
  if (!L.length) return null;
  const one = L.map((z) => ({ ...z, f: fitCamera([z.p], segs, opt) })).sort(
    (a, b) => a.f.score - b.f.score
  );
  let best = one[0].f,
    use = [one[0]];
  const pairs: Loose[] = [];
  for (const z of one)
    for (const w of z.f.top)
      if (!pairs.some((p) => p.a === w.a && p.b === w.b)) pairs.push(w);
  for (const z of one.slice(1)) {
    const f = fitCamera([...use.map((u) => u.p), z.p], segs, opt, pairs);
    if (f.total - best.total < 40 && use.length < 4) {
      best = f;
      use.push(z);
    }
  }
  return {
    ...best,
    used: use.map((z) => z.i),
    odd: one.filter((z) => !use.includes(z)).map((z) => z.i),
  };
}

/** The camera that explains the pitches and a pair of chalk lines at once. */
function fitCamera(pitches, segs, opt, only?) {
  // the camera that explains the pitches and a pair of chalk lines at once
  const Q = pitches,
    K = Q.length,
    air = 1.225 * Math.exp((-opt.elev * FT) / 8500),
    u = Math.SQRT1_2;
  const sdP = SPREAD.slice(17, 26),
    muP = TYPICAL.slice(17, 26),
    S = [2.5, 3, 0.8, 0.8, 0.3, 0.05, 0.25, 0.05],
    M = TYPICAL.slice(0, 8);
  for (let k = 0; k < K; k++) {
    S.push(...sdP);
    M.push(...muP);
  }
  const idx = S.map((_, i) => i).filter((i) => i < 8 || (i - 8) % 9 !== 6);
  const hub = (e) =>
    Math.abs(e) > 6 ? Math.sign(e) * Math.sqrt(12 * Math.abs(e) - 36) : e;
  const fn = (a, b) => (v) => {
    const r: Loose[] = [];
    for (const i of idx) r.push((v[i] - M[i]) / S[i]);
    for (let k = 0; k < K; k++) {
      const p = Q[k],
        t0 = p[0].t,
        tr = simulateBall(
          v.slice(8 + 9 * k, 17 + 9 * k),
          air,
          p[p.length - 1].t - t0 + 0.5
        ),
        see = 2.5 * Math.sqrt(Math.max(1, p.length / 8));
      for (const w of p) {
        const z = toPicture(v, ballAt(tr, w.t - t0)),
          x = (z[0] - w.x) / see,
          y = (z[1] - w.y) / see,
          e = Math.hypot(x, y),
          h = e > 3 ? Math.sqrt(6 * e - 9) / e : 1;
        r.push(x * h, y * h);
      }
      let j = 0;
      while (j < tr.length / 3 - 1 && tr[j * 3 + 1] > 0.3) j++;
      r.push(tr[j * 3] / 0.35, (tr[j * 3 + 2] - 0.75) / 0.6);
    }
    [a, b].forEach((s, j) => {
      if (!s) return;
      const d = j ? -u : u,
        p = toPicture(v, [d * 1.5, u * 1.5, 0]),
        q = toPicture(v, [d * 20, u * 20, 0]),
        L = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      for (const [x, y] of [
        [s.x0, s.y0],
        [s.x1, s.y1],
      ])
        r.push(
          hub(((q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0])) / L / 5)
        );
      const mx = (s.x0 + s.x1) / 2,
        my = (s.y0 + s.y1) / 2,
        on = ((q[0] - p[0]) * (mx - p[0]) + (q[1] - p[1]) * (my - p[1])) / L;
      r.push(on < 0 ? 3 + Math.min(3, -on / 60) : 0);
    });
    return r;
  };
  const fit = (f, q, it) => {
    const keep = SPREAD.slice();
    for (let i = 0; i < S.length; i++) SPREAD[i] = S[i];
    try {
      return leastSquares(f, q, it, idx, true);
    } finally {
      for (let i = 0; i < keep.length; i++) SPREAD[i] = keep[i];
      SPREAD.length = keep.length;
    }
  };
  const P0: Loose[] = [];
  for (const y of [-5, -9])
    for (const [z, lf] of [
      [1.3, 6.9],
      [2.6, 6.75],
      [2.6, 7.1],
    ]) {
      const v = M.slice();
      v[1] = y;
      v[2] = z;
      v[6] = lf;
      v[3] = -Math.atan2(Q[0][0].x, Math.exp(lf));
      P0.push(fit(fn(null, null), v, 25));
    }
  P0.sort((x, y) => x.c - y.c);
  const p0 = [P0[0]];
  for (const p of P0)
    if (
      p.c < P0[0].c + 12 &&
      p0.length < 3 &&
      p0.every(
        (q) =>
          Math.abs(q.q[1] - p.q[1]) > 1.2 || Math.abs(q.q[2] - p.q[2]) > 0.5
      )
    )
      p0.push(p); // several quite different cameras can explain a pitch alone
  const rate = (s) => (s ? -Math.min(10, s.len / 50) : 14),
    R: Loose[] = [],
    A = only ? [] : segs.filter((s) => s.g < 0),
    B = only ? [] : segs.filter((s) => s.g > 0); // slopes up to the right: first-base line
  const try1 = (a, b) => {
    let m: Loose = null;
    for (const p of p0) {
      const r = fit(fn(a, b), p.q, 10);
      if (!m || r.c < m.c) m = r;
    }
    R.push({ c: m.c + rate(a) + rate(b), a, b, q: m.q });
  };
  if (only) only.forEach((w) => try1(w.a, w.b));
  else for (const a of [null, ...A]) for (const b of [null, ...B]) try1(a, b);
  R.sort((x, y) => x.c - y.c);
  for (const w of R.slice(0, 5)) {
    const z = fit(fn(w.a, w.b), w.q, 40);
    w.q = z.q;
    w.c = z.c + rate(w.a) + rate(w.b);
  }
  R.sort((x, y) => x.c - y.c);
  const w = R[0],
    z = w,
    c = w.c,
    B0 = baseSpots(opt.base),
    marks: Loose = {};
  for (const k of ['home', 'first', 'second', 'third'])
    marks[k] = toPicture(z.q, B0[k]);
  return {
    marks,
    cam: z.q.slice(0, 8),
    score: c,
    total: c,
    top: R.slice(0, 4),
    lines: (w.a ? 1 : 0) + (w.b ? 1 : 0),
    a: w.a,
    b: w.b,
    next: R[1] ? R[1].c - w.c : 99,
  };
}

/** Flat white bars that sit at the end of chalk, near where a base should be. */
function findBags(m, W, H, cam, name, opt, wide = 1) {
  const B = baseSpots(opt.base)[name],
    h0 = toPicture(cam, [0, 0, 0]),
    z0 = toPicture(cam, B),
    d = Math.hypot(B[0] - cam[0], B[1] - cam[1]),
    F = Math.exp(cam[6]),
    k1 = W / 1920,
    w = ((F * 0.42) / d) * k1,
    cx = W / 2,
    cy = H / 2,
    line = name !== 'second',
    rx = (line ? 130 : 120) * wide * k1,
    ry = (line ? 38 : 45) * wide * k1,
    X0 = Math.round(z0[0] * k1 + cx),
    Y0 = Math.round(z0[1] * k1 + cy);
  const x0 = Math.max(0, (X0 - rx - 260) | 0),
    x1 = Math.min(W, (X0 + rx + 260) | 0),
    y0 = Math.max(1, (Y0 - ry - 70) | 0),
    y1 = Math.min(H - 1, (Y0 + ry + 90) | 0),
    Q = x1 - x0 + 1;
  if (x1 - x0 < 60 || y1 - y0 < 40) return [];
  const I = new Float64Array(Q * (y1 - y0));
  for (let y = y0; y < y1; y++)
    for (let x = x0, s = 0; x < x1; x++) {
      s += m[y * W + x];
      I[(y - y0) * Q + x - x0 + 1] = s;
    }
  const row = (y, a, b) => I[(y - y0) * Q + b - x0] - I[(y - y0) * Q + a - x0];
  const bar = (x, y, ww, sl, n = 5) => {
    const st = ww / n;
    let lo = 1e9,
      sum = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.round(x - ww / 2 + i * st),
        b = Math.max(a + 1, Math.round(x - ww / 2 + (i + 1) * st)),
        yy = y + Math.round(sl * ((i + 0.5) * st - ww / 2)),
        L = b - a;
      if (a < x0 || b > x1 || yy < y0 + 6 || yy > y1 - 8) return [-9, -9];
      const c = (row(yy, a, b) + row(yy + 1, a, b)) / 2 / L,
        u = (row(yy - 4, a, b) + row(yy - 5, a, b)) / 2 / L,
        v = (row(yy + 5, a, b) + row(yy + 6, a, b)) / 2 / L,
        g = c - Math.max(u, v);
      lo = Math.min(lo, g);
      sum += g / n;
      if (lo < -6) return [lo, lo];
    }
    return [lo, sum];
  };
  const all: Loose[] = [];
  for (
    let y = Math.max(y0 + 12, (Y0 - ry) | 0);
    y < Math.min(y1 - 12, Y0 + ry);
    y++
  )
    for (let x = Math.max(x0, (X0 - rx) | 0); x < Math.min(x1, X0 + rx); x += 2)
      for (const k of name === 'first'
        ? [0.8, 1.05, 1.4, 1.9]
        : [0.7, 0.9, 1.15])
        for (const sl of [-0.05, 0, 0.05, 0.1]) {
          const ww = w * k,
            [lo, sum] = bar(x, y, ww, sl);
          if (lo < 2.5) continue;
          const e = Math.max(5, Math.round(ww * 0.5)),
            l = Math.round(x - ww / 2),
            q = Math.round(x + ww / 2),
            ya = y - Math.round(sl * (ww / 2 + 4)),
            yb = y + Math.round(sl * (ww / 2 + 4));
          if (l - 4 - e < x0 || q + 4 + e > x1) continue;
          const c = (row(y, l, q) + row(y + 1, l, q)) / 2 / (q - l),
            en =
              c -
              Math.max(
                (row(ya, l - 4 - e, l - 4) + row(ya + 1, l - 4 - e, l - 4)) /
                  2 /
                  e,
                (row(yb, q + 4, q + 4 + e) + row(yb + 1, q + 4, q + 4 + e)) /
                  2 /
                  e
              );
          if (en < 0.45 * lo) continue; // a bag has ends
          let t = 0,
            on = 1;
          if (line) {
            const hx = h0[0] * k1 + cx,
              hy = h0[1] * k1 + cy,
              g = (y - hy) / (x - hx);
            for (let j = -3; j < 4; j++) {
              const z = bar(x, y + j, Math.max(ww, 18), g);
              t = Math.max(t, z[0] + 0.35 * z[1]);
            }
            let hit = 0,
              n = 0;
            for (let u = ww / 2 + 16; u < 230 * k1; u += 16) {
              const X = x + Math.sign(hx - x) * u;
              let b = -9;
              for (let j = -4; j < 10; j++)
                b = Math.max(
                  b,
                  bar(X, Math.round(y + g * (X - x)) + j, 16, g, 3)[0]
                );
              n++;
              if (b > 1.2) hit++;
            }
            on = hit / n;
            if (on < 0.45) continue;
          } // chalk runs from the bag toward home, and is sloped where the bag is flat
          const sc = lo + 0.35 * sum - 0.9 * t;
          if (sc > 2)
            all.push({
              x: (x - cx) / k1,
              y: (y + 0.5 - cy) / k1,
              s: sc,
              w: ww / k1,
              on,
            });
        }
  all.sort((a, b) => b.s * Math.sqrt(b.w) - a.s * Math.sqrt(a.w));
  const R: Loose[] = [];
  for (const o of all)
    if (
      R.length < 8 &&
      R.every((q) => Math.abs(q.x - o.x) > 18 || Math.abs(q.y - o.y) > 5)
    )
      R.push(o);
  return R;
}

/** One camera from every pitch, plus any foul lines, bases and people. The pitches alone are enough for a rough answer. */
export function fitAllPitches(q0, pit, a, b, opt, pts?, men?) {
  // one camera from every pitch, both foul lines and any bags
  const air = 1.225 * Math.exp((-opt.elev * FT) / 8500),
    u = Math.SQRT1_2,
    sd = [2.5, 3, 0.8, 0.8, 0.3, 0.05, 0.25, 0.05],
    mu = TYPICAL.slice(0, 8),
    S = [...sd],
    B = baseSpots(opt.base),
    hub = (e, k) =>
      Math.abs(e) > k
        ? Math.sign(e) * Math.sqrt(2 * k * Math.abs(e) - k * k)
        : e;
  for (const _ of pit) {
    mu.push(...TYPICAL.slice(17, 26));
    S.push(...SPREAD.slice(17, 26));
  }
  const idx = S.map((_, i) => i).filter((i) => i < 8 || (i - 8) % 9 !== 6),
    fn = (v) => {
      const r: Loose[] = [];
      for (const i of idx) r.push((v[i] - mu[i]) / S[i]);
      pit.forEach((P, k) => {
        const t0 = P[0].t,
          tr = simulateBall(
            v.slice(8 + 9 * k, 17 + 9 * k),
            air,
            P[P.length - 1].t - t0 + 0.5
          ),
          see = 2.5 * Math.sqrt(Math.max(1, P.length / 8));
        for (const w of P) {
          const z = toPicture(v, ballAt(tr, w.t - t0));
          r.push(hub((z[0] - w.x) / see, 3), hub((z[1] - w.y) / see, 3));
        }
        let j = 0;
        while (j < tr.length / 3 - 1 && tr[j * 3 + 1] > 0.3) j++;
        r.push(tr[j * 3] / 0.35, (tr[j * 3 + 2] - 0.75) / 0.6);
      });
      [a, b].forEach((s, j) => {
        if (!s) return;
        const d = j ? -u : u,
          p = toPicture(v, [d * 1.5, u * 1.5, 0]),
          q = toPicture(v, [d * 20, u * 20, 0]),
          L = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
        for (const [x, y] of [
          [s.x0, s.y0],
          [s.x1, s.y1],
        ])
          r.push(
            hub(
              ((q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0])) / L / 4,
              6
            )
          );
      });
      for (const k in pts || {}) {
        const z = toPicture(v, B[k]);
        r.push(
          hub((z[0] - pts[k][0]) / 4 / (pts[k][2] || 1), 4),
          hub((z[1] - pts[k][1]) / 2.5 / (pts[k][2] || 1), 4)
        );
      }
      for (const p of men || []) {
        const g = pictureToGround(v, p.x, p.y);
        r.push(
          g
            ? p.w *
                hub(
                  Math.log(
                    (Math.hypot(g[0] * FT - v[0], g[1] * FT - v[1]) *
                      (p.h - 1.5)) /
                      Math.exp(v[6]) /
                      1.68
                  ) /
                    (0.09 + 1.5 / p.h),
                  1.5
                )
            : 3 * p.w
        );
      }
      return r;
    }; // people are all about as tall
  const v0 = q0.slice(0, 8);
  for (const _ of pit) v0.push(...TYPICAL.slice(17, 26));
  const keep = SPREAD.slice();
  for (let i = 0; i < S.length; i++) SPREAD[i] = S[i];
  try {
    const w = leastSquares(
      fn,
      v0,
      20,
      idx.filter((i) => i > 7),
      true
    );
    return leastSquares(fn, w.q, 40, idx, true);
  } finally {
    for (let i = 0; i < keep.length; i++) SPREAD[i] = keep[i];
    SPREAD.length = keep.length;
  }
}

/** Improves on placeBases by finding bags that form a square with home. */
export function pinToBags(m, W, H, c, pitches, opt) {
  // c: placeBases' answer. Returns a camera pinned to the bags, or null
  const good = pitches
      .filter((p, i) => p.length > 14 && !c.odd.includes(i))
      .sort((a, b) => b.length - a.length)
      .slice(0, 4),
    one = good.slice(0, 1);
  if (!one.length) return null;
  const rate = (s) => (s ? -Math.min(10, s.len / 50) : 14),
    A: Loose[] = [],
    P = (p) =>
      Object.fromEntries(
        Object.entries(p as Loose)
          .filter((z: Loose) => z[1])
          .map(([k, o]: Loose) => [k, [o.x, o.y]])
      );
  for (const w of c.top.slice(0, 5)) {
    const q0 = fitAllPitches(w.q, one, w.a, w.b, opt, null).q,
      F = findBags(m, W, H, q0, 'first', opt),
      T = findBags(m, W, H, q0, 'third', opt),
      top = Math.max(10, ...F.map((o) => o.s), ...T.map((o) => o.s)),
      R: Loose[] = [];
    const go = (p, q) => {
      const r = fitAllPitches(q, one, w.a, w.b, opt, P(p));
      let e = 0;
      for (const k of ['first', 'third'])
        if (p[k]) e += 9 * Math.min(1, p[k].s / top);
      const o: Loose = {
        p,
        q: r.q,
        raw: r.c,
        c: r.c - e + rate(w.a) + rate(w.b),
        a: w.a,
        b: w.b,
      };
      R.push(o);
      return o;
    };
    for (const t of [null, ...T.filter((o) => o.s > 0.3 * top).slice(0, 4)])
      for (const f of [null, ...F.filter((o) => o.s > 0.3 * top).slice(0, 5)])
        go({ first: f, third: t }, q0);
    R.sort((x, y) => x.c - y.c);
    let b = R[0];
    if (b.p.first && b.p.third) {
      const z = toPicture(b.q, baseSpots(opt.base).second),
        b0 = b;
      for (const o of findBags(m, W, H, b0.q, 'second', opt, 0.5)
        .filter(
          (o) =>
            Math.abs(o.x - z[0]) < 45 &&
            Math.abs(o.y - z[1]) < 16 &&
            o.s > 0.3 * top
        )
        .slice(0, 5)) {
        const n = go({ ...b0.p, second: o }, b0.q);
        n.c -= 4 * Math.min(1, o.s / 15);
        if (n.raw < b0.raw + 4 && n.c < b.c) b = n;
      }
    }
    A.push(b);
  }
  A.sort((x, y) => x.c - y.c);
  const w = A[0],
    f = fitAllPitches(w.q, good, w.a, w.b, opt, P(w.p)),
    B = baseSpots(opt.base),
    marks: Loose = {};
  for (const k of ['home', 'first', 'second', 'third'])
    marks[k] = toPicture(f.q, B[k]);
  return {
    marks,
    cam: f.q.slice(0, 8),
    bags: w.p,
    raw: w.raw,
    c: w.c,
    a: w.a,
    b: w.b,
    n: Object.values(w.p).filter(Boolean).length,
    sure: !!(w.a || w.p.first) && !!(w.b || w.p.third),
    alts: A,
  };
}
