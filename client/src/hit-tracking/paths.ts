/**
 * Links moving spots into the paths of a pitched and a batted ball.
 *
 * C[i] is the list of spots seen in frame i. A spot is {x, y, A: pixels, yel: how yellow, iso: alone}.
 * A track is a list of spots with their frame number i. Distances are scaled by sc, so that they read as
 * pixels of a 1920-wide picture.
 */
import { Loose, PICTURE_WIDTH, median, view } from './view';

const MIN_SCORE = 12;
const MIN_YELLOW = 9;
const CLEAR_HIT = 14; // Enough to overrule what else the end of a pitch looks like

/** Least-squares parabola through (t, v), read at one time. */
function parabolaAt(t, v, at) {
  // least-squares parabola
  let s0 = 0,
    s1 = 0,
    s2 = 0,
    s3 = 0,
    s4 = 0,
    a = 0,
    b = 0,
    c = 0;
  t.forEach((x, i) => {
    const q = x * x;
    s0++;
    s1 += x;
    s2 += q;
    s3 += q * x;
    s4 += q * q;
    a += v[i];
    b += v[i] * x;
    c += v[i] * q;
  });
  const D =
    s0 * (s2 * s4 - s3 * s3) -
    s1 * (s1 * s4 - s2 * s3) +
    s2 * (s1 * s3 - s2 * s2);
  if (Math.abs(D) < 1e-9) return v[v.length - 1];
  const k0 =
      (a * (s2 * s4 - s3 * s3) -
        s1 * (b * s4 - c * s3) +
        s2 * (b * s3 - c * s2)) /
      D,
    k1 =
      (s0 * (b * s4 - c * s3) -
        a * (s1 * s4 - s2 * s3) +
        s2 * (s1 * c - s2 * b)) /
      D,
    k2 =
      (s0 * (s2 * c - s3 * b) -
        s1 * (s1 * c - s2 * b) +
        a * (s1 * s3 - s2 * s2)) /
      D;
  return k0 + k1 * at + k2 * at * at;
}

/** Where a tracked ball should be in frame i. */
function predictNext(tr, i) {
  const q = tr.slice(-6),
    L = q[q.length - 1],
    dt = i - L.i;
  if (q.length >= 6) {
    const t = q.map((z) => z.i - L.i);
    return [
      parabolaAt(
        t,
        q.map((z) => z.x),
        dt
      ),
      parabolaAt(
        t,
        q.map((z) => z.y),
        dt
      ),
    ];
  }
  const v: Loose[] = [];
  for (let k = 1; k < q.length; k++) {
    const d = q[k].i - q[k - 1].i;
    v.push([(q[k].x - q[k - 1].x) / d, (q[k].y - q[k - 1].y) / d]);
  }
  let r = 0.88;
  if (v.length > 1) {
    const z: Loose[] = [];
    for (let k = 1; k < v.length; k++)
      z.push(Math.hypot(...v[k]) / Math.max(Math.hypot(...v[k - 1]), 1e-3));
    r = Math.min(1.05, Math.max(0.7, median(z)));
  }
  const g = Math.abs(1 - r) < 1e-6 ? dt : (r * (1 - Math.pow(r, dt))) / (1 - r),
    l = v[v.length - 1];
  return [L.x + l[0] * g, L.y + l[1] * g];
}

