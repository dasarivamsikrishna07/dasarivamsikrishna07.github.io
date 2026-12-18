// Background scene: a snowy mountain valley at first light, rendered with Three.js.
// The range is generated and eroded once, in a worker; per frame the GPU shades it from
// a few texture lookups, draws the forest as painted cards and moves the snowflakes in
// the vertex shader.
import * as THREE from "three";

const canvas = document.getElementById("scene");
const root = document.documentElement;
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const coarse = matchMedia("(pointer: coarse)").matches;
const small = innerWidth < 760 || coarse;

// test switches (?off=terrain,trees,snow,sky,aa,hidpi), used only for measuring
const OFF = (new URLSearchParams(location.search).get("off") || "").split(",");
const shared = (window.__snow = window.__snow || { wind: 0.6, flake: [0.85, 0.88, 0.95], sun: [1, 0.8, 0.7] });

let renderer;
try {
  if (/[?&]noscene/.test(location.search)) throw new Error("scene off (test switch)");
  renderer = new THREE.WebGLRenderer({ canvas, antialias: !OFF.includes("aa"), powerPreference: "high-performance", alpha: false, stencil: false });
} catch {
  root.classList.add("no-webgl");
  throw new Error("WebGL unavailable; static background shown");
}
// Full quality: native resolution up to 2x, 4x MSAA on the landscape.
// Emergency only: if a device cannot hold even 30 fps (old phones), it steps down.
const QUALITY = [1, 0.8, 0.65];
let qLevel = 0;
const pixelRatio = () => (OFF.includes("hidpi") ? 1 : Math.min(devicePixelRatio, 2)) * QUALITY[qLevel];
renderer.setPixelRatio(pixelRatio());
renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // shaders tone-map and gamma-encode themselves

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, 1, 0.3, 7000);

// ---------- world extents ----------
const W = { X0: -1650, X1: 1650, Z0: -1500, Z1: 420, nx: small ? 512 : 1024, nz: small ? 300 : 600 };
const sunDirAt = (elDeg) => {
  const el = (elDeg * Math.PI) / 180, az = Math.atan2(0.55, -1); // from behind the viewer's left shoulder
  return new THREE.Vector3(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el)).normalize();
};
const EL_A = 1.6, EL_B = 13;
const sunA = sunDirAt(EL_A), sunB = sunDirAt(EL_B);

// ---------- light schedule over the page: blue hour -> sunrise ----------
const C = (r, g, b) => new THREE.Vector3(r, g, b);
const KEYS = [
  { sun: C(1.0, 0.38, 0.33).multiplyScalar(1.5), sky: C(0.12, 0.18, 0.36), zen: C(0.018, 0.045, 0.14), hor: C(0.30, 0.34, 0.50), fog: C(0.20, 0.26, 0.42), belt: C(0.24, 0.11, 0.15) },
  { sun: C(1.0, 0.60, 0.42).multiplyScalar(2.2), sky: C(0.20, 0.29, 0.50), zen: C(0.05, 0.12, 0.32), hor: C(0.62, 0.54, 0.56), fog: C(0.36, 0.43, 0.60), belt: C(0.22, 0.10, 0.12) },
  { sun: C(1.0, 0.80, 0.62).multiplyScalar(2.9), sky: C(0.27, 0.39, 0.62), zen: C(0.08, 0.21, 0.47), hor: C(0.80, 0.72, 0.64), fog: C(0.50, 0.58, 0.74), belt: C(0.10, 0.05, 0.06) },
];

const U = {
  uTime: { value: 0 }, uMix: { value: 0 },
  uSunDir: { value: sunA.clone() }, uSunCol: { value: new THREE.Vector3() }, uSkyCol: { value: new THREE.Vector3() },
  uZenith: { value: new THREE.Vector3() }, uHorizon: { value: new THREE.Vector3() }, uFogCol: { value: new THREE.Vector3() },
  uBelt: { value: new THREE.Vector3() }, uFogDen: { value: 0.00024 }, uExposure: { value: 1.0 }, uDim: { value: 0 },
  uRes: { value: new THREE.Vector2(1, 1) }, uPool: { value: 0 }, uHero: { value: 1 }, uPortrait: { value: 0 },
  uNoise: { value: null }, uBake: { value: null }, uSurf: { value: null },
  uMat: { value: null }, uGridM: { value: new THREE.Vector4() }, uGridB: { value: new THREE.Vector4() },
};
function setLight(p) {
  const seg = p < 0.5 ? 0 : 1, t = THREE.MathUtils.smoothstep(p < 0.5 ? p * 2 : (p - 0.5) * 2, 0, 1);
  const a = KEYS[seg], b = KEYS[seg + 1];
  U.uSunCol.value.lerpVectors(a.sun, b.sun, t);
  U.uSkyCol.value.lerpVectors(a.sky, b.sky, t);
  U.uZenith.value.lerpVectors(a.zen, b.zen, t);
  U.uHorizon.value.lerpVectors(a.hor, b.hor, t);
  U.uFogCol.value.lerpVectors(a.fog, b.fog, t);
  U.uBelt.value.lerpVectors(a.belt, b.belt, t);
  U.uMix.value = p;
  U.uSunDir.value.copy(sunDirAt(THREE.MathUtils.lerp(EL_A, EL_B, p)));
  U.uExposure.value = THREE.MathUtils.lerp(1.15, 0.95, p) * (1 - (0.6 + 0.14 * p) * dimNow);   // brighter sunrise needs a little more dimming
  // flake colour for the drift overlay and the particles (display space)
  const s = U.uSkyCol.value, sc = U.uSunCol.value;
  const lin = [s.x * 2.3 + sc.x * 0.12, s.y * 2.3 + sc.y * 0.12, s.z * 2.1 + sc.z * 0.12];
  shared.flake = lin.map((v, i) => Math.min(1, 0.45 * Math.pow(Math.min(1, v), 1 / 2.2) + 0.55 * [0.9, 0.93, 0.98][i]));
  shared.sun = [sc.x / 3, sc.y / 3, sc.z / 3].map((v) => Math.min(1, Math.pow(v, 1 / 2.2)));
}

