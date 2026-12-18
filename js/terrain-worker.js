// Builds the mountain range off the main thread, once per page load.
//
//  1. heights      seeded ridged noise on a fine grid (3.2 m spacing on desktop)
//  2. erosion      a gully filter cuts branching runnels down every slope, at four scales;
//                  this is what makes the range read as real rock rather than smooth cones
//  3. surface map  per-texel normal, gully depth and concavity, for the shader
//  4. detail noise a small tileable texture for close-up rock and snow
//  5. trees        positions on gentle slopes below the treeline
//
// Nothing here runs per frame.

const mulberry32 = (a) => () => {
  a |= 0; a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// 2D simplex noise (Gustavson), seeded
function simplex(rand) {
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [p[i], p[j]] = [p[j], p[i]]; }
  const perm = new Uint8Array(512);
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
  const GX = [1, -1, 1, -1, 1, -1, 0, 0], GY = [1, 1, -1, -1, 0, 0, 1, -1];
  const F2 = 0.5 * (Math.sqrt(3) - 1), G2 = (3 - Math.sqrt(3)) / 6;
  return (xin, yin) => {
    const s = (xin + yin) * F2;
    const i = Math.floor(xin + s), j = Math.floor(yin + s);
    const t = (i + j) * G2;
    const x0 = xin - (i - t), y0 = yin - (j - t);
    const i1 = x0 > y0 ? 1 : 0, j1 = x0 > y0 ? 0 : 1;
    const x1 = x0 - i1 + G2, y1 = y0 - j1 + G2, x2 = x0 - 1 + 2 * G2, y2 = y0 - 1 + 2 * G2;
    const ii = i & 255, jj = j & 255;
    let n = 0, t0 = 0.5 - x0 * x0 - y0 * y0;
    if (t0 > 0) { const g = perm[ii + perm[jj]] & 7; t0 *= t0; n += t0 * t0 * (GX[g] * x0 + GY[g] * y0); }
    let t1 = 0.5 - x1 * x1 - y1 * y1;
    if (t1 > 0) { const g = perm[ii + i1 + perm[jj + j1]] & 7; t1 *= t1; n += t1 * t1 * (GX[g] * x1 + GY[g] * y1); }
    let t2 = 0.5 - x2 * x2 - y2 * y2;
    if (t2 > 0) { const g = perm[ii + 1 + perm[jj + 1]] & 7; t2 *= t2; n += t2 * t2 * (GX[g] * x2 + GY[g] * y2); }
    return 70 * n;
  };
}