/** A hit that leaves from near a known point, such as where the pitch was about to arrive. */
function findHitFromHome(C, i0, home) {
  const sc = PICTURE_WIDTH / 1920;
  let best: Loose = { S: -99, tr: null };
  const used = new Set();
  for (let s = i0 + 1; s < Math.min(i0 + 22, C.length - 3); s++)
    C[s].forEach((p, ia) => {
      if (!p.iso || p.yel < 4) return;
      const rx = p.x - home[0],
        ry = p.y - home[1];
      C[s + 1].forEach((q, ib) => {
        if (q.yel < 4 || used.has(s + ',' + ia + ',' + ib)) return;
        const vx = q.x - p.x,
          vy = q.y - p.y,
          sp = Math.hypot(vx, vy);
        if (
          sp < 4 * sc ||
          sp > 110 * sc ||
          rx * vx + ry * vy <= 0 ||
          Math.abs(rx * vy - ry * vx) / sp > 170 * sc
        )
          return;
        const tr = [
            { i: s, ...p },
            { i: s + 1, ...q },
          ],
          ids = [
            [s, ia],
            [s + 1, ib],
          ];
        let gap = 0;
        for (let i = s + 2; i < C.length && gap < 5; i++) {
          const [X, Y] = predictNext(tr, i),
            a1 = tr[tr.length - 1],
            a0 = tr[tr.length - 2],
            v2 = Math.hypot(a1.x - a0.x, a1.y - a0.y) / (a1.i - a0.i),
            A = median(tr.slice(-4).map((z) => z.A));
          let bj = -1,
            bc = 1e9,
            be = 0;
          C[i].forEach((c, j) => {
            const e = Math.hypot(c.x - X, c.y - Y),
              k = e + 4 * sc * Math.abs(Math.log((c.A + 4) / (A + 4)));
            if (k < bc) {
              bc = k;
              bj = j;
              be = e;
            }
          });
          if (
            bj >= 0 &&
            be < Math.max(3, 0.32 * v2) + sc * gap &&
            Math.abs(Math.log((C[i][bj].A + 4) / (A + 4))) < 1.3
          ) {
            tr.push({ i, ...C[i][bj] });
            ids.push([i, bj]);
            gap = 0;
          } else gap++;
        }
        for (let k = tr.length - 1; k > 3 && k >= tr.length - 2; k--)
          if (tr[k].i - tr[k - 1].i >= 3) {
            tr.length = k;
            ids.length = k;
            break;
          }
        const n = tr.length;
        if (n >= 5)
          for (let k = 1; k < n; k++)
            if (ids[k][0] === ids[k - 1][0] + 1)
              used.add(ids[k - 1][0] + ',' + ids[k - 1][1] + ',' + ids[k][1]);
        if (n < 4) return;
        const m = Math.min(3, n - 1);
        if (tr[m].y - tr[0].y > 3 * sc) return; // toward the camera, such as a throw back
        if (tr[0].y > home[1] && tr[n - 1].y > tr[0].y) return; // starts low and ends lower: a throw or drop near home
        const d2: Loose[] = [];
        for (let k = 2; k < n; k++)
          d2.push(
            Math.hypot(
              tr[k].x - 2 * tr[k - 1].x + tr[k - 2].x,
              tr[k].y - 2 * tr[k - 1].y + tr[k - 2].y
            )
          );
        const rough = n > 4 ? median(d2) / sc : 5,
          yel = median(tr.slice(0, 6).map((z) => z.yel));
        let S =
          Math.min(n, 25) -
          (tr[n - 1].i - s + 1 - n) -
          0.8 * (s - i0) +
          Math.min(10, sp / sc / 4) +
          Math.min(8, yel / 5) -
          Math.min(8, rough);
        if (
          median(tr.slice(-3).map((z) => z.A)) >
          1.3 * median(tr.slice(0, 3).map((z) => z.A))
        )
          S -= 10;
        if (S > best.S) best = { S, tr, yel };
      });
    });
  best.ok = !!best.tr && best.S >= MIN_SCORE && best.yel >= MIN_YELLOW;
  return best;
}

/** 0 for a perfect curve. Real balls are smooth; specks joined by accident are not. */
const jerkiness = (tr) => {
  const d: Loose[] = [];
  for (let k = 3; k < tr.length; k++)
    if (tr[k].i - tr[k - 3].i === 3)
      d.push(
        Math.hypot(
          tr[k].x - 3 * tr[k - 1].x + 3 * tr[k - 2].x - tr[k - 3].x,
          tr[k].y - 3 * tr[k - 1].y + 3 * tr[k - 2].y - tr[k - 3].y
        )
      );
  return d.length > 3 ? (median(d) * 1920) / PICTURE_WIDTH : 99;
}; // 0 for a perfect curve

