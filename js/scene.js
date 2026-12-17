// Background scene: a snowy mountain valley at first light, rendered with Three.js.
// Budget: the terrain, its lighting and the trees are built once (in a worker);
// per frame the GPU only shades the terrain with cheap texture lookups and moves
// the snowflakes in the vertex shader. Resolution drops on its own if frames run long.
import * as THREE from "three";

const canvas = document.getElementById("scene");
const root = document.documentElement;
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const coarse = matchMedia("(pointer: coarse)").matches;
const small = innerWidth < 760 || coarse;

const shared = (window.__snow = window.__snow || { wind: 0.6, flake: [0.85, 0.88, 0.95], sun: [1, 0.8, 0.7] });

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance", alpha: false, stencil: false });
} catch {
  root.classList.add("no-webgl");
  throw new Error("WebGL unavailable; static background shown");
}
// Full quality: native resolution up to 2x, 4x MSAA on the landscape.
// Emergency only: if a device cannot hold even 30 fps (old phones), it steps down.
const QUALITY = [1, 0.8, 0.65];
let qLevel = 0;
const pixelRatio = () => Math.min(devicePixelRatio, 2) * QUALITY[qLevel];
renderer.setPixelRatio(pixelRatio());
renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // shaders tone-map and gamma-encode themselves

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, 1, 0.3, 7000);

// ---------- world extents ----------
const W = { X0: -1650, X1: 1650, Z0: -1500, Z1: 420, nx: small ? 230 : 420, nz: small ? 140 : 240 };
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
  uNoise: { value: null }, uBake: { value: null },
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
scene.add(sky);

// ---------- terrain + trees (built when the worker answers) ----------
const terrainMat = new THREE.ShaderMaterial({
  uniforms: U,
  vertexShader: COMMON + /* glsl */`
    attribute vec4 aBake; // ambient occlusion, shadow (sun A), shadow (sun B)
    varying vec3 vPos, vN, vBake; varying vec4 vFog;
    void main(){
      vec4 wp = modelMatrix * vec4(position, 1.0); vPos = wp.xyz; vN = normal; vBake = aBake.rgb;
      vFog = fogAt(wp.xyz);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }`,
  fragmentShader: COMMON + GRADE + /* glsl */`
    uniform float uMix;
    varying vec3 vPos, vN, vBake; varying vec4 vFog;
    void main(){
      vec3 n = normalize(vN); vec2 q = vPos.xz;
      // steep faces sample the detail from the side, so rock never smears into streaks
      float steep = 1.0 - smoothstep(0.5, 0.85, n.y);
      vec2 qs = vec2(vPos.x * 0.71 + vPos.z * 0.71, vPos.y * 1.3);
      vec4 t1 = texture2D(uNoise, q * 0.011), t2 = texture2D(uNoise, q * 0.047);
      vec2 gx = dFdx(qs), gy = dFdy(qs);              // gradients taken outside the branch
      if (steep > 0.0) {                              // flat ground (most pixels) skips the side samples
        t1 = mix(t1, textureGrad(uNoise, qs * 0.011, gx * 0.011, gy * 0.011), steep);
        t2 = mix(t2, textureGrad(uNoise, qs * 0.047, gx * 0.047, gy * 0.047), steep);
      }
      vec4 t3 = texture2D(uNoise, q * 0.0021);
      vec3 bump = vec3(t1.g - 0.5, 0.0, t1.b - 0.5) * 1.3 + vec3(t2.g - 0.5, 0.0, t2.b - 0.5) * 0.8;
      vec4 t4 = texture2D(uNoise, vec2(q.x * 0.03 + q.y * 0.012, q.y * 0.09));               // wind ripples in the snow
      bump += vec3(t4.g - 0.5, 0.0, t4.b - 0.5) * 0.9 * smoothstep(0.8, 0.97, n.y);
      vec3 nd = normalize(n + bump * (1.0 - 0.55 * smoothstep(0.75, 0.97, n.y)));
      // snow holds where the slope lets it, thinning on steep faces and with altitude noise
      float hold = n.y + (t3.r - 0.5) * 0.32 + (t1.r - 0.5) * 0.16 + clamp(vPos.y * 0.00035, 0.0, 0.12);
      float snow = smoothstep(0.6, 0.69, hold);
      float strata = texture2D(uNoise, vec2(vPos.y * 0.012 + t3.r * 0.6 + t1.r * 0.15, (q.x + q.y) * 0.0005)).r;
      vec3 rock = mix(vec3(0.055, 0.053, 0.058), vec3(0.17, 0.155, 0.15), strata) * (0.6 + 0.8 * t2.r);
      vec3 alb = mix(rock, vec3(0.84, 0.88, 0.96), snow);
      float sh = mix(vBake.g, vBake.b, uMix), ao = vBake.r;
      float ndl = dot(nd, uSunDir);
      float diff = mix(max(ndl, 0.0), clamp((ndl + 0.22) / 1.22, 0.0, 1.0), snow);     // snow wraps light softly
      vec3 amb = uSkyCol * (0.5 + 0.5 * nd.y) * mix(ao, 1.0, 0.12);
      vec3 col = alb * (uSunCol * diff * sh + amb);
      col += snow * vec3(0.015, 0.04, 0.10) * ao;                                         // blue shadow in snow
      // glints: a few crystals catch the sun, changing as the view moves
      vec3 vd = normalize(vPos - cameraPosition);
      float g = hash(floor(q * 3.0 + vd.xz * 40.0));
      float near = 1.0 - smoothstep(120.0, 520.0, length(vPos - cameraPosition));
      col += snow * sh * uSunCol * step(0.9975, g) * near * 0.9;
      gl_FragColor = vec4(finish(mix(col, vFog.rgb, vFog.a)), 1.0);
    }`,
});

