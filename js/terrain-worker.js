// Builds the mountain range off the main thread, once per page load:
// heights, normals, baked lighting (ambient occlusion + soft sun shadows for two sun
// positions), a tileable detail-noise texture and tree positions.
// Nothing here runs per frame, so the per-frame cost on the GPU stays small.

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

self.onmessage = (e) => {
  const { nx, nz, X0, X1, Z0, Z1, sunA, sunB, treeCount, seed } = e.data;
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

  function height(x, z) {
    const wx = x + 110 * fbm(x * 0.0015 + 3.1, z * 0.0015, 3);
    const wz = z + 110 * fbm(x * 0.0015, z * 0.0015 - 7.3, 3);
    let env = 0;
    env += dome(wx, wz, 230, -800, 640, 1.2, 1.5);     // main peak, right of centre
    env += dome(wx, wz, -430, -950, 580, 0.92, 1.5);   // left peak
    env += dome(wx, wz, 860, -1020, 620, 0.85, 1.4);
    env += dome(wx, wz, -1150, -1150, 680, 0.78, 1.3);
    env += dome(wx, wz, 1350, -720, 620, 0.62, 1.3);
    env += 0.8 * sstep(-1050, -1450, z);               // far wall of ranges on the horizon
    env = 1 - Math.exp(-env * 1.5);
    const r = ridged(wx * 0.0013, wz * 0.0013, 7);
    const shaped = Math.pow(env, 1.35);                 // broad massifs, a few dominant summits
    let h = shaped * 600 * (0.42 + 0.62 * r) + env * 40 * fbm(wx * 0.006, wz * 0.006, 3);
    // the valley the camera stands in: slopes rise on both sides of it
    const side = sstep(160, 800, Math.abs(x + 40 * fbm(z * 0.003, 1.7, 2))) * sstep(-480, 140, z);
    h += side * (120 + 80 * ridged(wx * 0.004, wz * 0.004, 4));
    h += 14 * fbm(x * 0.006, z * 0.006, 4);
    return h;
  }

  const dx = (X1 - X0) / (nx - 1), dz = (Z1 - Z0) / (nz - 1);
  const H = new Float32Array(nx * nz);
  let hMax = -1e9;
  for (let j = 0; j < nz; j++) {
    const z = Z0 + j * dz;
    for (let i = 0; i < nx; i++) {
      const v = height(X0 + i * dx, z);
      H[j * nx + i] = v; if (v > hMax) hMax = v;
    }
  }
  const hAt = (x, z) => {
    let fx = (x - X0) / dx, fz = (z - Z0) / dz;
    if (fx < 0 || fz < 0 || fx > nx - 1 || fz > nz - 1) return -1e9;
    const i = Math.min(nx - 2, Math.floor(fx)), j = Math.min(nz - 2, Math.floor(fz));
    fx -= i; fz -= j;
    const a = H[j * nx + i], b = H[j * nx + i + 1], c = H[(j + 1) * nx + i], d = H[(j + 1) * nx + i + 1];
    return (a * (1 - fx) + b * fx) * (1 - fz) + (c * (1 - fx) + d * fx) * fz;
  };

  // normals
  const NRM = new Float32Array(nx * nz * 3);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const l = H[j * nx + Math.max(0, i - 1)], r = H[j * nx + Math.min(nx - 1, i + 1)];
    const u = H[Math.max(0, j - 1) * nx + i], d = H[Math.min(nz - 1, j + 1) * nx + i];
    let x = -(r - l) / (2 * dx), y = 1, z = -(d - u) / (2 * dz);
    const len = Math.hypot(x, y, z); const k = (j * nx + i) * 3;
    NRM[k] = x / len; NRM[k + 1] = y / len; NRM[k + 2] = z / len;
  }

  // baked light: R = ambient occlusion, G = soft shadow (sun A), B = soft shadow (sun B)
  const BAKE = new Uint8Array(nx * nz * 4);
  const shadow = (x, y, z, s) => {
    let res = 1, t = dx * 0.8;
    for (let k = 0; k < 44; k++) {
      const px = x + s[0] * t, py = y + s[1] * t, pz = z + s[2] * t;
      if (py > hMax) break;
      const th = hAt(px, pz);
      if (th === -1e9) break;
      res = Math.min(res, (9 * (py - th)) / t);
      if (res <= 0) return 0;
      t = t * 1.13 + dx * 0.5;
    }
    return Math.max(0, Math.min(1, res));
  };
  const AO_D = [1.5, 4, 10, 24].map((m) => m * dx);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const x = X0 + i * dx, z = Z0 + j * dz, h = H[j * nx + i];
    let occ = 0;
    for (let a = 0; a < 8; a++) {
      const ang = (a / 8) * Math.PI * 2 + 0.3, cx = Math.cos(ang), cz = Math.sin(ang);
      let m = 0;
      for (const d of AO_D) { const th = hAt(x + cx * d, z + cz * d); if (th !== -1e9) m = Math.max(m, (th - h) / d); }
      occ += Math.atan(m) / (Math.PI / 2);
    }
    const ao = Math.max(0, Math.min(1, 1 - (occ / 8) * 1.35));
    const k = (j * nx + i) * 4;
    BAKE[k] = ao * 255;
    BAKE[k + 1] = shadow(x, h + 1, z, sunA) * 255;
    BAKE[k + 2] = shadow(x, h + 1, z, sunB) * 255;
    BAKE[k + 3] = 255;
  }

  // tileable detail noise: R value, G/B gradient (for bump), A second octave set (mist)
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
  const V = new Float32Array(S * S), W = new Float32Array(S * S);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    let s = 0, a = 0.5, s2 = 0, a2 = 0.5;
    for (const o of octs) { s += a * sampleP(o.g, o.P, x / S, y / S); a *= 0.5; }
    for (const o of octs2) { s2 += a2 * sampleP(o.g, o.P, x / S, y / S); a2 *= 0.5; }
    V[y * S + x] = s; W[y * S + x] = s2;
  }
  const norm = (arr) => { let lo = 1e9, hi = -1e9; for (const v of arr) { lo = Math.min(lo, v); hi = Math.max(hi, v); } for (let i = 0; i < arr.length; i++) arr[i] = (arr[i] - lo) / (hi - lo); };
  norm(V); norm(W);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const k = y * S + x;
    const gx = V[y * S + ((x + 1) % S)] - V[y * S + ((x + S - 1) % S)];
    const gy = V[((y + 1) % S) * S + x] - V[((y + S - 1) % S) * S + x];
    TEX[k * 4] = V[k] * 255;
    TEX[k * 4 + 1] = Math.max(0, Math.min(255, 128 + gx * 900));
    TEX[k * 4 + 2] = Math.max(0, Math.min(255, 128 + gy * 900));
    TEX[k * 4 + 3] = W[k] * 255;
  }

  // pines: gentle slopes below the treeline, in patches, never right in front of the camera
  const TREES = new Float32Array(treeCount * 6);
  let placed = 0;
  for (let tries = 0; tries < treeCount * 40 && placed < treeCount; tries++) {
    const x = -1000 + rand() * 2000, z = -480 + rand() * 760;
    const h = hAt(x, z); if (h === -1e9) continue;
    const i = Math.round((x - X0) / dx), j = Math.round((z - Z0) / dz);
    const ny = NRM[(j * nx + i) * 3 + 1];
    if (ny < 0.8) continue;
    if (h > 150 + 40 * N(x * 0.01, z * 0.01)) continue;
    if (fbm(x * 0.006 + 11, z * 0.006, 3) < -0.05) continue;     // forest patches, clearings between
    if (Math.abs(x) < 140 && z > 60) continue;                    // keep the view down the valley open
    if (Math.hypot(x, z - 260) < 90) continue;
    const k = placed * 6;
    TREES[k] = x; TREES[k + 1] = h - 1; TREES[k + 2] = z;
    TREES[k + 3] = 0.7 + rand() * 0.6;                          // scale
    TREES[k + 4] = rand() * Math.PI * 2;                         // rotation
    TREES[k + 5] = rand();                                       // seed
    placed++;
  }

  self.postMessage({ H, NRM, BAKE, TEX, TREES: TREES.subarray(0, placed * 6).slice(), hMax },
    [H.buffer, NRM.buffer, BAKE.buffer, TEX.buffer]);
};