/** How far a track strays, in pixels of a 1920-wide picture, from what any thrown ball looks like through a lens: x=(a+bt)/(1+ct), y=(d+et+ft²)/(1+ct) */
export function strayFromThrownPath(tr) {
  const m = (tr[0].i + tr[tr.length - 1].i) / 2,
    h = (tr[tr.length - 1].i - tr[0].i) / 2 || 1,
    k = PICTURE_WIDTH / 2,
    A = Array.from({ length: 6 }, () => new Float64Array(7));
  const row = (v, w) => {
    for (let i = 0; i < 6; i++)
      for (let j = 0; j < 7; j++) A[i][j] += v[i] * (j < 6 ? v[j] : w);
  };
  for (const z of tr) {
    const t = (z.i - m) / h,
      x = (z.x - k) / k,
      y = (z.y - view.height / 2) / k;
    row([1, t, 0, 0, 0, -t * x], x);
    row([0, 0, 1, t, t * t, -t * y], y);
  }
  for (let i = 0; i < 6; i++) {
    A[i][i] += 1e-9;
    let p = i;
    for (let q = i + 1; q < 6; q++)
      if (Math.abs(A[q][i]) > Math.abs(A[p][i])) p = q;
    [A[i], A[p]] = [A[p], A[i]];
    for (let q = 0; q < 6; q++)
      if (q !== i) {
        const f = A[q][i] / A[i][i];
        for (let j = i; j < 7; j++) A[q][j] -= f * A[i][j];
      }
  }
  const c = A.map((q, i) => q[6] / q[i]);
  let s = 0;
  const e: Loose[] = [];
  for (const z of tr) {
    const t = (z.i - m) / h,
      w = 1 + c[5] * t,
      v =
        ((c[0] + c[1] * t) / w - (z.x - k) / k) ** 2 +
        ((c[2] + c[3] * t + c[4] * t * t) / w - (z.y - view.height / 2) / k) **
          2;
    s += v;
    e.push(v);
  }
  return { px: Math.sqrt(s / tr.length) * 960, c: c[5], e };
}