const treeMat = new THREE.ShaderMaterial({
  uniforms: U,
  vertexShader: COMMON + /* glsl */`
    attribute vec3 aInfo; // u, v, seed
    uniform sampler2D uBake;
    varying vec3 vN, vL, vInfo, vBake; varying vec4 vFog;
    void main(){
      vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
      vN = normalize(mat3(modelMatrix * instanceMatrix) * normal); vL = position; vInfo = aInfo;
      vBake = texture2D(uBake, aInfo.xy).rgb;
      vFog = fogAt(wp.xyz);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }`,
  fragmentShader: COMMON + GRADE + /* glsl */`
    uniform float uMix;
    varying vec3 vN, vL, vInfo, vBake; varying vec4 vFog;
    void main(){
      vec3 n = normalize(vN);
      float nz = texture2D(uNoise, vL.xz * 0.35 + vL.y * 0.07 + vInfo.z * 7.0).r;
      float snow = smoothstep(0.42, 0.62, n.y + (nz - 0.5) * 0.7) * (vL.y > 0.6 ? 1.0 : 0.0);
      vec3 alb = mix(vec3(0.012, 0.026, 0.02) * (0.7 + 0.6 * vInfo.z), vec3(0.8, 0.84, 0.92), snow);
      float sh = mix(vBake.g, vBake.b, uMix);
      float ndl = dot(n, uSunDir);
      vec3 col = alb * (uSunCol * max(ndl, 0.0) * sh * 0.9 + uSkyCol * (0.45 + 0.4 * n.y) * (0.55 + 0.45 * vBake.r));
      gl_FragColor = vec4(finish(mix(col, vFog.rgb, vFog.a)), 1.0);
    }`,
});

function pineGeometry() {
  // four stacked, slightly drooping tiers and a trunk; unit height ~ 1
  const parts = [];
  const tiers = [[0.27, 0.3, 0.1], [0.23, 0.28, 0.26], [0.19, 0.26, 0.42], [0.145, 0.24, 0.57], [0.1, 0.22, 0.7], [0.055, 0.2, 0.82]];
  for (const [r, h, y] of tiers) { const g = new THREE.ConeGeometry(r, h, 8, 1, true); g.translate(0, y + h / 2, 0); parts.push(g.toNonIndexed()); }
  const trunk = new THREE.CylinderGeometry(0.03, 0.04, 0.2, 5, 1, true); trunk.translate(0, 0.1, 0); parts.push(trunk.toNonIndexed());
  let count = 0; for (const p of parts) count += p.attributes.position.count;
  const pos = new Float32Array(count * 3), nrm = new Float32Array(count * 3);
  let o = 0;
  for (const p of parts) { pos.set(p.attributes.position.array, o * 3); nrm.set(p.attributes.normal.array, o * 3); o += p.attributes.position.count; }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
  return g;
}

let heightAt = () => 0;
const meshes = { sky };
function build({ H, NRM, BAKE, TEX, TREES }) {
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
  const bake = new THREE.DataTexture(BAKE, nx, nz, THREE.RGBAFormat);
  bake.magFilter = bake.minFilter = THREE.LinearFilter; bake.needsUpdate = true;
  U.uNoise.value = noise; U.uBake.value = bake;

  const pos = new Float32Array(nx * nz * 3), uv = new Float32Array(nx * nz * 2);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i;
    pos[k * 3] = X0 + i * dx; pos[k * 3 + 1] = H[k]; pos[k * 3 + 2] = Z0 + j * dz;
    uv[k * 2] = (i + 0.5) / nx; uv[k * 2 + 1] = (j + 0.5) / nz;
  }
  const idx = new Uint32Array((nx - 1) * (nz - 1) * 6);
  let o = 0;
  for (let j = 0; j < nz - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
    idx[o++] = a; idx[o++] = c; idx[o++] = b; idx[o++] = b; idx[o++] = c; idx[o++] = d;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(NRM, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  geo.setAttribute("aBake", new THREE.BufferAttribute(BAKE, 4, true));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  const terrain = new THREE.Mesh(geo, terrainMat);
  terrain.frustumCulled = false;
  scene.add(terrain);
  meshes.terrain = terrain;

  const n = TREES.length / 6;
  const pine = pineGeometry();
  const info = new Float32Array(n * 3);
  const trees = new THREE.InstancedMesh(pine, treeMat, n);
  const m = new THREE.Matrix4(), qt = new THREE.Quaternion(), sc = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
  for (let t = 0; t < n; t++) {
    const k = t * 6, s = TREES[k + 3] * 22;
    p.set(TREES[k], TREES[k + 1], TREES[k + 2]);
    qt.setFromAxisAngle(up, TREES[k + 4]);
    sc.set(s * (0.85 + TREES[k + 5] * 0.3), s, s * (0.85 + TREES[k + 5] * 0.3));
    trees.setMatrixAt(t, m.compose(p, qt, sc));
    info[t * 3] = ((p.x - X0) / dx + 0.5) / nx; info[t * 3 + 1] = ((p.z - Z0) / dz + 0.5) / nz; info[t * 3 + 2] = TREES[k + 5];
  }
  pine.setAttribute("aInfo", new THREE.InstancedBufferAttribute(info, 3));
  trees.frustumCulled = false;
  scene.add(trees);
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
if (!reduce) fx.add(snow);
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
const worker = new Worker(new URL("./terrain-worker.js", import.meta.url));
let built = false;
worker.onmessage = (e) => {
  build(e.data); built = true;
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
worker.postMessage({ ...W, sunA: sunA.toArray(), sunB: sunB.toArray(), treeCount: small ? 700 : 1600, seed: 20261217 });
resize();
