// Snow that settles along the bottom of the window.
// Flakes land and build a drift; the drift slumps when it gets steeper than snow can
// hold (angle of repose), so it forms soft mounds. Click or drag on it to scoop it
// away with a puff of powder; it fills back in slowly.
// Cost: one small 2D canvas, a per-column height array, and a lit strip a few dozen
// pixels tall, shaded at half resolution.
(() => {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const canvas = document.getElementById("drift");
  if (reduce || !canvas || /[?&]nodrift/.test(location.search)) { canvas?.remove(); return; }
  const ctx = canvas.getContext("2d");
  const shared = (window.__snow = window.__snow || { wind: 0.6, flake: [0.85, 0.88, 0.95], sun: [1, 0.8, 0.7] });

  const SCALE = 2;          // shading runs at half resolution
  const HEAD = 170;         // room above the drift for falling flakes and powder
  let Wc = 0, Hc = 0, cols = 0, maxH = 60, H = new Float32Array(0);
  let strip, sctx, img;

  function size() {
    const w = innerWidth;
    maxH = Math.round(Math.min(64, Math.max(36, innerHeight * 0.075)));
    const old = H, oldCols = cols;
    Wc = w; Hc = maxH + HEAD; cols = Math.ceil(w / SCALE) + 2;
    canvas.width = Wc; canvas.height = Hc;
    canvas.style.height = Hc + "px";
    H = new Float32Array(cols);
    for (let i = 0; i < cols; i++) H[i] = oldCols ? old[Math.min(oldCols - 1, Math.floor((i * oldCols) / cols))] : 5 + 3 * Math.sin(i * 0.05) * Math.sin(i * 0.017 + 1);
    strip = document.createElement("canvas");
    strip.width = cols; strip.height = Math.ceil(maxH / SCALE) + 2;
    sctx = strip.getContext("2d");
    img = sctx.createImageData(strip.width, strip.height);
  }
  size();
  addEventListener("resize", size);

  // ---- falling flakes in front of the drift, which land and add to it ----
  const flakes = [];
  const spawn = (y = Math.random() * HEAD * 0.6) => flakes.push({
    x: Math.random() * Wc, y, vy: 26 + Math.random() * 34, r: 0.7 + Math.random() * 1.4,
    ph: Math.random() * 6.28, a: 0,
  });
  for (let i = 0; i < 12; i++) spawn();

  // ---- powder kicked up by a scoop ----
  const powder = [];
  const puffs = [];

  const heightAt = (x) => { const f = x / SCALE, i = Math.max(0, Math.min(cols - 2, Math.floor(f))), t = f - i; return H[i] * (1 - t) + H[i + 1] * t; };
  const add = (x, amount, radius) => {
    const c = x / SCALE, r = radius / SCALE;
    for (let i = Math.max(0, Math.floor(c - r * 2)); i <= Math.min(cols - 1, Math.ceil(c + r * 2)); i++) {
      const d = (i - c) / r;
      H[i] = Math.max(0, Math.min(maxH, H[i] + amount * Math.exp(-d * d)));
    }
  };

  function relax() {
    const lim = 0.62 * SCALE; // steepest slope snow holds, in px per column
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < cols - 1; i++) {
        const d = H[i] - H[i + 1];
        if (d > lim) { const m = (d - lim) * 0.3; H[i] -= m; H[i + 1] += m; }
        else if (d < -lim) { const m = (-d - lim) * 0.3; H[i] += m; H[i + 1] -= m; }
      }
    }
  }

  // ---- scoop: click or drag on the snow ----
  let down = false, lastX = 0, lastY = 0;
  const onSnow = (x, y) => y > innerHeight - heightAt(x) - 14 && heightAt(x) > 3;
  function scoop(x, y, strength = 1) {
    const r = 26;
    const before = heightAt(x);
    if (before < 2) return;
    const take = Math.min(before, 20) * strength;
    add(x, -take, r);
    const n = Math.min(70, Math.round(take * 3));
    for (let i = 0; i < n; i++) {
      const ang = -Math.PI / 2 + (Math.random() - 0.5) * 1.9;
      const sp = 120 + Math.random() * 260;
      powder.push({
        x: x + (Math.random() - 0.5) * r * 1.6, y: Hc - before + Math.random() * 6,
        vx: Math.cos(ang) * sp + (Math.random() - 0.5) * 40, vy: Math.sin(ang) * sp,
        r: 0.7 + Math.random() * 2.2, life: 1, keep: Math.random() < 0.45,
      });
    }
    puffs.push({ x, y: Hc - before * 0.6, r: 10, life: 1 });
    if (puffs.length > 8) puffs.shift();
  }
  addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !onSnow(e.clientX, e.clientY)) return;
    down = true; lastX = e.clientX; lastY = e.clientY;
    scoop(e.clientX, e.clientY);
  }, { passive: true });
  addEventListener("pointermove", (e) => {
    const over = onSnow(e.clientX, e.clientY);
    document.documentElement.classList.toggle("over-snow", over);
    if (!down) return;
    const dist = Math.hypot(e.clientX - lastX, e.clientY - lastY);
    if (dist > 10) { scoop(e.clientX, e.clientY, 0.55); lastX = e.clientX; lastY = e.clientY; }
  }, { passive: true });
  addEventListener("pointerup", () => { down = false; });
  addEventListener("pointercancel", () => { down = false; });

  // ---- shading: per-pixel light on the drift surface, half resolution ----
  function shade(t) {
    const w = strip.width, h = strip.height, data = img.data;
    const [fr, fg, fb] = shared.flake, [sr, sg, sb] = shared.sun;
    const L = [-0.55, 0.72, 0.42];
    for (let x = 0; x < w; x++) {
      const hh = H[x] / SCALE;
      const s = (H[Math.min(cols - 1, x + 1)] - H[Math.max(0, x - 1)]) / (2 * SCALE);
      const nl = 1 / Math.hypot(s, 1, 0.55);
      const nx = -s * nl, ny = nl, nz = 0.55 * nl;
      const lit = Math.max(0, nx * L[0] + ny * L[1] + nz * L[2]);
      for (let y = 0; y < h; y++) {
        const k = ((h - 1 - y) * w + x) * 4;
        const depth = hh - y;                      // half-px below the surface
        if (depth <= -1) { data[k + 3] = 0; continue; }
        const a = Math.min(1, depth + 1);
        const rim = Math.exp(-Math.max(0, depth) / 1.6);       // lit skin of the surface
        const deep = 1 - Math.exp(-Math.max(0, depth) / 9);    // light scatters, goes blue inside
        const base = 0.80 + 0.18 * lit;
        let r = fr * base * (1 - deep * 0.22) + sr * rim * lit * 0.22;
        let g = fg * base * (1 - deep * 0.17) + sg * rim * lit * 0.2;
        let b = fb * base * (1 - deep * 0.06) + sb * rim * lit * 0.16;
        const floor = y < 2 ? 0.9 : 1;
        data[k] = Math.min(255, r * 255 * floor);
        data[k + 1] = Math.min(255, g * 255 * floor);
        data[k + 2] = Math.min(255, b * 255 * floor);
        data[k + 3] = a * 255;
      }
    }
    sctx.putImageData(img, 0, 0);
  }

  // glints that sit in the snow surface
  const glints = Array.from({ length: 70 }, () => ({ u: Math.random(), d: Math.random() * 7, ph: Math.random() * 6.28, sp: 0.6 + Math.random() * 1.6 }));

  let last = performance.now(), t = 0, running = true;
  function tick(now) {
    if (!running) return;
    requestAnimationFrame(tick);
    const dt = Math.min(0.05, (now - last) / 1000); last = now; t += dt;
    const wind = shared.wind ?? 0.6;

    // weather: flakes land; a little settles everywhere; ripples drift with the wind
    if (flakes.length < 22 && Math.random() < dt * 10) spawn(0);
    for (let i = flakes.length - 1; i >= 0; i--) {
      const f = flakes[i];
      f.a = Math.min(1, f.a + dt * 2);
      f.y += f.vy * dt;
      f.x += (wind * 26 + Math.sin(t * 1.3 + f.ph) * 14) * dt;
      if (f.x > Wc + 4) f.x -= Wc + 8;
      if (f.y >= Hc - heightAt(f.x)) { add(f.x, 0.55 * f.r, 5 + f.r * 2); flakes.splice(i, 1); }
    }
    for (let i = 0; i < cols; i++) {
      const fill = 1 - H[i] / maxH;
      const ripple = 0.6 + 0.4 * Math.sin(i * 0.045 + t * 0.05 * wind) * Math.sin(i * 0.013 - 0.7);
      H[i] = Math.min(maxH, H[i] + 0.55 * dt * ripple * fill * fill);
    }
    relax();

    // powder
    for (let i = powder.length - 1; i >= 0; i--) {
      const p = powder[i];
      p.vy += 520 * dt; p.vx += (wind * 40 - p.vx) * dt * 1.6; p.vy *= 1 - dt * 0.9;
      p.x += p.vx * dt; p.y += p.vy * dt; p.life -= dt * 0.55;
      if (p.y >= Hc - heightAt(p.x) && p.vy > 0) { if (p.keep) add(p.x, 0.8 * p.r, 6); powder.splice(i, 1); continue; }
      if (p.life <= 0 || p.x < -10 || p.x > Wc + 10) powder.splice(i, 1);
    }
    for (let i = puffs.length - 1; i >= 0; i--) { const q = puffs[i]; q.r += 70 * dt; q.y -= 14 * dt; q.life -= dt * 1.3; if (q.life <= 0) puffs.splice(i, 1); }

    // draw
    ctx.clearRect(0, 0, Wc, Hc);
    shade(t);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(strip, 0, 0, strip.width, strip.height, 0, Hc - strip.height * SCALE, strip.width * SCALE, strip.height * SCALE);

    const [fr, fg, fb] = shared.flake.map((v) => Math.round(Math.min(1, v * 1.05) * 255));
    ctx.fillStyle = `rgb(${fr},${fg},${fb})`;
    for (const f of flakes) { ctx.globalAlpha = f.a * 0.6; ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, 6.283); ctx.fill(); }
    for (const p of powder) { ctx.globalAlpha = Math.max(0, p.life) * 0.95; ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 6.283); ctx.fill(); }
    for (const q of puffs) {
      const g = ctx.createRadialGradient(q.x, q.y, 0, q.x, q.y, q.r);
      g.addColorStop(0, `rgba(${fr},${fg},${fb},${0.35 * q.life})`); g.addColorStop(1, `rgba(${fr},${fg},${fb},0)`);
      ctx.globalAlpha = 1; ctx.fillStyle = g; ctx.beginPath(); ctx.arc(q.x, q.y, q.r, 0, 6.283); ctx.fill();
    }
    ctx.fillStyle = "#fff";
    for (const g of glints) {
      const x = g.u * Wc, h = heightAt(x);
      if (h < g.d + 3) continue;
      const tw = Math.pow(Math.max(0, Math.sin(t * g.sp + g.ph)), 18);
      if (tw < 0.05) continue;
      const y = Hc - h + g.d;
      ctx.globalAlpha = tw;
      ctx.fillRect(x - 0.5, y - 2, 1, 4); ctx.fillRect(x - 2, y - 0.5, 4, 1);
    }
    ctx.globalAlpha = 1;
  }
  addEventListener("snow-motion", () => {
    const want = !shared.paused && !document.hidden;
    if (want && !running) { running = true; last = performance.now(); requestAnimationFrame(tick); }
    else if (!want) running = false;
  });
  document.addEventListener("visibilitychange", () => {
    running = !document.hidden && !shared.paused;
    if (running) { last = performance.now(); requestAnimationFrame(tick); }
  });
  if (shared.paused) running = false; else requestAnimationFrame(tick);
})();
