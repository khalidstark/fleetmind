// Textures made in code: no downloaded image files. Everything here is deterministic, so the scene
// looks the same on every load, and small (the largest is 512 x 512).
import * as THREE from "three";
import { hash } from "./util.js";

const shared = (t) => { t.userData.shared = true; return t; };

// Periodic value noise on a P x P lattice, smoothly interpolated, wrapping at the edges so the
// texture tiles without a seam.
function lattice(P, seed) {
  const a = new Float32Array(P * P);
  for (let i = 0; i < a.length; i++) a[i] = hash(i * 0.731 + seed * 17.3, seed * 3.1 + i * 0.137);
  return (u, v) => {                                   // u, v in lattice units
    const x0 = Math.floor(u), y0 = Math.floor(v), fx = u - x0, fy = v - y0;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const X0 = ((x0 % P) + P) % P, Y0 = ((y0 % P) + P) % P, X1 = (X0 + 1) % P, Y1 = (Y0 + 1) % P;
    const a0 = a[Y0 * P + X0] + (a[Y0 * P + X1] - a[Y0 * P + X0]) * sx;
    const a1 = a[Y1 * P + X0] + (a[Y1 * P + X1] - a[Y1 * P + X0]) * sx;
    return a0 + (a1 - a0) * sy;
  };
}
// Fractal noise in [0, 1] that tiles over the square [0, 1).
export function tileNoise(seed, octaves = [[4, 0.5], [8, 0.25], [16, 0.13], [32, 0.07], [64, 0.05]]) {
  const fs = octaves.map(([p], i) => lattice(p, seed + i * 7));
  const tot = octaves.reduce((s, [, a]) => s + a, 0);
  return (u, v) => { let s = 0; octaves.forEach(([p, a], i) => { s += fs[i](u * p, v * p) * a; }); return s / tot; };
}

// Concrete grain, two channels: R is fine aggregate and trowel texture (used for colour), G a
// softer cloud (used for the polish: where the slab is smoother it reflects more).
let _detail = null;
export function concreteDetail(renderer) {
  if (_detail) return _detail;
  const N = 512, d = new Uint8Array(N * N * 4);
  const grain = tileNoise(11, [[16, 0.35], [32, 0.3], [64, 0.2], [128, 0.15]]);
  const cloud = tileNoise(29, [[4, 0.55], [8, 0.3], [16, 0.15]]);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const u = x / N, v = y / N, i = (y * N + x) * 4;
    let g = grain(u, v);
    const r = hash(x * 1.31, y * 2.17);                // aggregate: a few lighter and darker grains
    if (r > 0.985) g += 0.18; else if (r < 0.012) g -= 0.2;
    d[i] = Math.max(0, Math.min(255, Math.round(g * 255)));
    d[i + 1] = Math.round(cloud(u, v) * 255);
    d[i + 2] = 128; d[i + 3] = 255;
  }
  const t = new THREE.DataTexture(d, N, N, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true; t.anisotropy = renderer ? Math.min(8, renderer.capabilities.getMaxAnisotropy()) : 4;
  t.needsUpdate = true;
  return (_detail = shared(t));
}

// Adds concrete grain to a standard material in world space, so it never repeats visibly: three
// samplings at unrelated scales and angles. Mipmapping fades it out with distance on its own, so an
// overview stays calm and the grain appears as the camera comes close.
// size: the extent of the mesh's uv 0..1 in scene units; amt: colour strength; rough: polish spread.
export function patchConcrete(mat, detail, size, { amt = 0.16, rough = 0.18, scale = 1 } = {}) {
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uDetail = { value: detail };
    sh.uniforms.uSize = { value: new THREE.Vector2(size[0], size[1]) };
    sh.uniforms.uAmt = { value: amt }; sh.uniforms.uRough = { value: rough }; sh.uniforms.uScale = { value: scale };
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform sampler2D uDetail; uniform vec2 uSize; uniform float uAmt, uRough, uScale;")
      .replace("#include <map_fragment>", `#include <map_fragment>
        vec2 fq = vMapUv * uSize * uScale;
        float g1 = texture2D(uDetail, fq * 0.41).r;
        float g2 = texture2D(uDetail, mat2(0.8, -0.6, 0.6, 0.8) * fq * 0.157 + 0.37).r;
        float g3 = texture2D(uDetail, mat2(0.28, 0.96, -0.96, 0.28) * fq * 1.73 + 0.11).r;
        float pol = texture2D(uDetail, mat2(0.6, 0.8, -0.8, 0.6) * fq * 0.093).g;
        diffuseColor.rgb *= 1.0 + ((g1 - 0.5) * 0.5 + (g2 - 0.5) * 0.7 + (g3 - 0.5) * 0.45) * uAmt;`)
      .replace("#include <roughnessmap_fragment>", `#include <roughnessmap_fragment>
        roughnessFactor = clamp(roughnessFactor + (pol - 0.5) * uRough * 2.0 + (g3 - 0.5) * uRough * 0.5, 0.08, 1.0);`);
  };
  mat.customProgramCacheKey = () => "concrete";
  return mat;
}