const sstep = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// Gully erosion filter (after Clay John and Fewes, "terrain erosion noise"): at several
// scales, waves running down the fall line carve branching gullies and leave sharp ribs between
// them. Returns [height offset (-1..1), d/dx, d/dz] for point (x, z) in filter units, given the
// downhill-perpendicular direction (px, pz).
const TAU = Math.PI * 2;
function gully(x, z, px, pz, out) {
  const ix = Math.floor(x), iz = Math.floor(z), fx = x - ix, fz = z - iz;
  let va = 0, vb = 0, vc = 0, wt = 0;
  for (let i = -1; i <= 2; i++) for (let j = -1; j <= 2; j++) {
    let h = Math.imul(ix + i, 374761393) ^ Math.imul(iz + j, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    const qx = fx - i - ((h & 0xffff) / 0xffff - 0.5), qz = fz - j - (((h >>> 16) & 0xffff) / 0xffff - 0.5);
    const d = qx * qx + qz * qz;
    if (d >= 2.25) continue;
    let w = 1 - d / 2.25; w *= w; w *= w;            // smooth bell, ~exp(-2d) without the exp
    const m = (qx * px + qz * pz) * TAU, sm = Math.sin(m);
    va += Math.cos(m) * w; vb -= sm * px * w; vc -= sm * pz * w; wt += w;
  }
  if (wt === 0) { out[0] = out[1] = out[2] = 0; return; }
  out[0] = va / wt; out[1] = vb / wt; out[2] = vc / wt;
}

self.onmessage = (e) => {
  const { nx, nz, X0, X1, Z0, Z1, treeCount, seed } = e.data;
  const T = [performance.now()];
  const rand = mulberry32(seed);
  const N = simplex(rand);

  const fbm = (x, z, oct) => { let s = 0, a = 0.5, f = 1; for (let i = 0; i < oct; i++) { s += a * N(x * f, z * f); f *= 2.02; a *= 0.5; } return s; };
  // ridged multifractal: sharp aretes and gullies, each octave weighted by the last
  const ridged = (x, z, oct) => {
    let s = 0, a = 0.5, f = 1, w = 1;
    for (let i = 0; i < oct; i++) {
      let n = 1 - Math.abs(N(x * f, z * f)); n *= n; n *= w;
      w = Math.min(1, n * 1.9); s += n * a; f *= 2.07; a *= 0.5;
    }
    return s;
  };
  const dome = (x, z, cx, cz, R, A, pw) => { const r2 = ((x - cx) ** 2 + (z - cz) ** 2) / (R * R); return r2 >= 1 ? 0 : A * Math.pow(1 - r2, pw); };

  // broad massifs where the domes are, with aretes from low-frequency ridged noise;
  // the finer structure comes from the gully filter below, not from more noise octaves
  function base(x, z) {
    const wx = x + 110 * fbm(x * 0.0015 + 3.1, z * 0.0015, 3);
    const wz = z + 110 * fbm(x * 0.0015, z * 0.0015 - 7.3, 3);
    let env = 0;
    env += dome(wx, wz, 230, -800, 660, 1.2, 1.4);     // main peak, right of centre
    env += dome(wx, wz, -430, -950, 600, 0.92, 1.4);   // left peak
    env += dome(wx, wz, 860, -1020, 640, 0.85, 1.3);
    env += dome(wx, wz, -1150, -1150, 700, 0.78, 1.25);
    env += dome(wx, wz, 1350, -720, 640, 0.62, 1.25);
    env += 0.8 * sstep(-1050, -1450, z);               // far wall of ranges on the horizon
    env = 1 - Math.exp(-env * 1.5);
    const r = ridged(wx * 0.0012, wz * 0.0012, 4);
    const shaped = Math.pow(env, 1.3);
    let h = shaped * 610 * (0.4 + 0.65 * r) + env * 30 * fbm(wx * 0.005, wz * 0.005, 3);
    // the valley the camera stands in: slopes rise on both sides of it
    const side = sstep(160, 800, Math.abs(x + 40 * fbm(z * 0.003, 1.7, 2))) * sstep(-480, 140, z);
    h += side * (120 + 80 * ridged(wx * 0.004, wz * 0.004, 3));
    h += 8 * fbm(x * 0.006, z * 0.006, 3);
    return h;
  }

  // ---- 1. base heights on the fine grid
  const dx = (X1 - X0) / (nx - 1), dz = (Z1 - Z0) / (nz - 1);
  const B = new Float32Array(nx * nz);
  for (let j = 0; j < nz; j++) {
    const z = Z0 + j * dz;
    for (let i = 0; i < nx; i++) B[j * nx + i] = base(X0 + i * dx, z);
  }
  T.push(performance.now());

  // ---- 2. gully erosion, on a half-resolution grid (the gullies are 25 m and wider), three
  // octaves, each steered by the slope plus the gullies already cut, which makes them branch.
  // G keeps how deep in a gully each point sits (the shader fills those with snow).
  const ex = nx >> 1, ez = nz >> 1, edx = (X1 - X0) / (ex - 1), edz = (Z1 - Z0) / (ez - 1);
  const Bh = (i, j) => B[Math.min(nz - 1, j * 2) * nx + Math.min(nx - 1, i * 2)];
  const EO = new Float32Array(ex * ez), EG = new Float32Array(ex * ez);
  const L = 300, TILES = 3, SLOPE = 3, BRANCH = 2.4, STRENGTH = 26;
  const e3 = [0, 0, 0];
  for (let j = 0; j < ez; j++) for (let i = 0; i < ex; i++) {
    const k = j * ex + i, x = X0 + i * edx, z = Z0 + j * edz, b0 = Bh(i, j);
    const gx = (Bh(Math.min(ex - 1, i + 1), j) - Bh(Math.max(0, i - 1), j)) / (2 * edx);
    const gz = (Bh(i, Math.min(ez - 1, j + 1)) - Bh(i, Math.max(0, j - 1))) / (2 * edz);
    const mask = sstep(30, 220, b0) * sstep(0.12, 0.5, Math.hypot(gx, gz));
    if (mask <= 0) continue;
    const sx = gx * (L / 600) * SLOPE, sz = gz * (L / 600) * SLOPE;   // slope in filter units
    let hx = 0, hy = 0, hz = 0, a = 0.5, f = 1;
    for (let o = 0; o < 3; o++) {
      gully((x / L) * TILES * f, (z / L) * TILES * f, sz + hz * BRANCH, -sx - hy * BRANCH, e3);
      hx += e3[0] * a; hy += e3[1] * a * f; hz += e3[2] * a * f;
      a *= 0.5; f *= 2;
    }
    // gullies cut down; the ribs between them only rise a little, so summits keep their shape
    EO[k] = (hx < 0 ? hx : hx * 0.3) * STRENGTH * mask;
    EG[k] = clamp01(-hx * 1.5) * mask;
  }
  const halfAt = (A, fx, fz) => {
    fx = Math.min(ex - 1.001, fx); fz = Math.min(ez - 1.001, fz);
    const i = fx | 0, j = fz | 0, u = fx - i, v = fz - j, c = j * ex + i;
    return (A[c] * (1 - u) + A[c + 1] * u) * (1 - v) + (A[c + ex] * (1 - u) + A[c + ex + 1] * u) * v;
  };
  const H = new Float32Array(nx * nz), G = new Float32Array(nx * nz);
  let hMax = -1e9;
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i, fx = (i * (ex - 1)) / (nx - 1), fz = (j * (ez - 1)) / (nz - 1);
    H[k] = B[k] + halfAt(EO, fx, fz);
    G[k] = halfAt(EG, fx, fz);
    if (H[k] > hMax) hMax = H[k];
  }
  T.push(performance.now());

  const hAt = (x, z) => {
    let fx = (x - X0) / dx, fz = (z - Z0) / dz;
    if (fx < 0 || fz < 0 || fx > nx - 1 || fz > nz - 1) return -1e9;
    const i = Math.min(nx - 2, fx | 0), j = Math.min(nz - 2, fz | 0);
    fx -= i; fz -= j;
    const c = j * nx + i;
    return (H[c] * (1 - fx) + H[c + 1] * fx) * (1 - fz) + (H[c + nx] * (1 - fx) + H[c + nx + 1] * fx) * fz;
  };

  // ---- 3. surface map: R,G = normal x,z; B = gully depth; A = concavity (0.5 = flat; above it
  // is where scree and drifted snow collect)
  const SURF = new Uint8Array(nx * nz * 4);
  const ny = new Float32Array(nx * nz);
  const Hc = (i, j) => H[Math.min(nz - 1, Math.max(0, j)) * nx + Math.min(nx - 1, Math.max(0, i))];
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i;
    const x = -(Hc(i + 1, j) - Hc(i - 1, j)) / (2 * dx), z = -(Hc(i, j + 1) - Hc(i, j - 1)) / (2 * dz), len = Math.hypot(x, 1, z);
    ny[k] = 1 / len;
    const lap = (Hc(i + 3, j) + Hc(i - 3, j) + Hc(i, j + 3) + Hc(i, j - 3) - 4 * H[k]) / (9 * dx * dx);
    SURF[k * 4] = Math.round((x / len) * 127.5 + 127.5);
    SURF[k * 4 + 1] = Math.round((z / len) * 127.5 + 127.5);
    SURF[k * 4 + 2] = Math.round(G[k] * 255);
    SURF[k * 4 + 3] = Math.round(clamp01(0.5 + lap * 6) * 255);
  }
  T.push(performance.now());

  // ---- 5. tileable detail noise: R value, G/B gradient (for bump), A second octave set (mist)
  const S = 256, TEX = new Uint8Array(S * S * 4);
  const periodic = (P, r) => { const g = new Float32Array(P * P); for (let i = 0; i < g.length; i++) g[i] = r(); return g; };
  const q = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const sampleP = (g, P, u, v) => {
    const x = u * P, y = v * P, i = Math.floor(x), j = Math.floor(y), fx = q(x - i), fy = q(y - j);
    const at = (a, b) => g[((b % P + P) % P) * P + ((a % P + P) % P)];
    return (at(i, j) * (1 - fx) + at(i + 1, j) * fx) * (1 - fy) + (at(i, j + 1) * (1 - fx) + at(i + 1, j + 1) * fx) * fy;
  };
  const octs = [8, 16, 32, 64, 128].map((P) => ({ P, g: periodic(P, rand) }));
  const octs2 = [4, 8, 16, 32].map((P) => ({ P, g: periodic(P, rand) }));
  const V = new Float32Array(S * S), W2 = new Float32Array(S * S);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    let s = 0, a = 0.5, s2 = 0, a2 = 0.5;
    for (const o of octs) { s += a * sampleP(o.g, o.P, x / S, y / S); a *= 0.5; }
    for (const o of octs2) { s2 += a2 * sampleP(o.g, o.P, x / S, y / S); a2 *= 0.5; }
    V[y * S + x] = s; W2[y * S + x] = s2;
  }
  const norm = (arr) => { let lo = 1e9, hi = -1e9; for (const v of arr) { lo = Math.min(lo, v); hi = Math.max(hi, v); } for (let i = 0; i < arr.length; i++) arr[i] = (arr[i] - lo) / (hi - lo); };
  norm(V); norm(W2);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const k = y * S + x;
    const gx = V[y * S + ((x + 1) % S)] - V[y * S + ((x + S - 1) % S)];
    const gy = V[((y + 1) % S) * S + x] - V[((y + S - 1) % S) * S + x];
    TEX[k * 4] = V[k] * 255;
    TEX[k * 4 + 1] = Math.max(0, Math.min(255, 128 + gx * 900));
    TEX[k * 4 + 2] = Math.max(0, Math.min(255, 128 + gy * 900));
    TEX[k * 4 + 3] = W2[k] * 255;
  }

  // ---- 6. conifers: gentle slopes below a ragged treeline, in stands with clearings between
  const TREES = new Float32Array(treeCount * 5);
  let placed = 0;
  for (let tries = 0; tries < treeCount * 40 && placed < treeCount; tries++) {
    const x = -1150 + rand() * 2300, z = -560 + rand() * 840;
    const h = hAt(x, z); if (h === -1e9) continue;
    const i = Math.round((x - X0) / dx), j = Math.round((z - Z0) / dz);
    if (ny[j * nx + i] < 0.78) continue;
    if (h > 160 + 45 * N(x * 0.01, z * 0.01)) continue;
    const stand = fbm(x * 0.005 + 11, z * 0.005, 3) + 0.2 * N(x * 0.04, z * 0.04);
    if (stand < -0.08) continue;
    if (stand < 0.05 && rand() < 0.7) continue;                  // thinning at the edge of a stand
    if (Math.abs(x) < 130 && z > 40) continue;                    // keep the view down the valley open
    if (Math.hypot(x, z - 260) < 100) continue;
    const k = placed * 5;
    TREES[k] = x; TREES[k + 1] = h; TREES[k + 2] = z;
    TREES[k + 3] = 15 + rand() * rand() * 22;                     // height in metres, mostly young trees
    TREES[k + 4] = rand();                                        // variant + mirroring seed
    placed++;
  }
  T.push(performance.now());

  const times = T.slice(1).map((t, i) => Math.round(t - T[i]));
  self.postMessage({ H, SURF, TEX, TREES: TREES.subarray(0, placed * 5).slice(), hMax, times },
    [H.buffer, SURF.buffer, TEX.buffer]);
};