const COMMON = /* glsl */`
  uniform vec3 uSunDir, uSunCol, uSkyCol, uFogCol, uHorizon;
  uniform float uFogDen, uTime, uExposure;
  uniform sampler2D uNoise;
  vec3 aces(vec3 x){ return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14), 0.0, 1.0); }

  float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
  // aerial perspective + drifting valley mist; evaluated per vertex (rgb = fog colour, a = amount)
  vec4 fogAt(vec3 wp){
    vec3 v = wp - cameraPosition; float dist = length(v); vec3 vd = v / dist;
    float mist = texture2D(uNoise, wp.xz * 0.0009 + vec2(uTime * 0.0035, uTime * 0.0013)).a;
    float valley = exp(-max(wp.y - 5.0, 0.0) * 0.018) * (0.2 + 1.1 * mist);
    float fog = 1.0 - exp(-dist * uFogDen * (1.0 + 1.8 * valley));
    float toSun = pow(max(dot(vd, uSunDir), 0.0), 5.0);
    return vec4(mix(uFogCol, uHorizon, 0.3) + uSunCol * toSun * 0.22, clamp(fog, 0.0, 1.0));
  }`;

// fragment-only: final tone map and the readability shading
const GRADE = /* glsl */`
  // Readability shading, drawn by the scene itself instead of CSS overlays on top of it
  // (measured: the overlays cost the browser more than the whole 3D scene).
  uniform vec2 uRes; uniform float uPool, uHero, uPortrait;
  vec3 grade(vec3 c){
    vec2 uv = gl_FragCoord.xy / uRes; uv.y = 1.0 - uv.y;
    const vec3 night = vec3(0.024, 0.039, 0.078);
    float v = length((uv - vec2(0.6, 0.4)) / vec2(1.3, 1.0));                       // soft frame
    c = mix(c, night, 0.55 * clamp((v - 0.55) / 0.45, 0.0, 1.0));
    float side = uPortrait > 0.5                                                      // intro: shade behind the text
      ? mix(0.25, 0.6, clamp(uv.y / 0.7, 0.0, 1.0))
      : (uv.x < 0.42 ? mix(0.62, 0.25, uv.x / 0.42) : mix(0.25, 0.0, clamp((uv.x - 0.42) / 0.24, 0.0, 1.0)));
    c = mix(c, night, side * uHero);
    float p = length((uv - 0.5) / vec2(0.62, 0.58));                                  // broad pool of shade behind a section
    c = mix(c, night, uPool * (1.0 - smoothstep(0.5, 1.2, p)));
    return c;
  }
  vec3 finish(vec3 c){ return grade(pow(aces(c*uExposure), vec3(1.0/2.2))); }`;