/** The pitch: a small yellow ball that rises, falls and grows as it comes in, ending before frame iS. */
export function findPitch(C, iS) {
  const sc = PICTURE_WIDTH / 1920,
    lo = Math.max(0, iS - Math.round(2.4 * view.fps)),
    hi = Math.min(C.length, iS + Math.round(0.1 * view.fps)),
    used = new Set(),
    part: Loose[] = [];
  let best: Loose = { S: -99, tr: null };
  const judge = (tr) => {
    const n = tr.length;
    if (n < 10) return;
    let top = 0;
    tr.forEach((z, k) => {
      if (z.y < tr[top].y) top = k;
    });
    const yel = median(tr.map((z) => z.yel)),
      d2: Loose[] = [];
    for (let k = 2; k < n; k++)
      d2.push(
        Math.hypot(
          tr[k].x - 2 * tr[k - 1].x + tr[k - 2].x,
          tr[k].y - 2 * tr[k - 1].y + tr[k - 2].y
        )
      );
    const up = tr[0].y - tr[top].y,
      down = tr[n - 1].y - tr[top].y,
      g =
        median(tr.slice(-4).map((z) => z.A)) /
        median(tr.slice(0, 4).map((z) => z.A));
    const J = jerkiness(tr),
      cut = up < 8 * sc && tr[0].i <= 5 && down > 60 * sc && J < 6;
    if (
      tr[n - 1].i - tr[0].i > 1.95 * view.fps ||
      (up < 8 * sc && !cut) ||
      down < 15 * sc ||
      g < (cut ? 0.8 : 1.25) ||
      (yel < 6 && (yel < -1 || n < 13 || J > 3.2))
    )
      return;
    const S =
      Math.min(n, 45) -
      (tr[n - 1].i - tr[0].i + 1 - n) +
      Math.min(8, yel / 5) -
      median(d2) / sc +
      Math.min(8, down / sc / 20);
    if (S < best.S || S < 20) return;
    let f = strayFromThrownPath(tr);
    const lim = f.px > 3.3 ? 2.3 : 3.3;
    if (lim < 3)
      for (
        let k = Math.floor(n * 0.16);
        k > 0 && f.px > 2 && tr.length > 12;
        k--
      ) {
        const w = f.e.indexOf(Math.max(...f.e));
        if (f.e[w] < 4 * median(f.e)) break;
        tr = tr.filter((_, i) => i !== w);
        f = strayFromThrownPath(tr);
      } // a stray speck or two can get picked up
    if (
      f.px > lim ||
      (f.c * 2 * view.fps) / (tr[tr.length - 1].i - tr[0].i) >
        (cut ? -0.15 : -0.4)
    )
      return; // a real pitch fits closely and grows at a steady rate
    const S2 = S - 1.5 * (n - tr.length);
    if (S2 > best.S) best = { S: S2, tr, yel, g, f };
  };
  const grow = (tr, ids, dir) => {
    // follow the track forward (1) or backward (-1)
    const v = tr.map((z) => ({ ...z, i: z.i * dir }));
    if (dir < 0) v.reverse();
    let gap = 0;
    for (let i = v[v.length - 1].i + 1; gap < 6; i++) {
      const f = i * dir;
      if (f < lo || f >= hi) break;
      const c = C[f] || [],
        [X, Y] = predictNext(v, i),
        a1 = v[v.length - 1],
        a0 = v[v.length - 2],
        v2 = Math.hypot(a1.x - a0.x, a1.y - a0.y) / (a1.i - a0.i),
        A = median(v.slice(-4).map((z) => z.A));
      let bj = -1,
        bc = 1e9,
        be = 0;
      c.forEach((q, j) => {
        const e = Math.hypot(q.x - X, q.y - Y),
          k =
            e +
            4 * sc * Math.abs(Math.log((q.A + 4) / (A + 4))) +
            (q.yel < 2 ? 2 : 0);
        if (k < bc) {
          bc = k;
          bj = j;
          be = e;
        }
      });
      if (
        bj >= 0 &&
        be < Math.max(2.5, 0.3 * v2) + sc * gap &&
        Math.abs(Math.log((c[bj].A + 4) / (A + 4))) < 1.1
      ) {
        v.push({ i, ...c[bj] });
        ids.push(f + ',' + bj);
        gap = 0;
      } else gap++;
    }
    const o = v.map((z) => ({ ...z, i: z.i * dir }));
    return dir < 0 ? o.reverse() : o;
  };
  for (let s = lo; s < iS - 4; s++) {
    const pale = (C[s] || []).length > 70 ? 4 : -1.5;
    (C[s] || []).forEach((p, ia) => {
      if (!p.iso || p.yel < pale || used.has(s + ',' + ia)) return;
      (C[s + 1] || []).forEach((q, ib) => {
        if (q.yel < pale || used.has(s + 1 + ',' + ib)) return;
        const sp = Math.hypot(q.x - p.x, q.y - p.y);
        if (
          sp < 1.5 * sc ||
          sp > 45 * sc ||
          Math.abs(Math.log((p.A + 4) / (q.A + 4))) > 0.7
        )
          return;
        const ids = [s + ',' + ia, s + 1 + ',' + ib];
        let tr = grow(
          [
            { i: s, ...p },
            { i: s + 1, ...q },
          ],
          ids,
          1
        );
        if (tr.length < 4) return;
        tr = grow(tr, ids, -1);
        const n = tr.length;
        if (n < 7) return;
        ids.forEach((k) => used.add(k));
        if (jerkiness(tr) < 6 || n > 9) part.push(tr);
        judge(tr);
      });
    });
  }
  // near the top of its arc the ball hardly moves and can drop out: join a rise and a fall that make one curve
  part.sort((a, b) => a[0].i - b[0].i);
  for (const a of part)
    for (const b of part) {
      if (
        a === b ||
        b[0].i < a[0].i + 4 ||
        b[b.length - 1].i < a[a.length - 1].i + 4
      )
        continue;
      const e = a[a.length - 1].i,
        f = b[0].i;
      if (f - e > 12 || e - f > 9) continue;
      const m = (e + f) / 2,
        x = a.filter((z) => z.i <= Math.min(e, m)),
        y = b.filter(
          (z) =>
            z.i >= Math.max(f, m) && z.i > (x.length ? x[x.length - 1].i : 0)
        );
      if (x.length < 4 || y.length < 4) continue;
      const w = [...x.slice(-7), ...y.slice(0, 7)],
        t = w.map((z) => z.i - m);
      let bad = 0;
      for (const z of w)
        bad +=
          Math.hypot(
            parabolaAt(
              t,
              w.map((q) => q.x),
              z.i - m
            ) - z.x,
            parabolaAt(
              t,
              w.map((q) => q.y),
              z.i - m
            ) - z.y
          ) / w.length;
      if (bad > 4 * sc + 0.8) continue;
      const X = x[x.length - 1],
        Y = y[0];
      if (
        Math.abs(
          Math.log(
            (median(x.slice(-4).map((z) => z.A)) + 4) /
              (median(y.slice(0, 4).map((z) => z.A)) + 4)
          )
        ) > 1.1
      )
        continue;
      judge([...x, ...y]);
    }
  best.ok = !!best.tr && best.S >= 12;
  if (best.ok) {
    while (
      best.tr.length > 8 &&
      best.tr[best.tr.length - 1].y <= best.tr[best.tr.length - 2].y
    )
      best.tr.pop();
    best.bounce = findBounce(C, best.tr);
  }
  return best;
}

