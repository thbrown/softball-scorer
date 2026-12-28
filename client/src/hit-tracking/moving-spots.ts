import { Loose, PICTURE_WIDTH, median, view } from './view';

const THR = 12; // How much a pixel has to change to count as movement
// A smoothed pixel can only reach THR if it or a neighbour changed at least this much
const STRONG = Math.ceil((THR * 16 + 8) / 16);
let dif: Uint8Array;
let vis: Uint8Array;
let stk: Int32Array;

/** Call once the picture height is known */
export function allocate() {
  const n = PICTURE_WIDTH * view.height;
  dif = new Uint8Array(n);
  vis = new Uint8Array(n);
  stk = new Int32Array(n);
}

/**
 * Sets vis to 1 where the change, smoothed over 3 x 3 pixels, reaches THR. Most of a picture doesn't move,
 * so only pixels next to a strong change are worked out. stk holds the strong ones.
 */
function smoothAndThreshold(W: number, n: number, strong: number) {
  const T = THR * 16 + 8;
  const first = W + 1;
  const last = n - W - 2;
  const at = (i: number) => (i >= first && i <= last ? dif[i] : 0);
  vis.fill(0);
  for (let s = 0; s < strong; s++) {
    const c = stk[s];
    if (c < first || c > last) {
      continue;
    }
    for (let dy = -W; dy <= W; dy += W) {
      for (let i = c + dy - 1; i <= c + dy + 1; i++) {
        if (vis[i]) {
          continue;
        }
        let sum: number;
        if (i > first + W && i < last - W) {
          sum =
            dif[i] * 4 +
            (dif[i - 1] + dif[i + 1] + dif[i - W] + dif[i + W]) * 2 +
            dif[i - W - 1] +
            dif[i - W + 1] +
            dif[i + W - 1] +
            dif[i + W + 1];
        } else {
          sum =
            at(i) * 4 +
            (at(i - 1) + at(i + 1) + at(i - W) + at(i + W)) * 2 +
            at(i - W - 1) +
            at(i - W + 1) +
            at(i + W - 1) +
            at(i + W + 1);
        }
        vis[i] = sum >= T ? 1 : 3; // 3 is worked out, but too weak
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (vis[i] === 3) {
      vis[i] = 0;
    }
  }
}

/** Small things that moved: spots in frame f that differ from a frame before (a) and a frame after (b). A and B line those frames up with f. */
export function findMovingSpots(a, f, b, A = [0, 0], B = [0, 0], soft = 0) {
  // f compared with a frame before and a frame after, each slid by whole pixels to line up with f
  const n = PICTURE_WIDTH * view.height,
    W = PICTURE_WIDTH,
    oa = (A[1] * W + A[0]) * 4,
    ob = (B[1] * W + B[0]) * 4,
    x0 = Math.max(0, -A[0], -B[0]),
    x1 = Math.min(W, W - A[0], W - B[0]),
    y0 = Math.max(0, -A[1], -B[1]),
    y1 = Math.min(view.height, view.height - A[1], view.height - B[1]);
  if (x0 || y0 || x1 < W || y1 < view.height) dif.fill(0);
  let strong = 0;
  for (let y = y0; y < y1; y++)
    for (let i = y * W + x0, e = y * W + x1, p = i * 4; i < e; i++, p += 4) {
      const u = p + oa,
        v = p + ob;
      let r = Math.abs(f[p] - a[u]),
        g = Math.abs(f[p + 1] - a[u + 1]),
        q = Math.abs(f[p + 2] - a[u + 2]);
      let m = r > g ? r : g;
      if (q > m) m = q;
      if (m > 3) {
        r = Math.abs(f[p] - b[v]);
        g = Math.abs(f[p + 1] - b[v + 1]);
        q = Math.abs(f[p + 2] - b[v + 2]);
        let k = r > g ? r : g;
        if (q > k) k = q;
        if (k < m) m = k;
        if (m > 6 && soft) {
          const w = W * 4;
          r =
            Math.abs(a[u + 5] - a[u - 3]) +
            Math.abs(a[u + 1 + w] - a[u + 1 - w]);
          g =
            Math.abs(b[v + 5] - b[v - 3]) +
            Math.abs(b[v + 1 + w] - b[v + 1 - w]);
          m -= (r > g ? r : g) * soft;
          if (m < 0) m = 0;
        }
      } else m = 0; // a moving camera makes sharp background edges look like movement

      dif[i] = m;
      if (m >= STRONG) stk[strong++] = i;
    }
  smoothAndThreshold(W, n, strong);
  const out: Loose[] = [];
  for (let i = 0; i < n; i++) {
    // connected components, 8 neighbours
    if (vis[i] !== 1) continue;
    let top = 0,
      A = 0,
      sx = 0,
      sy = 0,
      x0 = W,
      x1 = 0,
      y0 = view.height,
      y1 = 0;
    stk[top++] = i;
    vis[i] = 2;
    // stk doubles as the pixel list: pixels already read stay below "head"
    for (let head = 0; head < top; head++) {
      const c = stk[head],
        x = c % W,
        y = (c - x) / W;
      A++;
      sx += x;
      sy += y;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const X = x + dx,
            Y = y + dy;
          if (X < 0 || Y < 0 || X >= W || Y >= view.height) continue;
          const k = Y * W + X;
          if (vis[k] === 1) {
            vis[k] = 2;
            stk[top++] = k;
          }
        }
    }
    const w = x1 - x0 + 1,
      h = y1 - y0 + 1,
      big = Math.max(w, h);
    if (A < 2 || A > 900 || big > 60 || A < 0.25 * w * h) continue;
    const pad = Math.max(4, Math.floor(0.4 * big));
    let near = 0;
    for (
      let y = Math.max(0, y0 - pad);
      y < Math.min(view.height, y1 + 1 + pad);
      y++
    )
      for (let x = Math.max(0, x0 - pad); x < Math.min(W, x1 + 1 + pad); x++)
        if (vis[y * W + x]) near++;
    const yo: Loose[] = [],
      yb: Loose[] = [];
    for (let k = 0; k < top; k++) {
      const p = stk[k] * 4,
        u = p + oa;
      yo.push((f[p] + f[p + 1]) / 2 - f[p + 2]);
      yb.push((a[u] + a[u + 1]) / 2 - a[u + 2]);
    }
    out.push({
      x: sx / A,
      y: sy / A,
      A,
      yel: median(yo) - median(yb),
      iso: near - A <= 0.5 * A + 4,
    });
  }
  return out;
}

/** One grey byte per pixel. */
export const toGray = (d) => {
  const g = new Uint8Array(PICTURE_WIDTH * view.height);
  for (let i = 0, p = 0; i < g.length; i++, p += 4)
    g[i] = (d[p] + 2 * d[p + 1] + d[p + 2]) >> 2;
  return g;
};

/** Picks well-textured patches spread over the picture, for measuring camera shake against later. */
export function makeReference(d) {
  const g = toGray(d),
    P: Loose[] = [],
    R = 5,
    M = 18;
  for (let cy = 0; cy < 6; cy++)
    for (let cxx = 0; cxx < 14; cxx++) {
      let b: Loose = null;
      const x0 = (M + (cxx * (PICTURE_WIDTH - 2 * M)) / 14) | 0,
        x1 = (M + ((cxx + 1) * (PICTURE_WIDTH - 2 * M)) / 14) | 0,
        y0 = (M + (cy * (view.height - 2 * M)) / 6) | 0,
        y1 = (M + ((cy + 1) * (view.height - 2 * M)) / 6) | 0;
      for (let y = y0; y < y1; y += 4)
        for (let x = x0; x < x1; x += 4) {
          let h = 0,
            v = 0;
          for (let j = -R; j <= R; j += 2)
            for (let i = -R; i <= R; i += 2) {
              const k = (y + j) * PICTURE_WIDTH + x + i;
              h += Math.abs(g[k + 1] - g[k - 1]);
              v += Math.abs(g[k + PICTURE_WIDTH] - g[k - PICTURE_WIDTH]);
            }
          const s = Math.min(h, v);
          if (!b || s > b.s) b = { s, x, y };
        }
      if (b && b.s > 150) P.push(b);
    }
  P.sort((a, b) => b.s - a.s);
  P.length = Math.min(P.length, 40);
  return { g, P };
}

/** How far the background has slid since the reference picture. Patches vote, so moving players are outvoted. */
export function measureShift(d, from, ref0) {
  // the shift most textured patches agree on, so moving players are outvoted
  if (!ref0 || ref0.P.length < 6) return { x: 0, y: 0, ok: false };
  const g = toGray(d),
    R = 5,
    find = (c, S) => {
      const X: Loose[] = [],
        Y: Loose[] = [];
      for (const p of ref0.P) {
        let b = 1e9,
          bx = 0,
          by = 0;
        const E = new Map(),
          cost = (u, v) => {
            const k = u * 100 + v;
            if (E.has(k)) return E.get(k);
            const px = p.x + u,
              py = p.y + v;
            let s = 0;
            if (
              px < R + 1 ||
              py < R + 1 ||
              px >= PICTURE_WIDTH - R - 1 ||
              py >= view.height - R - 1
            )
              s = 1e9;
            else
              for (let j = -R; j <= R; j++) {
                const a = (p.y + j) * PICTURE_WIDTH + p.x,
                  q = (py + j) * PICTURE_WIDTH + px;
                for (let i = -R; i <= R; i++)
                  s += Math.abs(ref0.g[a + i] - g[q + i]);
              }
            E.set(k, s);
            return s;
          };
        for (let v = c.y - S; v <= c.y + S; v++)
          for (let u = c.x - S; u <= c.x + S; u++) {
            const s = cost(u, v);
            if (s < b) {
              b = s;
              bx = u;
              by = v;
            }
          }
        const sub = (a, m, z) => {
          const D = a - 2 * m + z;
          return D > 0 && D < 1e8
            ? Math.max(-0.5, Math.min(0.5, (a - z) / 2 / D))
            : 0;
        };
        X.push(bx + sub(cost(bx - 1, by), b, cost(bx + 1, by)));
        Y.push(by + sub(cost(bx, by - 1), b, cost(bx, by + 1)));
      }
      let n = 0,
        I = 0;
      X.forEach((v, i) => {
        let m = 0;
        X.forEach((w, j) => {
          if (Math.hypot(w - v, Y[j] - Y[i]) < 1.2) m++;
        });
        if (m > n) {
          n = m;
          I = i;
        }
      });
      const near = X.map((v, i) => i).filter(
        (i) => Math.hypot(X[i] - X[I], Y[i] - Y[I]) < 1.2
      );
      return {
        x: median(near.map((i) => X[i])),
        y: median(near.map((i) => Y[i])),
        n: n / X.length,
        ok: n >= 6 && n / X.length > 0.2,
      };
    };
  return find(
    { x: Math.round(from ? from.x : 0), y: Math.round(from ? from.y : 0) },
    from ? from.r || 6 : 14
  );
}

/** Follows the background from frame to frame. If the first picture is lost, it carries on from the last good one. */
export function followCamera(first) {
  let R = first,
    bx = 0,
    by = 0,
    last: Loose = null,
    prev: Loose = null;
  return (d) => {
    let q = measureShift(
        d,
        last && last.ok ? last : last ? { x: last.x, y: last.y, r: 12 } : null,
        R
      ),
      ok = q.ok;
    if (!ok && prev) {
      const N = makeReference(prev);
      if (N.P.length >= 6) {
        const z = measureShift(d, { x: 0, y: 0, r: 12 }, N);
        if (z.ok) {
          bx += last ? last.x : 0;
          by += last ? last.y : 0;
          R = N;
          q = z;
          ok = true;
        }
      }
    }
    if (!ok) q = { x: last ? last.x : 0, y: last ? last.y : 0, ok: false };
    last = q;
    prev = d;
    return { x: bx + q.x, y: by + q.y, ok };
  };
}