// A tangent-space normal map from a 1D height profile across u (ribs, grooves), tiling.
function profileNormal(N, height, strength = 1) {
  const d = new Uint8Array(N * 4);
  for (let x = 0; x < N; x++) {
    const dh = (height((x + 1) / N) - height((x - 1 + N) / N)) * N / 2 * strength;
    const l = Math.hypot(dh, 1), i = x * 4;
    d[i] = Math.round((-dh / l * 0.5 + 0.5) * 255); d[i + 1] = 128; d[i + 2] = Math.round((1 / l * 0.5 + 0.5) * 255); d[i + 3] = 255;
  }
  const t = new THREE.DataTexture(d, N, 1, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true; t.needsUpdate = true;
  return t;
}
// Trapezoid profile of a steel cladding sheet: one rib per repeat.
let _ribs = null;
export function ribNormal() {
  if (_ribs) return _ribs;
  const trap = (u) => { const p = u % 1; return p < 0.18 ? 0 : p < 0.26 ? (p - 0.18) / 0.08 : p < 0.44 ? 1 : p < 0.52 ? 1 - (p - 0.44) / 0.08 : 0; };
  return (_ribs = shared(profileNormal(128, (u) => trap(u) * 0.06, 1)));
}
// A V-groove at the start of each repeat: joints between precast panels or liner panels.
let _groove = null;
export function grooveNormal() {
  if (_groove) return _groove;
  const g = (u) => { const p = u % 1, d = Math.min(p, 1 - p); return d < 0.012 ? -(0.012 - d) : 0; };
  return (_groove = shared(profileNormal(512, g, 1.2)));
}

// Canvas texture helper: draws once, repeats.
function canvasTex(w, h, draw, { repeat = true, srgb = true } = {}) {
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  draw(c.getContext("2d"), w, h);
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return shared(t);
}

// Precast concrete panel face, one panel per repeat in u (a vertical joint at the edge), with the
// soft mottling of cast concrete and a few blowholes. Multiplied by the material colour.
const _tex = {};
export function precastTexture() {
  return (_tex.precast ||= canvasTex(256, 128, (g, w, h) => {
    g.fillStyle = "#ffffff"; g.fillRect(0, 0, w, h);
    const n = tileNoise(5, [[3, 0.5], [6, 0.3], [12, 0.2]]);
    const img = g.getImageData(0, 0, w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const v = 238 + (n(x / w, y / h) - 0.5) * 34 + (hash(x, y) - 0.5) * 6, i = (y * w + x) * 4;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    }
    g.putImageData(img, 0, 0);
    for (let i = 0; i < 40; i++) { g.fillStyle = "rgba(60,62,66,.25)"; g.fillRect(hash(i, 3) * w, hash(5, i) * h, 1.3, 1.3); }
    g.fillStyle = "rgba(40,42,46,.55)"; g.fillRect(0, 0, 2, h);                         // panel joint
    g.fillStyle = "rgba(255,255,255,.4)"; g.fillRect(2, 0, 1, h);
  }));
}
// Inside liner of the cladding: horizontal panels about 1 m high, one joint per repeat in v.
export function linerTexture() {
  return (_tex.liner ||= canvasTex(64, 128, (g, w, h) => {
    const gr = g.createLinearGradient(0, 0, 0, h); gr.addColorStop(0, "#f6f6f6"); gr.addColorStop(1, "#ffffff");
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
    g.fillStyle = "rgba(40,44,50,.32)"; g.fillRect(0, h - 2, w, 2);
    g.fillStyle = "rgba(255,255,255,.7)"; g.fillRect(0, 0, w, 1);
  }));
}
// The cut top of the wall: the two steel skins of the insulated panel and the core between them.
// u runs along the wall, v across its thickness (0 inside face, 1 outside face).
export function cutTexture() {
  return (_tex.cut ||= canvasTex(8, 64, (g, w, h) => {
    g.fillStyle = "#ffffff"; g.fillRect(0, 0, w, h);
    g.fillStyle = "#5a5e63"; g.fillRect(0, 0, w, 5); g.fillRect(0, h - 5, w, 5);
    g.fillStyle = "rgba(0,0,0,.06)"; g.fillRect(0, 5, w, 3); g.fillRect(0, h - 8, w, 3);
  }));
}
// Steel chequer plate for dock thresholds.
export function treadTexture() {
  return (_tex.tread ||= canvasTex(64, 64, (g, w, h) => {
    g.fillStyle = "#ffffff"; g.fillRect(0, 0, w, h);
    g.strokeStyle = "rgba(60,64,70,.35)"; g.lineWidth = 3; g.lineCap = "round";
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
      const cx = x * 16 + 8 + (y % 2) * 8, cy = y * 16 + 8, a = (x + y) % 2 ? 1 : -1;
      g.beginPath(); g.moveTo(cx - 4, cy - 4 * a); g.lineTo(cx + 4, cy + 4 * a); g.stroke();
    }
  }));
}