/** Where a falling ball turns back up while still coming closer: it hit the ground. */
function findBounce(C, tr) {
  // where a falling ball turns back up while still coming closer: it hit the ground
  const sc = PICTURE_WIDTH / 1920,
    L = tr[tr.length - 1],
    K = tr[tr.length - 3],
    vy = (L.y - K.y) / (L.i - K.i),
    vx = (L.x - K.x) / (L.i - K.i);
  let b: Loose = null;
  if (vy < 12 * sc) return null;
  for (let i = L.i + 1; i <= L.i + 3; i++)
    for (const c of C[i] || []) {
      if (
        c.yel < 3 ||
        Math.abs(c.x - L.x - vx * (i - L.i)) > 28 * sc ||
        c.y < L.y - 35 * sc
      )
        continue;
      for (const d of C[i + 1] || []) {
        if (d.yel < 3 || Math.abs(d.x - c.x - vx) > 16 * sc) continue;
        const up = c.y - d.y;
        if (up < 0.12 * vy || up > 0.75 * vy) continue;
        const e = (C[i + 2] || []).find(
          (q) =>
            q.yel >= 3 &&
            Math.abs(q.y - (d.y - up * 0.85)) < 9 * sc &&
            Math.abs(q.x - 2 * d.x + c.x) < 12 * sc
        );
        if (!e || (d.A + e.A) / 2 < 0.6 * L.A) continue;
        const k = (c.y + up * (i - L.i) - L.y) / (vy + up);
        if (k < -0.5 || k > i - L.i + 0.6) continue;
        const y = (L.y + vy * k + Math.min(c.y, L.y + vy * k)) / 2,
          z: Loose = {
            i: L.i + (y - L.y) / vy,
            x: L.x + vx * k,
            y,
            gap: i - L.i,
          };
        if (!b || z.gap < b.gap) b = z;
      }
    }
  return b;
}