// ---------- sky ----------
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(6000, 40, 20),
  new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, uniforms: U, // drawn after the terrain: hidden sky pixels are skipped
    vertexShader: /* glsl */`varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: COMMON + GRADE + /* glsl */`
      uniform vec3 uZenith, uBelt; varying vec3 vDir;
      void main(){
        vec3 d = normalize(vDir); float h = d.y, hh = max(h, 0.0);
        vec3 col = mix(uHorizon, uZenith, pow(hh, 0.42));
        float opp = 0.5 - 0.5 * dot(normalize(d.xz + 1e-5), normalize(uSunDir.xz));
        col += uBelt * exp(-pow((h - 0.05) / 0.07, 2.0)) * (0.3 + opp);          // belt of Venus
        float s = max(dot(d, uSunDir), 0.0);
        col += uSunCol * (pow(s, 5.0) * 0.16 + pow(s, 60.0) * 0.35);
        vec2 cuv = d.xz / (h + 0.14) * 0.22 + vec2(uTime * 0.0016, uTime * 0.0004);
        float c = texture2D(uNoise, cuv).r * 0.65 + texture2D(uNoise, cuv * 2.7 + 0.37).r * 0.45;
        float cl = smoothstep(0.52, 0.95, c) * smoothstep(0.02, 0.3, h);
        vec3 cloudCol = uSkyCol * 1.25 + uSunCol * (0.08 + 0.3 * pow(s, 3.0));
        col = mix(col, cloudCol, cl * 0.6);
        col = mix(col, uFogCol, smoothstep(0.02, -0.08, h));
        col += (hash(gl_FragCoord.xy) - 0.5) / 255.0;
        gl_FragColor = vec4(finish(col), 1.0);
      }`,
  })
);
sky.renderOrder = 5;
if (!OFF.includes("sky")) scene.add(sky);

// ---------- terrain + trees (built when the worker answers) ----------
// The worker hands over a fine height grid, a surface map (normal, gully depth, concavity) and
// baked light. Everything about the rock and snow that does not depend on the camera or the sun
// (where snow holds, rock colour, surface relief) is then worked out once, on the GPU, into a
// 1.6 m material map. Per frame each terrain pixel only reads that map and the baked light,
// then lights and fogs it.
const MAT = { w: small ? 1024 : 2048, h: small ? 600 : 1200 };
const matBakeMat = new THREE.ShaderMaterial({
  uniforms: { uNoise: U.uNoise, uSurf: U.uSurf, uHeight: { value: null }, uWorld: { value: new THREE.Vector4() }, uHN: { value: new THREE.Vector2() }, uMatN: { value: new THREE.Vector2(MAT.w, MAT.h) } },
  depthTest: false, depthWrite: false,
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: /* glsl */`
    uniform sampler2D uNoise, uSurf, uHeight; uniform vec4 uWorld; uniform vec2 uHN, uMatN;
    varying vec2 vUv;
    float hAt(vec2 xz){
      vec2 f = (xz - uWorld.xy) / uWorld.zw * (uHN - 1.0), i = floor(f), t = f - i, px = 1.0 / uHN, c = (i + 0.5) * px;
      return mix(mix(texture2D(uHeight, c).r, texture2D(uHeight, c + vec2(px.x, 0.0)).r, t.x),
                 mix(texture2D(uHeight, c + vec2(0.0, px.y)).r, texture2D(uHeight, c + px).r, t.x), t.y);
    }
    void main(){
      vec2 q = uWorld.xy + (vUv * uMatN - 0.5) / (uMatN - 1.0) * uWorld.zw;
      vec3 vPos = vec3(q.x, hAt(q), q.y);
      vec4 sf = texture2D(uSurf, (q - uWorld.xy) / uWorld.zw * (uHN - 1.0) / uHN + 0.5 / uHN);
      vec2 nxz = sf.rg * 2.0 - 1.0;
      vec3 n = normalize(vec3(nxz.x, sqrt(max(1.0 - dot(nxz, nxz), 0.0)), nxz.y));
      float flow = sf.b, dep = sf.a * 2.0 - 1.0;

      // detail; steep faces sample it from the side so rock never smears
      float steep = 1.0 - smoothstep(0.5, 0.85, n.y);
      vec2 qs = vec2(vPos.x * 0.71 + vPos.z * 0.71, vPos.y * 1.3);
      vec4 t1 = mix(texture2D(uNoise, q * 0.011), texture2D(uNoise, qs * 0.011), steep);
      vec4 t2 = mix(texture2D(uNoise, q * 0.047), texture2D(uNoise, qs * 0.047), steep);
      vec4 t3 = texture2D(uNoise, q * 0.0021);
      float slopeW = smoothstep(0.97, 0.62, n.y);
      vec3 bump = vec3(t1.g - 0.5, 0.0, t1.b - 0.5) * 1.1 + vec3(t2.g - 0.5, 0.0, t2.b - 0.5) * 0.7;
      vec4 t4 = texture2D(uNoise, vec2(q.x * 0.03 + q.y * 0.012, q.y * 0.09));        // wind ripples on open snow
      bump += vec3(t4.g - 0.5, 0.0, t4.b - 0.5) * 0.8 * smoothstep(0.85, 0.97, n.y);
      vec3 nd = normalize(n + bump * (1.0 - 0.6 * smoothstep(0.75, 0.97, n.y)));

      // where snow holds: gentle ground, gullies (they fill into couloirs), hollows; it is shed
      // from the steep ribs between gullies, and its edge is ragged at every scale
      float hold = mix(n.y, nd.y, 0.75)
        + flow * 0.34 * slopeW
        + max(dep, 0.0) * 0.25 - max(-dep, 0.0) * 0.15
        + smoothstep(0.55, 0.85, fract(vPos.y / 17.0 + t1.r * 0.9 + t3.r * 0.6)) * 0.13 * slopeW   // ledges along the bedding
        + (t1.r - 0.5) * 0.04 + (t2.r - 0.5) * 0.14 + (t3.r - 0.5) * 0.06
        + clamp(vPos.y * 0.0003, 0.0, 0.1);
      float snow = smoothstep(0.63, 0.67, hold);

      float strata = texture2D(uNoise, vec2(vPos.y * 0.018 + t3.r * 0.7 + t1.r * 0.2, (q.x + q.y) * 0.0006)).r;
      float rock = mix(0.05, 0.17, strata * 0.55 + t2.r * 0.45);
      rock *= 1.0 - 0.3 * flow * (1.0 - snow);                                         // darker, damp runnels
      rock = mix(rock, 0.2 * (0.75 + 0.5 * t2.r), clamp(dep * 1.6, 0.0, 1.0) * 0.75);  // scree
      // stored before the snow threshold, so the edge is cut sharply per pixel later
      gl_FragColor = vec4(clamp((hold - 0.45) / 0.4, 0.0, 1.0), rock * 4.0, nd.x * 0.5 + 0.5, nd.z * 0.5 + 0.5);
    }`,
});

// One-off GPU pass: ambient occlusion and soft sun shadows (for the two sun heights the page
// moves between), from the height field. R = occlusion, G/B = shadow for sun A/B.
const lightBakeMat = new THREE.ShaderMaterial({
  uniforms: { uHeight: { value: null }, uWorld: { value: new THREE.Vector4() }, uHN: { value: new THREE.Vector2() }, uSunA: { value: sunA }, uSunB: { value: sunB }, uHMax: { value: 0 } },
  depthTest: false, depthWrite: false,
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: /* glsl */`
    uniform sampler2D uHeight; uniform vec4 uWorld; uniform vec2 uHN; uniform vec3 uSunA, uSunB; uniform float uHMax;
    varying vec2 vUv;
    float hAt(vec2 xz){
      vec2 f = clamp((xz - uWorld.xy) / uWorld.zw, 0.0, 1.0) * (uHN - 1.0), i = min(floor(f), uHN - 2.0), t = f - i, px = 1.0 / uHN, c = (i + 0.5) * px;
      return mix(mix(texture2D(uHeight, c).r, texture2D(uHeight, c + vec2(px.x, 0.0)).r, t.x),
                 mix(texture2D(uHeight, c + vec2(0.0, px.y)).r, texture2D(uHeight, c + px).r, t.x), t.y);
    }
    bool inside(vec2 xz){ vec2 u = (xz - uWorld.xy) / uWorld.zw; return u.x >= 0.0 && u.y >= 0.0 && u.x <= 1.0 && u.y <= 1.0; }
    float shadow(vec3 p, vec3 s){
      float res = 1.0, t = 4.0;
      for (int k = 0; k < 56; k++) {
        vec3 x = p + s * t;
        if (x.y > uHMax || !inside(x.xz)) break;
        res = min(res, 9.0 * (x.y - hAt(x.xz)) / t);
        if (res <= 0.0) return 0.0;
        t = t * 1.11 + 2.2;
      }
      return clamp(res, 0.0, 1.0);
    }
    void main(){
      vec2 q = uWorld.xy + (vUv * uHN - 0.5) / (uHN - 1.0) * uWorld.zw;
      float h = hAt(q), occ = 0.0;
      for (int a = 0; a < 12; a++) {
        float ang = float(a) / 12.0 * 6.2831853 + 0.3; vec2 dir = vec2(cos(ang), sin(ang));
        float m = 0.0, d = 5.0;
        for (int k = 0; k < 6; k++) { vec2 p = q + dir * d; if (inside(p)) m = max(m, (hAt(p) - h) / d); d *= 2.1; }
        occ += atan(m) / 1.5707963;
      }
      vec3 p = vec3(q.x, h + 1.5, q.y);
      gl_FragColor = vec4(clamp(1.0 - occ / 12.0 * 1.3, 0.0, 1.0), shadow(p, uSunA), shadow(p, uSunB), 1.0);
    }`,
});

const terrainMat = new THREE.ShaderMaterial({
  uniforms: U,
  vertexShader: COMMON + /* glsl */`
    uniform vec4 uGridM, uGridB;
    varying vec3 vPos; varying vec2 vUvM, vUvB; varying vec4 vFog;
    void main(){
      vec4 wp = modelMatrix * vec4(position, 1.0); vPos = wp.xyz;
      vUvM = wp.xz * uGridM.xy + uGridM.zw; vUvB = wp.xz * uGridB.xy + uGridB.zw;
      vFog = fogAt(wp.xyz);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }`,
  fragmentShader: COMMON + GRADE + /* glsl */`
    uniform sampler2D uMat, uBake; uniform float uMix;
    varying vec3 vPos; varying vec2 vUvM, vUvB; varying vec4 vFog;
    void main(){
      vec4 m = texture2D(uMat, vUvM);
      vec3 bk = texture2D(uBake, vUvB).rgb;
      float ao = bk.r, sh = mix(bk.g, bk.b, uMix);
      // finest detail per pixel (5 m and below): ragged snow edges and rock grain. One projection
      // that never stretches badly, on flat ground or on a cliff
      vec2 dq = vec2(vPos.x * 0.8 + vPos.z * 0.6, vPos.y + (vPos.x - vPos.z) * 0.3);
      vec4 fd = texture2D(uNoise, dq * 0.19 + 0.53);
      float hold = m.r * 0.4 + 0.45 + (fd.r - 0.5) * 0.1;
      float w = max(fwidth(hold), 1e-4);
      float snow = smoothstep(0.65 - max(0.02, w), 0.65 + max(0.02, w), hold);
      vec2 nxz = m.ba * 2.0 - 1.0;
      vec3 nd = normalize(vec3(nxz.x, sqrt(max(1.0 - dot(nxz, nxz), 0.0)), nxz.y) + vec3(fd.g - 0.5, 0.0, fd.b - 0.5) * 0.35 * (1.0 - snow * 0.6));
      vec3 alb = mix(vec3(1.0, 0.96, 0.92) * m.g * 0.25 * (0.78 + 0.44 * fd.r), vec3(0.86, 0.9, 0.97), snow);

      float ndl = dot(nd, uSunDir);
      float diff = mix(max(ndl, 0.0), clamp((ndl + 0.2) / 1.2, 0.0, 1.0), snow);       // snow wraps light softly
      vec3 amb = uSkyCol * (0.42 + 0.58 * nd.y) * mix(ao, 1.0, 0.1);
      vec3 col = alb * (uSunCol * diff * sh + amb);
      col += snow * vec3(0.012, 0.035, 0.09) * ao * (1.0 - sh * max(ndl, 0.0));         // blue in shaded snow
      // glints: a few crystals catch the sun, changing as the view moves
      vec3 dv = vPos - cameraPosition; float dist = length(dv);
      float g = hash(floor(vPos.xz * 3.0 + dv.xz / dist * 40.0));
      col += snow * sh * uSunCol * step(0.9975, g) * (1.0 - smoothstep(120.0, 520.0, dist)) * 0.9;
      gl_FragColor = vec4(finish(mix(col, vFog.rgb, vFog.a)), 1.0);
    }`,
});

// Conifers are painted once into a texture (four spruce variants with snow on the branches)
// and drawn as camera-facing cards, the way games and film do distant forests.
function treeAtlas() {
  const VW = 256, VH = 512, cv = document.createElement("canvas");
  cv.width = VW * 4; cv.height = VH;
  const g = cv.getContext("2d");
  let s = 91;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const lerp = (a, b, t) => a + (b - a) * t;
  for (let v = 0; v < 4; v++) {
    const ox = v * VW + VW / 2, top = 8 + rnd() * 16, base = VH - 4, Ht = base - top;
    const maxR = VW * (0.4 + rnd() * 0.06);
    g.fillStyle = "rgb(40,32,28)";
    g.fillRect(ox - 3.5, top + Ht * 0.25, 7, base - top - Ht * 0.25);
    const branches = [];
    for (let y = top + 3; y < base - 16; y += 2.6 + rnd() * 2.4) {
      const f = (y - top) / Ht;
      const r = maxR * Math.pow(f, 0.92) * (0.6 + rnd() * 0.5) + 6;
      for (const side of [-1, 1]) if (rnd() > 0.15) branches.push({ y, f, r: r * (0.8 + rnd() * 0.3), side, back: rnd() < 0.45 });
    }
    // back layer first (darker, further from the light), then the front
    for (const pass of [true, false]) for (const b of branches) {
      if (b.back !== pass) continue;
      const droop = b.r * (0.14 + 0.3 * b.f) * (0.7 + rnd() * 0.6);
      const x1 = ox + b.side * b.r, y1 = b.y + droop;
      const cx = ox + b.side * b.r * 0.5, cy = b.y - b.r * 0.04;
      const pt = (t) => [lerp(lerp(ox, cx, t), lerp(cx, x1, t), t), lerp(lerp(b.y, cy, t), lerp(cy, y1, t), t)];
      const shade = pass ? 0.55 + rnd() * 0.25 : 0.8 + rnd() * 0.4;
      // foliage: a fringe of needle sprays hanging under the branch
      const n = Math.ceil(b.r / 2.2);
      for (let i = 0; i < n; i++) {
        const t = 0.08 + (i / n) * 0.92, [px, py] = pt(t);
        const len = (4 + rnd() * 7) * (1.15 - t * 0.5);
        const gr = Math.round((26 + rnd() * 18) * shade), rr = Math.round((14 + rnd() * 10) * shade), bb = Math.round((20 + rnd() * 10) * shade);
        g.strokeStyle = `rgb(${rr},${gr},${bb})`;
        g.lineWidth = 1.1 + rnd() * 1.4;
        g.beginPath(); g.moveTo(px, py - 1.5);
        g.lineTo(px + b.side * len * (0.3 + rnd() * 0.5), py + len * (0.6 + rnd() * 0.5));
        g.moveTo(px, py - 1);
        g.lineTo(px - b.side * len * 0.25, py + len * (0.7 + rnd() * 0.4));
        g.stroke();
      }
      g.strokeStyle = `rgb(${Math.round(24 * shade)},${Math.round(36 * shade)},${Math.round(28 * shade)})`;
      g.lineWidth = Math.max(1.2, 3.2 * (1 - b.f * 0.3));
      g.beginPath(); g.moveTo(ox, b.y); g.quadraticCurveTo(cx, cy, x1, y1); g.stroke();
      // snow lying along the top of the branch, in clumps
      if (!pass || rnd() < 0.3) {
        let t = 0.12 + rnd() * 0.15;
        while (t < 0.95) {
          const t2 = Math.min(0.97, t + 0.12 + rnd() * 0.3);
          if (rnd() < 0.72) {
            const th = (2.2 + rnd() * 2.8) * (0.6 + b.f * 0.6);
            g.lineCap = "round";
            g.strokeStyle = "rgb(120,134,156)"; g.lineWidth = th + 1.4;
            g.beginPath();
            for (let u = t; u <= t2; u += 0.04) { const [px, py] = pt(u); u === t ? g.moveTo(px, py) : g.lineTo(px, py); }
            g.stroke();
            g.strokeStyle = `rgb(${215 + Math.round(rnd() * 20)},${224 + Math.round(rnd() * 18)},${238 + Math.round(rnd() * 14)})`; g.lineWidth = th;
            g.beginPath();
            for (let u = t; u <= t2; u += 0.04) { const [px, py] = pt(u); u === t ? g.moveTo(px, py - th * 0.35) : g.lineTo(px, py - th * 0.35); }
            g.stroke();
            g.lineCap = "butt";
          }
          t = t2 + 0.05 + rnd() * 0.15;
        }
      }
    }
    // leader and a cap of snow at the top
    g.strokeStyle = "rgb(22,34,26)"; g.lineWidth = 2;
    g.beginPath(); g.moveTo(ox, top - 6); g.lineTo(ox, top + 24); g.stroke();
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = true; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  return tex;
}

const treeU = { ...U, uTree: { value: null }, uA2C: { value: 1 } };
const treeMat = new THREE.ShaderMaterial({
  uniforms: treeU,
  alphaToCoverage: true,
  vertexShader: COMMON + /* glsl */`
    attribute vec4 aTree;   // x, y, z, height
    attribute float aSeed;
    uniform sampler2D uBake; uniform vec4 uGridB;
    varying vec2 vUv, vLocal; varying vec3 vBake, vRight, vFwd; varying vec4 vFog; varying float vSide;
    void main(){
      float hgt = aTree.w, wid = hgt * 0.52 * (0.85 + 0.3 * fract(aSeed * 13.7));
      vec3 base = aTree.xyz - vec3(0.0, hgt * 0.035, 0.0);
      vec3 toCam = cameraPosition - base; toCam.y = 0.0;
      vec3 fwd = normalize(toCam), right = vec3(fwd.z, 0.0, -fwd.x);
      vec3 wp = base + right * position.x * wid + vec3(0.0, position.y * hgt, 0.0);
      float variant = floor(aSeed * 3.999), flip = fract(aSeed * 7.31) > 0.5 ? -1.0 : 1.0;
      vLocal = vec2(position.x * flip + 0.5, position.y);
      vUv = vec2((variant + vLocal.x) * 0.25, position.y);
      vSide = position.x * 2.0;
      vBake = texture2D(uBake, base.xz * uGridB.xy + uGridB.zw).rgb;
      vRight = right; vFwd = fwd;
      vFog = fogAt(wp);
      gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
    }`,
  fragmentShader: COMMON + GRADE + /* glsl */`
    uniform sampler2D uTree; uniform float uMix, uA2C;
    varying vec2 vUv, vLocal; varying vec3 vBake, vRight, vFwd; varying vec4 vFog; varying float vSide;
    void main(){
      vec4 tx = texture2D(uTree, vUv);
      // keep the silhouette full at a distance (mipmaps thin out alpha), then sharpen it
      vec2 dd = fwidth(vUv * vec2(1024.0, 512.0));
      float lod = max(0.0, log2(max(max(dd.x, dd.y), 1e-4)));
      float a = tx.a * (1.0 + 0.35 * lod);
      a = clamp((a - 0.45) / max(fwidth(a), 1e-3) + 0.5, 0.0, 1.0);
      if (uA2C < 0.5) { if (a < 0.5) discard; a = 1.0; }
      else if (a < 0.01) discard;
      vec3 alb = pow(tx.rgb / max(tx.a, 0.05), vec3(2.2));
      float snowy = smoothstep(0.08, 0.35, alb.b);
      vec3 n = normalize(vRight * vSide * 0.75 + vec3(0.0, mix(0.3, 1.0, snowy), 0.0) + vFwd * 0.55);
      float sh = mix(vBake.g, vBake.b, uMix);
      float ndl = dot(n, uSunDir);
      float occl = mix(0.4, 1.0, smoothstep(0.0, 0.8, vLocal.y)) * (0.6 + 0.4 * vBake.r);
      vec3 col = alb * (uSunCol * max(ndl, 0.0) * sh * 0.95 + uSkyCol * (0.45 + 0.55 * n.y) * occl);
      gl_FragColor = vec4(finish(mix(col, vFog.rgb, vFog.a)), a);
    }`,
});

let heightAt = () => 0;
const meshes = { sky };
function build({ H, SURF, TEX, TREES, hMax }) {
  const { nx, nz, X0, X1, Z0, Z1 } = W;
  const dx = (X1 - X0) / (nx - 1), dz = (Z1 - Z0) / (nz - 1);
  heightAt = (x, z) => {
    let fx = Math.min(nx - 1.001, Math.max(0, (x - X0) / dx)), fz = Math.min(nz - 1.001, Math.max(0, (z - Z0) / dz));
    const i = Math.floor(fx), j = Math.floor(fz); fx -= i; fz -= j;
    const a = H[j * nx + i], b = H[j * nx + i + 1], c = H[(j + 1) * nx + i], d = H[(j + 1) * nx + i + 1];
    return (a * (1 - fx) + b * fx) * (1 - fz) + (c * (1 - fx) + d * fx) * fz;
  };

  const noise = new THREE.DataTexture(TEX, 256, 256, THREE.RGBAFormat);
  noise.wrapS = noise.wrapT = THREE.RepeatWrapping;
  noise.magFilter = THREE.LinearFilter; noise.minFilter = THREE.LinearMipmapLinearFilter; noise.generateMipmaps = true;
  noise.anisotropy = 4; noise.needsUpdate = true;
  const surf = new THREE.DataTexture(SURF, nx, nz, THREE.RGBAFormat);
  surf.magFilter = THREE.LinearFilter; surf.minFilter = THREE.LinearMipmapLinearFilter; surf.generateMipmaps = true;
  surf.anisotropy = 4; surf.needsUpdate = true;
  U.uNoise.value = noise; U.uSurf.value = surf;
  // world xz -> texel-centred uv, for the fine surface map and the half-resolution bake
  const gridUv = (v, n, m) => { const sx = (n - 1) / n / (X1 - X0), sz = (m - 1) / m / (Z1 - Z0); v.set(sx, sz, 0.5 / n - X0 * sx, 0.5 / m - Z0 * sz); };
  gridUv(U.uGridM.value, MAT.w, MAT.h); gridUv(U.uGridB.value, nx, nz);

  // one-off GPU pass: the material map (see matBakeMat)
  const hTex = new THREE.DataTexture(H, nx, nz, THREE.RedFormat, THREE.FloatType);
  hTex.needsUpdate = true;
  matBakeMat.uniforms.uHeight.value = hTex;
  matBakeMat.uniforms.uWorld.value.set(X0, Z0, X1 - X0, Z1 - Z0);
  matBakeMat.uniforms.uHN.value.set(nx, nz);
  const matRT = new THREE.WebGLRenderTarget(MAT.w, MAT.h, { depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter });
  matRT.texture.anisotropy = 4;
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), matBakeMat);
  const bakeScene = new THREE.Scene(), bakeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  bakeScene.add(quad);
  renderer.setRenderTarget(matRT);
  renderer.render(bakeScene, bakeCam);
  // and the light map, at the full grid resolution
  const lightRT = new THREE.WebGLRenderTarget(nx, nz, { depthBuffer: false, generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
  Object.assign(lightBakeMat.uniforms, { uHeight: { value: hTex }, uHMax: { value: hMax } });
  lightBakeMat.uniforms.uWorld.value.set(X0, Z0, X1 - X0, Z1 - Z0);
  lightBakeMat.uniforms.uHN.value.set(nx, nz);
  quad.material = lightBakeMat;
  renderer.setRenderTarget(lightRT);
  renderer.render(bakeScene, bakeCam);
  renderer.setRenderTarget(null);
  U.uMat.value = matRT.texture; U.uBake.value = lightRT.texture;
  hTex.dispose(); surf.dispose(); quad.geometry.dispose(); matBakeMat.dispose(); lightBakeMat.dispose();

  const pos = new Float32Array(nx * nz * 3);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i;
    pos[k * 3] = X0 + i * dx; pos[k * 3 + 1] = H[k]; pos[k * 3 + 2] = Z0 + j * dz;
  }
  // The terrain is cut into tiles that share one vertex buffer. Tiles outside the view are
  // skipped entirely, and the rest are drawn nearest first, so slopes hidden behind closer ground
  // fail the depth test before any shading runs. Same picture, much less work per frame.
  const release = function () { this.array = null; };  // the GPU has its copy; free the memory
  const posAttr = new THREE.BufferAttribute(pos, 3).onUpload(release);
  const terrain = new THREE.Group();
  const TX = small ? 6 : 12, TZ = small ? 4 : 8;
  for (let tz = 0; tz < TZ; tz++) for (let tx = 0; tx < TX; tx++) {
    const i0 = Math.floor((tx * (nx - 1)) / TX), i1 = Math.floor(((tx + 1) * (nx - 1)) / TX);
    const j0 = Math.floor((tz * (nz - 1)) / TZ), j1 = Math.floor(((tz + 1) * (nz - 1)) / TZ);
    const idx = new Uint32Array((i1 - i0) * (j1 - j0) * 6);
    let o = 0, lo = 1e9, hi = -1e9;
    for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
      lo = Math.min(lo, H[a], H[b], H[c], H[d]); hi = Math.max(hi, H[a], H[b], H[c], H[d]);
      // split each cell along its shorter diagonal so ridgelines stay crisp
      if (Math.abs(H[a] - H[d]) < Math.abs(H[b] - H[c])) { idx[o++] = a; idx[o++] = c; idx[o++] = d; idx[o++] = a; idx[o++] = d; idx[o++] = b; }
      else { idx[o++] = a; idx[o++] = c; idx[o++] = b; idx[o++] = b; idx[o++] = c; idx[o++] = d; }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", posAttr);
    geo.setIndex(new THREE.BufferAttribute(idx, 1).onUpload(release));
    const cx = X0 + ((i0 + i1) / 2) * dx, cz = Z0 + ((j0 + j1) / 2) * dz;
    const r = Math.hypot(((i1 - i0) * dx) / 2, ((j1 - j0) * dz) / 2, (hi - lo) / 2);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(cx, (lo + hi) / 2, cz), r);  // set up front: the arrays are freed
    terrain.add(new THREE.Mesh(geo, terrainMat));
  }
  if (!OFF.includes("terrain")) scene.add(terrain);
  meshes.terrain = terrain;

  const n = TREES.length / 5;
  const card = new THREE.InstancedBufferGeometry();
  card.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0]), 3));
  card.setIndex([0, 1, 2, 0, 2, 3]);
  const at = new Float32Array(n * 4), sd = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    const k = t * 5;
    at[t * 4] = TREES[k]; at[t * 4 + 1] = TREES[k + 1]; at[t * 4 + 2] = TREES[k + 2]; at[t * 4 + 3] = TREES[k + 3];
    sd[t] = TREES[k + 4];
  }
  card.setAttribute("aTree", new THREE.InstancedBufferAttribute(at, 4));
  card.setAttribute("aSeed", new THREE.InstancedBufferAttribute(sd, 1));
  card.instanceCount = n;
  treeU.uTree.value = treeAtlas();
  treeU.uA2C.value = renderer.getContext().getContextAttributes().antialias ? 1 : 0;
  const trees = new THREE.Mesh(card, treeMat);
  trees.frustumCulled = false;
  trees.renderOrder = -1;   // the forest is cheap to shade and hides terrain behind it: draw it first
  if (!OFF.includes("trees")) scene.add(trees);
  meshes.trees = trees;
}

// ---------- snowfall: three depths of flakes, all motion on the GPU ----------
const FLAKES = small ? 4000 : 9000;
const BOX = new THREE.Vector3(70, 46, 80);
const snowGeo = new THREE.BufferGeometry();
{
  const r = new Float32Array(FLAKES * 4);
  for (let i = 0; i < r.length; i++) r[i] = Math.random();
  snowGeo.setAttribute("aRand", new THREE.BufferAttribute(r, 4));
  snowGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(FLAKES * 3), 3));
}
const SU = {
  uTime: U.uTime, uBox: { value: BOX }, uCenter: { value: new THREE.Vector3() }, uWindOff: { value: 0 },
  uMouse: { value: new THREE.Vector2(9, 9) }, uAspect: { value: 1 }, uPxPerUnit: { value: 800 }, uCol: { value: new THREE.Vector3(0.9, 0.92, 0.97) },
};
const snow = new THREE.Points(snowGeo, new THREE.ShaderMaterial({
  uniforms: SU, transparent: true, depthWrite: false,
  vertexShader: /* glsl */`
    attribute vec4 aRand;
    uniform float uTime, uWindOff, uAspect, uPxPerUnit; uniform vec3 uBox, uCenter; uniform vec2 uMouse;
    varying float vSize, vAlpha;
    void main(){
      float spd = 0.65 + aRand.w * 0.7;
      vec3 p = aRand.xyz * uBox;
      float ph = aRand.x * 61.0 + aRand.z * 17.0;
      p.y -= uTime * 1.25 * spd;
      p.x += uWindOff * spd + sin(uTime * 0.8 * spd + ph) * 0.45;
      p.z += uWindOff * 0.25 * spd + cos(uTime * 0.6 * spd + ph * 1.3) * 0.45;
      vec3 c0 = uCenter - uBox * 0.5;
      p = mod(p - c0, uBox) + c0;
      vec4 vp = viewMatrix * vec4(p, 1.0);
      vec4 cp = projectionMatrix * vp;
      vec2 dm = cp.xy / cp.w - uMouse; dm.x *= uAspect;
      float md = length(dm);
      vp.xy += (dm / max(md, 1e-4)) * smoothstep(0.25, 0.0, md) * (-vp.z) * 0.1;   // flakes part around the cursor
      gl_Position = projectionMatrix * vp;
      float depth = -vp.z;
      float sz = uPxPerUnit * 0.028 * (0.45 + aRand.w * aRand.w * 1.25) / max(depth, 0.1);
      gl_PointSize = clamp(sz, 1.0, 46.0);
      vSize = gl_PointSize;
      vAlpha = smoothstep(0.6, 2.5, depth) * (1.0 - smoothstep(uBox.z * 0.7, uBox.z * 0.95, depth));
    }`,
  fragmentShader: /* glsl */`
    uniform vec3 uCol; varying float vSize, vAlpha;
    void main(){
      float d = length(gl_PointCoord - 0.5) * 2.0;
      float soft = mix(0.45, 0.95, smoothstep(5.0, 32.0, vSize));                    // near flakes: out of focus
      float a = 1.0 - smoothstep(1.0 - soft, 1.0, d);
      a *= mix(0.92, 0.32, smoothstep(6.0, 40.0, vSize)) * vAlpha;
      if (a < 0.01) discard;
      gl_FragColor = vec4(uCol, a);
    }`,
}));
snow.frustumCulled = false;
snow.renderOrder = 10;
// Snow lives in its own pass on top of the landscape. Every flake stays within ~80 m of the
// camera and well above the ground, so nothing in the landscape ever needs to hide one.
const fx = new THREE.Scene();
if (!reduce && !OFF.includes("snow")) fx.add(snow);
meshes.snow = snow;

// ---------- landscape cache ----------
// Mountains, trees and sky only change when the camera, the light or the dimming changes.
// They are rendered (4x MSAA) into a texture; while nothing moves, that texture is reused and
// only the snow is drawn each frame. Mist and clouds still advance 20 times a second; they move
// far less than a pixel per step, so it looks identical.
const blitScene = new THREE.Scene(), blitCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const blitMat = new THREE.ShaderMaterial({
  uniforms: { tMap: { value: null } }, depthTest: false, depthWrite: false,
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: `uniform sampler2D tMap; varying vec2 vUv; void main(){ gl_FragColor = texture2D(tMap, vUv); }`,
});
blitScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), blitMat));
let bgRT = null, bgDirty = true;
const bg = { prog: -1, sx: 0, sy: 0, dim: -1, t: -1 };
const dbSize = new THREE.Vector2();
function sizeCache() {
  renderer.getDrawingBufferSize(dbSize);
  if (!bgRT) {
    bgRT = new THREE.WebGLRenderTarget(dbSize.x, dbSize.y, { samples: 4, generateMipmaps: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    blitMat.uniforms.tMap.value = bgRT.texture;
  } else bgRT.setSize(dbSize.x, dbSize.y);
  bgDirty = true;
}
let useCache = false; // measured: the scene draws in ~1 ms, so a cache only adds a copy

// ---------- camera path: a slow rise up the valley as the page scrolls ----------
const CAM = { p0: new THREE.Vector3(0, 0, 270), p1: new THREE.Vector3(-20, 0, 240), l0: new THREE.Vector3(60, 215, -800), l1: new THREE.Vector3(80, 275, -800), lift0: 42, lift1: 105 };
let target = 0, prog = 0;
const mouse = { x: 0, y: 0, sx: 0, sy: 0, nx: 9, ny: 9 };
const readScroll = () => { const max = document.documentElement.scrollHeight - innerHeight; target = Math.min(1, Math.max(0, scrollY / Math.max(1, max))); };
addEventListener("scroll", readScroll, { passive: true });
addEventListener("pointermove", (e) => {
  mouse.x = e.clientX / innerWidth - 0.5; mouse.y = e.clientY / innerHeight - 0.5;
  mouse.nx = (e.clientX / innerWidth) * 2 - 1; mouse.ny = -(e.clientY / innerHeight) * 2 + 1;
}, { passive: true });
document.addEventListener("pointerleave", () => { mouse.nx = mouse.ny = 9; });

const camPos = new THREE.Vector3(), look = new THREE.Vector3(), fwd = new THREE.Vector3();
function placeCamera(p) {
  const e = p * p * (3 - 2 * p);
  camPos.lerpVectors(CAM.p0, CAM.p1, e);
  camPos.y = heightAt(camPos.x, camPos.z) + THREE.MathUtils.lerp(CAM.lift0, CAM.lift1, e);
  look.lerpVectors(CAM.l0, CAM.l1, e);
  camera.position.set(camPos.x + mouse.sx * 6, camPos.y - mouse.sy * 3, camPos.z);
  camera.lookAt(look);
  sky.position.copy(camera.position);
  camera.getWorldDirection(fwd);
  SU.uCenter.value.copy(camera.position).addScaledVector(fwd, BOX.z * 0.42);
}

function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setPixelRatio(pixelRatio());
  renderer.setSize(w, h, false);
  sizeCache();
  camera.aspect = w / h;
  camera.fov = w / h < 0.9 ? 62 : 50;
  camera.updateProjectionMatrix();
  SU.uAspect.value = w / h;
  renderer.getDrawingBufferSize(U.uRes.value);
  U.uPortrait.value = w < 760 ? 1 : 0;
  SU.uPxPerUnit.value = (h * renderer.getPixelRatio()) / (2 * Math.tan((camera.fov * Math.PI) / 360));
  readScroll();
  readDim();
}
addEventListener("resize", resize);

// The scene dims like dusk while text is on screen and brightens between sections,
// so the page never needs dark panels over the view.
const readable = [...document.querySelectorAll("main > .sec")];
let dimTarget = 0, dimNow = 0, heroTarget = 1, heroNow = 1, poolStrength = 0.64;
function readDim() {
  const h = innerHeight; let d = 0;
  for (const s of readable) {
    const r = s.getBoundingClientRect();
    const top = Math.max(0, r.top + 60), bot = Math.min(h, r.bottom - 60);
    if (bot > top) d = Math.max(d, Math.min(1, ((bot - top) / h) * 2.4) * (s.id === "contact" ? 0.8 : 1));
  }
  dimTarget = d;
  const hero = document.getElementById("top").getBoundingClientRect();
  heroTarget = Math.max(0, Math.min(1, hero.bottom / h));
  const contact = document.getElementById("contact").getBoundingClientRect();
  poolStrength = contact.top < h * 0.5 ? 0.72 : 0.64;
}
addEventListener("scroll", readDim, { passive: true });

// ---------- loop ----------
let last = performance.now(), windOff = 0, t0 = performance.now(), frames = 0, spent = 0, lastDrop = 0;
const DEBUG = /[?&]debug/.test(location.search);
function frame(now) {
  const g0 = DEBUG ? performance.now() : 0;
  const dt = Math.min(0.1, (now - last) / 1000); last = now;
  const kd = reduce ? 1 : 1 - Math.exp(-dt * 4);
  dimNow += (dimTarget - dimNow) * kd; heroNow += (heroTarget - heroNow) * kd;
  U.uPool.value = dimNow * poolStrength; U.uHero.value = heroNow;
  const t = (now - t0) / 1000;
  U.uTime.value = reduce ? 0 : t;
  // wind: a steady breeze with slow gusts; shared with the snow drift overlay
  const wind = 0.55 + 0.45 * Math.sin(t * 0.11) * Math.sin(t * 0.047 + 1.3) + 0.25 * Math.sin(t * 0.31 + 0.6);
  shared.wind = wind;
  windOff += wind * dt * 1.6;
  SU.uWindOff.value = windOff;
  const k = reduce ? 1 : 1 - Math.exp(-dt * 2.6), km = 1 - Math.exp(-dt * 2.2);
  prog += (target - prog) * k;
  mouse.sx += (mouse.x - mouse.sx) * km; mouse.sy += (mouse.y - mouse.sy) * km;
  SU.uMouse.value.set(mouse.nx, mouse.ny);
  setLight(prog);
  placeCamera(prog);
  SU.uCol.value.set(...shared.flake.map((v) => v * (0.98 - 0.45 * dimNow)));
  if (!useCache) { renderer.render(scene, camera); renderer.autoClear = false; renderer.render(fx, camera); renderer.autoClear = true; }
  else {
    if (bgDirty || Math.abs(prog - bg.prog) > 1e-6 || Math.abs(mouse.sx - bg.sx) > 1e-5 || Math.abs(mouse.sy - bg.sy) > 1e-5
        || Math.abs(dimNow - bg.dim) > 1e-4 || U.uTime.value - bg.t > 0.05 || U.uTime.value < bg.t) {
      renderer.setRenderTarget(bgRT);
      renderer.render(scene, camera);
      renderer.setRenderTarget(null);
      bg.prog = prog; bg.sx = mouse.sx; bg.sy = mouse.sy; bg.dim = dimNow; bg.t = U.uTime.value; bgDirty = false;
      stats.bg++;
    }
    renderer.render(blitScene, blitCam);
    renderer.autoClear = false; renderer.render(fx, camera); renderer.autoClear = true;
  }
  stats.frames++;
  if (DEBUG) { renderer.getContext().finish(); stats.gpu.push(performance.now() - g0); }

  // adaptive quality: if frames keep running long, render fewer pixels and flakes
  if (!reduce) {
    if (now - startedAt < 3000) { frames = 0; spent = 0; } // ignore start-up hitches (fonts, images, shader compile)
    frames++; spent += dt;
    if (frames >= 60) {
      // average frame over a second; anything slower than ~52 fps steps quality down
      if (spent / frames > 1 / 30 && qLevel < QUALITY.length - 1 && now - lastDrop > 2000) {
        qLevel++; lastDrop = now; root.dataset.q = qLevel;
        snowGeo.setDrawRange(0, Math.floor(FLAKES * (1 - qLevel * 0.18)));
        resize();
      }
      frames = 0; spent = 0;
    }
  }
}

let running = false;
// a 120/144 Hz screen does not get to double the GPU work: frames closer than ~13 ms are
// skipped (a 60 Hz screen, with its timing jitter, never comes near that)
let lastDraw = 0;
function loop(now) {
  if (!running) return;
  requestAnimationFrame(loop);
  if (now - lastDraw < 13) return;
  lastDraw = now;
  frame(now);
}
let startedAt = performance.now();
function start() { if (running || reduce || shared.paused) return; running = true; startedAt = performance.now(); last = performance.now(); requestAnimationFrame(loop); }
function stop() { running = false; }
document.addEventListener("visibilitychange", () => (document.hidden ? stop() : start()));
// paused: hold the current frame, still follow the scroll so the view keeps matching the page
let pausedT = 0;
const stillFrame = () => requestAnimationFrame((n) => { if (shared.paused && built) { const keep = t0; t0 = n - pausedT * 1000; frame(n); t0 = keep; } });
addEventListener("snow-motion", () => {
  if (shared.paused) { pausedT = U.uTime.value; stop(); stillFrame(); }
  else { t0 = performance.now() - pausedT * 1000; start(); }
});
addEventListener("scroll", () => { if (shared.paused) { prog = target; stillFrame(); } }, { passive: true });

// measurement hooks, only with ?debug in the URL
const stats = { frames: 0, bg: 0, gpu: [] };
if (DEBUG) window.__scene = { meshes, stats, renderer, setCache: (v) => { useCache = v; bgDirty = true; } };

// ---------- boot: build the range in a worker, then fade the scene in ----------
setLight(0);
// the version tag makes browsers fetch the new worker after a deploy instead of a cached one
const worker = new Worker(new URL("./terrain-worker.js?v=20261218", import.meta.url));
let built = false;
worker.onmessage = (e) => {
  build(e.data); built = true;
  if (DEBUG) console.log("terrain build ms (heights, erosion, surface, rest):", e.data.times.join(", "));
  worker.terminate();
  resize();
  prog = target;
  if (reduce) {
    const once = () => requestAnimationFrame((n) => frame(n));
    addEventListener("scroll", once, { passive: true });
    addEventListener("resize", once);
    once();
  } else if (shared.paused) stillFrame();
  else start();
  requestAnimationFrame(() => root.classList.add("scene-ready"));
};
worker.onerror = () => root.classList.add("no-webgl");
worker.postMessage({ ...W, treeCount: small ? 1400 : 3200, seed: 20261217 });
resize();