// Loads in the racks, as single boxes with their detail painted on (12 triangles each instead of a
// few hundred: the racks on a large site hold thousands of them). White, tinted per instance.
// Each texture is an atlas: the left half for the four sides, the right half for top and bottom.
let _ab = null;
export function atlasBox() {
  if (_ab) return _ab;
  const g = new THREE.BoxGeometry(1, 1, 1), uv = g.attributes.uv;
  for (let f = 0; f < 6; f++) for (let k = 0; k < 4; k++) {
    const i = f * 4 + k, top = f === 2 || f === 3;
    uv.setX(i, uv.getX(i) * 0.5 + (top ? 0.5 : 0));
  }
  g.userData.shared = true;
  return (_ab = g);
}
const atlas = (key, draw) => (_tex[key] ||= canvasTex(256, 128, (g) => {
  g.fillStyle = "#ffffff"; g.fillRect(0, 0, 256, 128);
  g.save(); g.beginPath(); g.rect(0, 0, 128, 128); g.clip(); draw(g, "side"); g.restore();
  g.save(); g.translate(128, 0); g.beginPath(); g.rect(0, 0, 128, 128); g.clip(); draw(g, "top"); g.restore();
}, { repeat: false }));

export function palletTexture() {
  return atlas("pallet", (g, f) => {
    if (f === "side") {
      g.fillStyle = "rgba(0,0,0,.18)"; g.fillRect(0, 0, 128, 22); g.fillRect(0, 106, 128, 22);         // deck boards
      g.fillStyle = "#26221d"; g.fillRect(14, 40, 38, 52); g.fillRect(76, 40, 38, 52);                 // fork pockets
    } else {
      g.fillStyle = "rgba(0,0,0,.22)"; for (let x = 0; x < 128; x += 26) g.fillRect(x + 20, 0, 6, 128);  // gaps between boards
    }
  });
}
export function cartonTexture() {
  return atlas("carton", (g, f) => {
    for (const [x, y] of [[0, 0], [64, 0], [0, 64], [64, 64]]) {
      const gr = g.createLinearGradient(x, y, x, y + 64); gr.addColorStop(0, "rgba(255,255,255,.12)"); gr.addColorStop(1, "rgba(0,0,0,.07)");
      g.fillStyle = gr; g.fillRect(x, y, 64, 64);
      g.fillStyle = "rgba(255,255,255,.22)";
      if (f === "top") g.fillRect(x + 26, y, 12, 64); else g.fillRect(x + 26, y, 12, 14);              // tape over the top, down the face
    }
    g.fillStyle = "rgba(40,30,20,.5)"; g.fillRect(63, 0, 2, 128); g.fillRect(0, 63, 128, 2);           // seams between cartons
    g.fillStyle = "rgba(40,30,20,.3)"; g.fillRect(0, 0, 128, 1); g.fillRect(0, 0, 1, 128);
  });
}
export function wrapTexture() {
  return atlas("wrap", (g, f) => {
    if (f === "top") { g.fillStyle = "rgba(90,96,104,.08)"; g.fillRect(10, 10, 108, 108); return; }
    for (let i = 0; i < 9; i++) { const y = hash(i, 2) * 128; g.fillStyle = i % 2 ? "rgba(255,255,255,.35)" : "rgba(90,96,104,.08)"; g.fillRect(0, y, 128, 2 + hash(i, 7) * 5); }
    g.fillStyle = "rgba(90,96,104,.12)"; g.fillRect(0, 118, 128, 10);
  });
}
export function toteTexture() {
  return atlas("tote", (g, f) => {
    if (f === "top") { g.fillStyle = "rgba(0,0,0,.35)"; g.fillRect(8, 8, 112, 112); g.fillStyle = "rgba(255,255,255,.15)"; g.fillRect(8, 8, 112, 4); return; }
    for (let k = 0; k < 3; k++) {
      const y = Math.round(k * 128 / 3);
      g.fillStyle = "rgba(0,0,0,.35)"; g.fillRect(0, y, 128, 2);
      g.fillStyle = "rgba(255,255,255,.25)"; g.fillRect(0, y + 2, 128, 4);
      g.fillStyle = "rgba(0,0,0,.12)"; for (let x = 6; x < 128; x += 12) g.fillRect(x, y + 10, 3, 26);   // ribs
    }
  });
}