/** A hit that leaves from where the pitch ended. Knowing that place, colour matters less. */
function findHitAfterPitch(C, i0, P) {
  const sc = PICTURE_WIDTH / 1920,
    L = P[P.length - 1],
    K = P[Math.max(0, P.length - 4)],
    vx = (L.x - K.x) / Math.max(1, L.i - K.i),
    vy = (L.y - K.y) / Math.max(1, L.i - K.i),
    heard = i0 != null;
  let best: Loose = { S: -99, tr: null };
  if (!heard) i0 = L.i + 2;
  const late = Math.max(i0, L.i);
  for (
    let s = L.i + 1;
    s < Math.min(late + (heard ? 9 : 11), C.length - 3);
    s++
  )
    for (const p of C[s] || []) {
      if (p.yel < (C[s].length > 70 ? 3 : -3) || p.A > 500) continue;
      const W = Math.min(8, s - 1 - L.i);
      for (const g of [1, 2])
        for (const q of C[s + g] || []) {
          if (q.yel < -3 || Math.abs(Math.log((p.A + 4) / (q.A + 4))) > 0.9)
            continue;
          const ux = q.x - p.x,
            uy = q.y - p.y,
            D = Math.hypot(ux, uy),
            sp = D / g;
          if (sp < 4 * sc || sp > 120 * sc) continue;
          let off = 1e9,
            far = 0; // the bat met the ball somewhere along the rest of its fall
          for (let w = 0; w <= W; w++) {
            const rx = p.x - L.x - vx * w,
              ry = p.y - L.y - vy * w,
              f = Math.hypot(rx, ry);
            if (
              (f > 40 * sc && (rx * ux + ry * uy) / f / D < 0.7) ||
              f > (s - L.i - w + 1) * Math.max(sp * 1.6, 60 * sc)
            )
              continue;
            const o = Math.abs(rx * uy - ry * ux) / D;
            if (o < off) {
              off = o;
              far = f;
            }
          }
          if (off > 70 * sc) continue;
          const tr = [
            { i: s, ...p },
            { i: s + g, ...q },
          ];
          let gap = 0;
          for (let i = s + g + 1; i < C.length && gap < 4; i++) {
            const [X, Y] = predictNext(tr, i),
              a = tr[tr.length - 1],
              b = tr[tr.length - 2],
              v = Math.hypot(a.x - b.x, a.y - b.y) / (a.i - b.i),
              A = median(tr.slice(-4).map((z) => z.A));
            let c: Loose = null,
              bc = 1e9;
            for (const o of C[i]) {
              const e = Math.hypot(o.x - X, o.y - Y),
                da = Math.abs(Math.log((o.A + 4) / (A + 4))),
                k = e + 4 * sc * da;
              if (
                e < Math.max(2.5, 0.28 * v) + sc * gap &&
                da < 1.1 &&
                k < bc
              ) {
                bc = k;
                c = o;
              }
            }
            if (c) {
              tr.push({ i, ...c });
              gap = 0;
            } else gap++;
          }
          const n = tr.length;
          if (n < 5) continue;
          const z = tr[n - 1],
            y = tr[n - 2],
            yel = median(tr.slice(0, 8).map((t) => t.yel)),
            go = Math.hypot(z.x - tr[0].x, z.y - tr[0].y),
            ex = z.x + (z.x - y.x) * 1.3,
            ey = z.y + (z.y - y.y) * 1.3,
            out = ey < 0 || ex < 0 || ex > PICTURE_WIDTH;
          if (n < 6 && !(out && yel > 14)) continue;
          if (go < 70 * sc) continue;
          const w = tr.slice(0, 20),
            f = n > 4 ? strayFromThrownPath(w) : { px: 1, c: 0 },
            J = n > 6 ? jerkiness(tr) : 2;
          if (f.px > (n < 7 ? 2 : 4.5) || J > 5) continue;
          const big =
            median(tr.slice(-3).map((t) => t.A)) /
            median(tr.slice(0, 3).map((t) => t.A));
          if (big > 1.3 || (f.c < 0 && z.y > tr[0].y - 12 * sc && big > 0.8))
            continue; // coming closer: a missed pitch or a throw back
          const S =
            Math.min(n, 25) -
            (z.i - s + 1 - n) -
            (heard ? 1 : 0.6) * Math.max(0, s - late) -
            0.25 * (s - L.i) +
            Math.max(-3, Math.min(8, yel / 5)) +
            Math.min(6, go / sc / 60) -
            1.5 * J -
            off / sc / 20 +
            (out && n < 12 ? 5 : 0);
          if (S > best.S) best = { S, tr, yel, J, off: off / sc, f };
        }
    }
  best.ok = !!best.tr && best.S >= (best.yel >= 6 ? 7 : 9) + (heard ? 0 : 1);
  return best;
}

