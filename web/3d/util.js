// Small helpers shared by the 3D modules.
import * as THREE from "three";
import { mergeGeometries } from "../vendor/jsm/utils/BufferGeometryUtils.js";

export const isShelf = (c) => c >= "A" && c <= "Z";
export const isDock = (c) => c >= "1" && c <= "9";
// Deterministic noise, so the scene looks the same on every load.
export const hash = (x, y) => { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); };
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
// Frame-rate independent smoothing factor: the fraction of the gap to close this frame.
export const damp = (dt, tau) => 1 - Math.exp(-dt / Math.max(1e-3, tau));

// Overlay objects (routes, rings, highlights, glows) live on this layer: the ambient-occlusion pass
// leaves it out so they never get dark halos.
export const OVERLAY = 1;
// Objects drawn into the selection mask for the outline.
export const SELECT = 3;

export function onOverlay(o) { o.traverse((c) => { c.layers.set(OVERLAY); }); return o; }

export function dispose(obj) {
  obj.traverse((o) => {
    if (o.geometry && !o.geometry.userData.shared) o.geometry.dispose();
    for (const m of [].concat(o.material || [])) {
      if (m.userData && m.userData.shared) continue;
      for (const t of [m.map, m.emissiveMap, m.roughnessMap, m.normalMap]) if (t && !t.userData.shared) t.dispose();
      m.dispose();
    }
  });
  obj.clear();
}

// Merge geometries that may have different attribute sets (keeps position/normal/uv only).
export function merge(parts) {
  const clean = parts.map((g) => {
    let x = g.index ? g.toNonIndexed() : g;
    if (x !== g) g.dispose();
    for (const k of Object.keys(x.attributes)) if (!["position", "normal", "uv"].includes(k)) x.deleteAttribute(k);
    if (!x.attributes.uv) x.setAttribute("uv", new THREE.Float32BufferAttribute(new Float32Array(x.attributes.position.count * 2), 2));
    if (!x.attributes.normal) x.computeVertexNormals();
    return x;
  });
  const out = mergeGeometries(clean, false);
  for (const g of clean) g.dispose();
  return out;
}

// A soft round shadow texture (for contact shadows under forklifts, trucks and crates).
let _blob = null;
export function blobTexture() {
  if (_blob) return _blob;
  const c = document.createElement("canvas"); c.width = c.height = 128;
  const g = c.getContext("2d"), r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  r.addColorStop(0, "rgba(0,0,0,0.85)"); r.addColorStop(0.45, "rgba(0,0,0,0.45)"); r.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = r; g.fillRect(0, 0, 128, 128);
  _blob = new THREE.CanvasTexture(c); _blob.userData.shared = true;
  return _blob;
}
// Soft additive glow (for beacons, halos and light pools).
let _glow = null;
export function glowTexture() {
  if (_glow) return _glow;
  const c = document.createElement("canvas"); c.width = c.height = 128;
  const g = c.getContext("2d"), r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  r.addColorStop(0, "rgba(255,255,255,1)"); r.addColorStop(0.25, "rgba(255,255,255,0.55)"); r.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = r; g.fillRect(0, 0, 128, 128);
  _glow = new THREE.CanvasTexture(c); _glow.userData.shared = true;
  return _glow;
}

export function roundRect(g, x, y, w, h, r) { g.beginPath(); g.roundRect(x, y, w, h, r); }