/** The sharpest sound near the end of a pitch, and the ball that left from there. */
export function hitFromPitch(C, E, p) {
  const z = p.tr[p.tr.length - 1].i,
    s =
      E.filter(
        (e) => e.i > z - 0.12 * view.fps && e.i < z + 0.4 * view.fps
      ).sort((a, b) => b.s - a.s)[0] || null;
  let h: Loose = null,
    gr = false;
  // The last few points can be specks from the bat or the dirt, so also try leaving them out
  for (let cut = 0; cut <= 3 && p.tr.length - cut > 12; cut++) {
    const tr = p.tr.slice(0, p.tr.length - cut);
    const try1 = findHitAfterPitch(C, s ? s.i : null, tr);
    const enough = p.bounce || cut ? CLEAR_HIT : 0;
    if (try1.ok && try1.S >= enough && (!h || try1.S > h.S + 2)) {
      h = try1;
      h.cut = cut;
    }
  }
  if (h && h.cut) p.tr = p.tr.slice(0, p.tr.length - h.cut);
  // Dust at contact can look like a bounce. A clear hit settles it.
  if (h) p.bounce = null;
  h = h || { ok: false };
  if (!p.bounce) {
    const L = p.tr[p.tr.length - 1],
      roll = () => {
        const g = findGroundBall(C, Math.max(s.i, z), [L.x, L.y]),
          f = g.ok && strayFromThrownPath(g.tr),
          a = g.tr && g.tr[0],
          b = g.tr && g.tr[g.tr.length - 1];
        if (
          g.ok &&
          (f.px > 19 ||
            (f.c * 2 * view.fps) / (b.i - a.i) < 0.7 ||
            (f.px > 5 && a.y - b.y > (90 * PICTURE_WIDTH) / 1920))
        )
          g.ok = false;
        return g;
      };
    if (!h.ok && s) {
      const K = p.tr[p.tr.length - 4],
        w = Math.max(0, Math.min(7, s.i - z)),
        dx = (L.x - K.x) / (L.i - K.i),
        dy = (L.y - K.y) / (L.i - K.i);
      for (const u of w > 1 ? [0, w] : [0]) {
        const b = findHitFromHome(C, Math.max(s.i, z), [
          L.x + dx * u,
          L.y + dy * u,
        ]);
        if (
          b.ok &&
          (strayFromThrownPath(b.tr.slice(0, 20)).px > 4.5 || b.tr[0].i <= z)
        )
          b.ok = false;
        if (b.ok && (!h.ok || b.S > h.S)) h = b;
      }
    }
    if (s && (!h.ok || (h.tr.length < 9 && h.S < 10))) {
      const g = roll();
      if (g.ok && (!h.ok || g.S > h.S + 4)) {
        h = g;
        gr = true;
      }
    }
    if (!h.ok) h = null;
  }
  if (h && !h.ok) h = null;
  return { p, s, h, gr };
}

/** Every pitch in a recorded stretch, each with its hit if there was one. E lists the sharp sounds as {i: frame, s: loudness}. */
export function findPlays(C, E) {
  // E: [{t,s,i}] sounds, i = frame just before the sound
  const P: Loose[] = [];
  for (
    let k = Math.round(0.7 * view.fps);
    k < C.length + Math.round(0.5 * view.fps);
    k += Math.round(0.5 * view.fps)
  ) {
    const p = findPitch(C, k);
    if (!p.ok) continue;
    const a = p.tr[0].i,
      z = p.tr[p.tr.length - 1].i,
      o = P.findIndex((q) => q.tr[0].i < z && a < q.tr[q.tr.length - 1].i);
    if (o < 0) P.push(p);
    else if (p.S > P[o].S) P[o] = p;
  }
  return P.map((p) => hitFromPitch(C, E, p)).sort(
    (a, b) => a.p.tr[0].i - b.p.tr[0].i
  );
}

/** A ground ball: runs away from home, slows steadily, and may bounce or pass behind people. */
function findGroundBall(C, i0, home) {
  const sc = PICTURE_WIDTH / 1920;
  let best: Loose = { S: -99, tr: null };
  for (let s = i0 + 1; s < Math.min(i0 + 9, C.length - 4); s++)
    for (const p of C[s] || []) {
      if (
        p.yel < 6 ||
        p.A > 400 ||
        Math.abs(p.x - home[0]) > 330 * sc ||
        Math.abs(p.y - home[1]) > 190 * sc
      )
        continue;
      for (let g = 1; g <= 2; g++)
        for (const q of C[s + g] || []) {
          const vx0 = (q.x - p.x) / g,
            vy0 = (q.y - p.y) / g,
            sp = Math.hypot(vx0, vy0);
          if (
            q.yel < 6 ||
            sp < 9 * sc ||
            sp > 110 * sc ||
            Math.abs(Math.log((p.A + 4) / (q.A + 4))) > 0.8
          )
            continue;
          if ((p.x - home[0]) * vx0 < -40 * sc * Math.abs(vx0)) continue; // sideways motion must lead away from home
          const tr = [
            { i: s, ...p },
            { i: s + g, ...q },
          ];
          let vx = vx0,
            vy = vy0,
            r = 0.93,
            gap = 0,
            lost = 0;
          for (let i = s + g + 1; i < C.length && gap < 9; i++) {
            const L = tr[tr.length - 1],
              dt = i - L.i,
              f = ((1 - Math.pow(r, dt)) / (1 - r)) * r,
              X = L.x + vx * f,
              Y = L.y + vy * f,
              V = Math.hypot(vx, vy) * Math.pow(r, dt - 1),
              A = median(tr.slice(-3).map((z) => z.A));
            let b: Loose = null,
              bc = 1e9;
            for (const c of C[i] || []) {
              if (c.yel < 5) continue;
              const ex = Math.abs(c.x - X),
                ey = Math.abs(c.y - Y),
                da = Math.abs(Math.log((c.A + 4) / (A + 4)));
              if (
                ex > Math.max(3, 0.3 * V) + 0.8 * sc * gap ||
                ey > Math.max(4, 1.3 * Math.abs(vy) + 0.45 * V) + sc * gap ||
                da > 0.9
              )
                continue;
              const k = ex + 0.4 * ey + 3 * da;
              if (k < bc) {
                bc = k;
                b = c;
              }
            }
            if (!b) {
              gap++;
              continue;
            }
            const nx = (b.x - L.x) / dt,
              ny = (b.y - L.y) / dt;
            if (Math.abs(vx) > 4 * sc)
              r = Math.min(
                1,
                Math.max(
                  0.8,
                  0.7 * r +
                    0.3 *
                      Math.pow(Math.min(1.1, Math.max(0.6, nx / vx)), 1 / dt)
                )
              );
            vx = 0.4 * vx + 0.6 * nx;
            vy = ny;
            lost += gap;
            gap = 0;
            tr.push({ i, ...b });
          }
          const n = tr.length;
          if (n < 7) continue;
          const a = tr[0],
            z = tr[n - 1],
            d2: Loose[] = [];
          for (let k = 2; k < n; k++) {
            const u = (tr[k].x - tr[k - 1].x) / (tr[k].i - tr[k - 1].i),
              w = (tr[k - 1].x - tr[k - 2].x) / (tr[k - 1].i - tr[k - 2].i);
            d2.push(Math.abs(u - w));
          }
          const yel = median(tr.map((q) => q.yel)),
            go = Math.hypot(z.x - a.x, z.y - a.y);
          if (
            yel < 9 ||
            go < 90 * sc ||
            median(tr.slice(-3).map((q) => q.A)) >
              1.2 * median(tr.slice(0, 3).map((q) => q.A))
          )
            continue;
          const S =
            n -
            0.35 * lost +
            Math.min(6, yel / 4) -
            (1.2 * median(d2)) / sc -
            0.5 * (s - i0);
          if (S > best.S) best = { S, tr, yel };
        }
    }
  best.ok = !!best.tr && best.S >= 8;
  if (best.ok) {
    let k = 1;
    const t = best.tr;
    while (
      k < t.length - 1 &&
      !(
        t[k].y - t[k - 1].y > 1.5 * sc * (t[k].i - t[k - 1].i) &&
        t[k + 1].y < t[k].y
      )
    )
      k++;
    best.first = k < t.length - 1 ? k : -1;
  } // where it first bounced
  return best;
}
