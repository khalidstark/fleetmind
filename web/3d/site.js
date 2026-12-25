// The building shell, drawn to look like a real, used site: a power-floated concrete slab with saw-cut
// joints, wear and tyre marks where forklifts actually drive, and painted markings that have been
// driven over; precast and clad walls cut open at the top; a dock-high slab with a truck apron outside.
// All decoration: nothing here blocks a route or stands for data the simulation does not have.
import * as THREE from "three";
import { isShelf, isDock, hash, merge, clamp } from "./util.js";
import { concreteDetail, patchConcrete, precastTexture, linerTexture, cutTexture, ribNormal, grooveNormal } from "./textures.js";

// Sizes in grid squares (one square is about 3.0 x 2.5 m).
export const WALL_H = 0.95;     // where the cutaway cuts the walls
export const WT = 0.14;         // wall thickness: precast base course and insulated cladding, about 0.38 m
export const YD = 0.44;         // dock height: the slab stands 1.2 m above the yard, level with a trailer bed
export const BH = 0.4;          // top of the precast base course, about 1.1 m above the floor
export const DH = 0.86;         // clear height of a dock door
const JOINT = 2;                // slab joints every two squares: panels of about 6 x 5 m

const FONT = '"Helvetica Neue",Helvetica,Arial,"Liberation Sans",sans-serif';

// ------------------------------------------------------------------ traffic
// Where forklifts really drive: shortest paths from every dock door and charger to every rack face,
// counted per square. Wear, tyre marks and scuffed paint follow these paths.
export function traffic(W) {
  const { w, h } = W.L, free = (x, y) => x > 0 && y > 0 && x < w - 1 && y < h - 1 && W.free(x, y);
  const heat = new Float32Array(w * h), sources = [], targets = [];
  for (const d of W.v.docks) for (const [x, y] of d.cells) for (const [dx, dy] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
    if (free(x + dx, y + dy)) sources.push({ x: x + dx, y: y + dy, dock: true, dir: [dx, dy] });
  }
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    if (W.ch(x, y) === "c") sources.push({ x, y, dock: false });
    if (free(x, y) && (W.shelfAt(x + 1, y) || W.shelfAt(x - 1, y) || W.shelfAt(x, y + 1) || W.shelfAt(x, y - 1))) targets.push([x, y]);
  }
  const paths = [], prev = new Int32Array(w * h), q = new Int32Array(w * h);
  const per = Math.max(12, Math.floor(1400 / Math.max(1, sources.length)));
  sources.forEach((s, si) => {
    prev.fill(-1); let head = 0, tail = 0; const s0 = s.y * w + s.x; prev[s0] = s0; q[tail++] = s0;
    while (head < tail) {
      const c = q[head++], cx = c % w, cy = (c / w) | 0;
      const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      const k = Math.floor(hash(c * 0.37 + si, si * 1.7) * 4);           // vary the order: ties spread over lanes
      for (let j = 0; j < 4; j++) {
        const [dx, dy] = dirs[(j + k) % 4], nx = cx + dx, ny = cy + dy, n = ny * w + nx;
        if (!free(nx, ny) || prev[n] >= 0) continue;
        prev[n] = c; q[tail++] = n;
      }
    }
    const step = Math.max(1, Math.floor(targets.length / per));
    for (let t = si % step; t < targets.length; t += step) {
      const [tx, ty] = targets[t]; let c = ty * w + tx;
      if (prev[c] < 0) continue;
      const p = [];
      while (c !== s0) { p.push(c); heat[c] += 1; c = prev[c]; }
      p.push(s0); heat[s0] += 1;
      paths.push({ cells: p.reverse().map((c) => [c % w, (c / w) | 0]), dock: s.dock, dir: s.dir });
    }
  });
  let mx = 0; for (const v of heat) mx = Math.max(mx, v);
  for (let i = 0; i < heat.length; i++) heat[i] = mx ? Math.sqrt(heat[i] / mx) : 0;
  // keep a spread sample of paths for tyre marks
  const keep = Math.min(paths.length, 260), out = [];
  for (let i = 0; i < keep; i++) out.push(paths[Math.floor((i / keep) * paths.length + hash(i, 4.4) * (paths.length / keep)) % paths.length]);
  return { heat, paths: out, sources, targets };
}

// Rounded polyline through square centres (turns with a forklift's radius), then offset sideways.
function smoothPath(cells, jitter, r = 0.42) {
  const p = cells.map(([x, y]) => [x + 0.5 + jitter[0], y + 0.5 + jitter[1]]);
  const out = [p[0]];
  for (let i = 1; i < p.length - 1; i++) {
    const [ax, ay] = p[i - 1], [bx, by] = p[i], [cx, cy] = p[i + 1];
    const d1 = [bx - ax, by - ay], d2 = [cx - bx, cy - by];
    if (d1[0] * d2[1] - d1[1] * d2[0] === 0) { out.push(p[i]); continue; }
    const l1 = Math.hypot(...d1), l2 = Math.hypot(...d2), rr = Math.min(r, l1 / 2, l2 / 2);
    const s = [bx - d1[0] / l1 * rr, by - d1[1] / l1 * rr], e = [bx + d2[0] / l2 * rr, by + d2[1] / l2 * rr];
    for (let k = 0; k <= 6; k++) { const t = k / 6, u = 1 - t; out.push([u * u * s[0] + 2 * u * t * bx + t * t * e[0], u * u * s[1] + 2 * u * t * by + t * t * e[1]]); }
  }
  out.push(p[p.length - 1]);
  return out;
}
function offsetPath(p, d) {
  return p.map((pt, i) => {
    const a = p[Math.max(0, i - 1)], b = p[Math.min(p.length - 1, i + 1)];
    const tx = b[0] - a[0], ty = b[1] - a[1], l = Math.hypot(tx, ty) || 1;
    return [pt[0] - ty / l * d, pt[1] + tx / l * d];
  });
}
function strokePath(g, p, T) { g.beginPath(); p.forEach(([x, y], i) => (i ? g.lineTo(x * T, y * T) : g.moveTo(x * T, y * T))); g.stroke(); }

// ------------------------------------------------------------------ floor
// Returns the colour map, a roughness map (the polish) and, in the dark theme, a glow map of the paint.
export function drawFloor(W, { paint, after }) {
  const { w, h } = W.L, th = W.v.theme, dark = th.name === "dark", iw = w - 2, ih = h - 2;
  const T = clamp(Math.floor(4096 / Math.max(iw, ih)), 32, 112), R = Math.max(8, T >> 2);
  const mk = (s = T) => { const c = document.createElement("canvas"); c.width = iw * s; c.height = ih * s; const g = c.getContext("2d"); g.translate(-s, -s); return [c, g]; };
  const [cv, c] = mk(), [rcv, r] = mk(R);
  const traf = traffic(W); W.traffic = traf;
  const dirt = dark ? "0,0,0" : "38,40,44", light = "255,255,255";

  // the slab: one tone per pour, soft clouds, power-float swirls
  c.fillStyle = th.floor; c.fillRect(T, T, iw * T, ih * T);
  r.fillStyle = grey(th.floorRough); r.fillRect(R, R, iw * R, ih * R);
  for (let y = 1; y < h - 1; y += JOINT) for (let x = 1; x < w - 1; x += JOINT) {
    const k = hash(x * 0.71, y * 1.37) - 0.5;
    c.fillStyle = `rgba(${k > 0 ? light : dirt},${Math.abs(k) * (dark ? 0.03 : 0.08)})`; c.fillRect(x * T, y * T, JOINT * T, JOINT * T);
    r.fillStyle = `rgba(${k > 0 ? "0,0,0" : light},${Math.abs(k) * 0.12})`; r.fillRect(x * R, y * R, JOINT * R, JOINT * R);
  }
  clouds(c, T, w, h, 3, dark ? 0.02 : 0.09, dirt, light, 7);
  clouds(r, R, w, h, 2, dark ? 0.05 : 0.12, "0,0,0", light, 13);
  for (let i = 0; i < iw * ih * 1.4; i++) {                   // trowel arcs: a lighter, smoother sheen
    const x = 1 + hash(i, 0.3) * iw, y = 1 + hash(0.7, i) * ih, rad = 0.3 + hash(i, 1.1) * 0.7, a0 = hash(i, 2.9) * 6.28, span = 0.6 + hash(i, 3.3) * 1.4;
    c.strokeStyle = `rgba(${light},${dark ? 0.012 : 0.03})`; c.lineWidth = T * (0.12 + hash(i, 4.1) * 0.25);
    c.beginPath(); c.arc(x * T, y * T, rad * T, a0, a0 + span); c.stroke();
    r.strokeStyle = "rgba(0,0,0,.06)"; r.lineWidth = R * 0.3; r.beginPath(); r.arc(x * R, y * R, rad * R, a0, a0 + span); r.stroke();
  }

  // where nothing drives: under the racks and along the walls dust settles
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    if (!W.shelfAt(x, y)) continue;
    c.fillStyle = th.rackShade; c.fillRect(x * T, y * T, T, T);
    r.fillStyle = "rgba(255,255,255,.15)"; r.fillRect(x * R, y * R, R, R);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      if (W.shelfAt(x + dx, y + dy) || W.ch(x + dx, y + dy) === "#") continue;
      edgeFade(c, x, y, dx, dy, 0.16, T, `rgba(${dirt},${dark ? 0.1 : 0.07})`);
    }
  }
  for (let x = 1; x < w - 1; x++) { edgeFade(c, x, 1, 0, -1, -0.3, T, `rgba(${dirt},${dark ? 0.14 : 0.09})`); edgeFade(c, x, h - 2, 0, 1, -0.3, T, `rgba(${dirt},${dark ? 0.14 : 0.09})`); }
  for (let y = 1; y < h - 1; y++) { edgeFade(c, 1, y, -1, 0, -0.3, T, `rgba(${dirt},${dark ? 0.14 : 0.09})`); edgeFade(c, w - 2, y, 1, 0, -0.3, T, `rgba(${dirt},${dark ? 0.14 : 0.09})`); }

  // lanes: worn and polished where the traffic is
  const hc = document.createElement("canvas"); hc.width = w; hc.height = h;
  const hg = hc.getContext("2d"), hd = hg.createImageData(w, h);
  traf.heat.forEach((v, i) => { hd.data[i * 4 + 3] = Math.round(v * 255); });
  hg.putImageData(hd, 0, 0);
  for (const [g, s, col, a] of [[c, T, dirt, dark ? 0.1 : 0.075], [r, R, "0,0,0", 0.22]]) {
    const tmp = document.createElement("canvas"); tmp.width = iw * s; tmp.height = ih * s;
    const tg = tmp.getContext("2d"); tg.filter = `blur(${s * 0.45}px)`; tg.drawImage(hc, 1, 1, iw, ih, 0, 0, iw * s, ih * s); tg.filter = "none";
    tg.globalCompositeOperation = "source-in"; tg.fillStyle = `rgba(${col},1)`; tg.fillRect(0, 0, tmp.width, tmp.height);
    g.save(); g.globalAlpha = a; g.drawImage(tmp, s, s); g.restore();
    tmp.width = 0;
  }

  // tyre marks on their own layer, so many passes darken the lane without ever going black
  const [tcv, t] = mk();
  t.lineCap = "round"; t.lineJoin = "round"; t.strokeStyle = `rgba(${dark ? "0,0,0" : "22,24,27"},${dark ? 0.03 : 0.022})`;
  const tracks = [];
  traf.paths.forEach((p, i) => {
    if (p.cells.length < 2) return;
    const sp = smoothPath(p.cells, [(hash(i, 1.9) - 0.5) * 0.3, (hash(2.3, i) - 0.5) * 0.3]);
    tracks.push(sp);
    t.lineWidth = T * (0.05 + hash(i, 6.1) * 0.03);
    for (const o of [-0.17, 0.17]) strokePath(t, offsetPath(sp, o), T);
  });
  // a forklift pivots at the rack face to pick: short arcs; and brakes in front of the dock door
  traf.targets.forEach(([x, y], i) => {
    const k = traf.heat[y * w + x]; if (hash(x, y * 3.1) > 0.25 + k) return;
    t.lineWidth = T * 0.06;
    for (let j = 0; j < 2; j++) { const a0 = hash(i, j + 0.5) * 6.28; t.beginPath(); t.arc((x + 0.5) * T, (y + 0.5) * T, T * (0.2 + 0.12 * j), a0, a0 + 0.9 + hash(j, i) * 0.8); t.stroke(); }
  });
  for (const s of traf.sources) if (s.dock) {
    t.strokeStyle = `rgba(${dark ? "0,0,0" : "22,24,27"},.09)`; t.lineWidth = T * 0.07;
    for (let j = 0; j < 5; j++) {
      const off = (hash(s.x + j, s.y) - 0.5) * 0.5, len = 0.4 + hash(j, s.x) * 0.5, [dx, dy] = s.dir;
      const cx = s.x + 0.5 + (dy ? off : 0), cy = s.y + 0.5 + (dx ? off : 0);
      for (const o of [-0.17, 0.17]) { t.beginPath(); t.moveTo((cx + (dy ? o : 0) + dx * 0.4) * T, (cy + (dx ? o : 0) + dy * 0.4) * T); t.lineTo((cx + (dy ? o : 0) - dx * len) * T, (cy + (dx ? o : 0) - dy * len) * T); t.stroke(); }
    }
  }
  c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.globalAlpha = dark ? 0.4 : 0.28; c.drawImage(tcv, 0, 0); c.restore();
  tcv.width = 0;

  // hairline cracks from joint corners, and a few saw-cut repairs
  c.lineCap = "round";
  for (let i = 0; i < iw * ih / 30; i++) {
    const atJoint = hash(i, 8.8) < 0.6;
    let x = atJoint ? 1 + JOINT * Math.floor(hash(i, 1.4) * iw / JOINT) : 1 + hash(i, 1.4) * iw;
    let y = atJoint ? 1 + JOINT * Math.floor(hash(2.2, i) * ih / JOINT) : 1 + hash(2.2, i) * ih;
    if (W.shelfAt(Math.floor(x), Math.floor(y))) continue;
    let a = hash(i, 5.5) * 6.28; const n = 6 + Math.floor(hash(i, 6.6) * 22);
    c.strokeStyle = `rgba(${dark ? "0,0,0" : "35,38,42"},${dark ? 0.4 : 0.2})`; c.lineWidth = Math.max(1, T * 0.007);
    c.beginPath(); c.moveTo(x * T, y * T);
    for (let k = 0; k < n; k++) { a += (hash(i * 3 + k, k) - 0.5) * 0.9; x += Math.cos(a) * 0.045; y += Math.sin(a) * 0.045; c.lineTo(x * T, y * T); }
    c.stroke();
  }
  for (let i = 0; i < Math.max(2, iw * ih / 110); i++) {
    const x = 1 + hash(i, 9.1) * (iw - 1), y = 1 + hash(9.7, i) * (ih - 1), pw = 0.25 + hash(i, 3.7) * 0.5, ph = 0.2 + hash(4.3, i) * 0.4;
    if (W.shelfAt(Math.floor(x), Math.floor(y)) || W.shelfAt(Math.floor(x + pw), Math.floor(y + ph))) continue;
    const k = hash(i, 2.6) > 0.5;
    c.fillStyle = `rgba(${k ? light : dirt},${dark ? 0.04 : 0.07})`; c.fillRect(x * T, y * T, pw * T, ph * T);
    c.strokeStyle = `rgba(${dirt},${dark ? 0.3 : 0.18})`; c.lineWidth = Math.max(1, T * 0.01); c.strokeRect(x * T, y * T, pw * T, ph * T);
    r.fillStyle = "rgba(255,255,255,.12)"; r.fillRect(x * R, y * R, pw * R, ph * R);
  }

  // paint on its own layer: driven over where the tyre paths cross it, chipped here and there
  const [pcv, p] = mk(), glow = th.markEmissive ? mk() : null;
  paint(p, glow ? glow[1] : null, T);
  for (const [, g] of [[pcv, p], glow].filter(Boolean)) {
    g.save(); g.globalCompositeOperation = "destination-out"; g.lineCap = "round";
    g.strokeStyle = "rgba(0,0,0,.07)";
    tracks.forEach((sp, i) => { g.lineWidth = T * (0.06 + hash(i, 6.1) * 0.03); for (const o of [-0.17, 0.17]) strokePath(g, offsetPath(sp, o), T); });
    g.fillStyle = "rgba(0,0,0,.55)";
    for (let i = 0; i < iw * ih * 14; i++) { const s = T * (0.008 + hash(i, 7.7) * 0.03); g.fillRect((1 + hash(i, 0.9) * iw) * T, (1 + hash(1.3, i) * ih) * T, s, s * (0.5 + hash(i, 2) )); }
    g.restore();
  }
  c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.drawImage(pcv, 0, 0); c.restore();
  r.save(); r.setTransform(1, 0, 0, 1, 0, 0); r.globalAlpha = 0.25; r.globalCompositeOperation = "multiply"; r.drawImage(pcv, 0, 0, rcv.width, rcv.height); r.restore();
  pcv.width = 0;
  if (after) after(c, T);

  // saw-cut joints last: the cut runs through everything, sealant dark, an arris chipped here and there
  c.strokeStyle = th.joint; c.lineWidth = Math.max(2, T * 0.028); c.beginPath();
  for (let x = 1 + JOINT; x < w - 1; x += JOINT) { c.moveTo(x * T, T); c.lineTo(x * T, (h - 1) * T); }
  for (let y = 1 + JOINT; y < h - 1; y += JOINT) { c.moveTo(T, y * T); c.lineTo((w - 1) * T, y * T); }
  c.stroke();
  c.fillStyle = `rgba(${light},${dark ? 0.04 : 0.22})`;
  for (let i = 0; i < iw * ih * 1.5; i++) {
    const vert = hash(i, 0.2) > 0.5, k = 1 + JOINT * (1 + Math.floor(hash(i, 3.9) * ((vert ? iw : ih) / JOINT - 1))), s = 1 + hash(i, 1.7) * (vert ? ih : iw);
    if (vert) c.fillRect(k * T + T * 0.01, s * T, T * 0.012, T * (0.05 + hash(i, 5) * 0.2)); else c.fillRect(s * T, k * T + T * 0.01, T * (0.05 + hash(i, 5) * 0.2), T * 0.012);
  }

  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = W.v.renderer.capabilities.getMaxAnisotropy();
  const rough = new THREE.CanvasTexture(rcv); rough.anisotropy = 4;
  let etex = null;
  if (glow) { etex = new THREE.CanvasTexture(glow[0]); etex.colorSpace = THREE.SRGBColorSpace; etex.anisotropy = tex.anisotropy; }
  return { tex, rough, etex, size: [iw, ih] };
}

const grey = (v) => { const k = Math.round(clamp(v, 0, 1) * 255); return `rgb(${k},${k},${k})`; };

// Soft clouds of lighter and darker concrete: value noise at a few squares' scale, blurred up.
function clouds(g, S, w, h, perCell, amt, dk, lt, seed) {
  const cw = (w - 2) * perCell, chh = (h - 2) * perCell, cc = document.createElement("canvas"); cc.width = cw; cc.height = chh;
  const cg = cc.getContext("2d"), img = cg.createImageData(cw, chh);
  for (let y = 0; y < chh; y++) for (let x = 0; x < cw; x++) {
    const v = (hash(x * 0.93 + seed, y * 1.07) + hash(Math.floor(x / 3) + seed, Math.floor(y / 3) * 1.3) + hash(Math.floor(x / 7) * 2.1, Math.floor(y / 7) + seed)) / 3 - 0.5;
    const i = (y * cw + x) * 4, k = v > 0 ? 255 : 0;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = k; img.data[i + 3] = Math.min(255, Math.abs(v) * 2 * 255);
  }
  cg.putImageData(img, 0, 0);
  g.save(); g.globalAlpha = amt; g.filter = `blur(${S / perCell * 0.8}px)`; g.imageSmoothingQuality = "high";
  g.drawImage(cc, S, S, (w - 2) * S, (h - 2) * S); g.restore();
  cc.width = 0;
}
// A strip of dirt along one edge of a square, fading away from it. d > 0 fades outward from the
// square's edge; d < 0 lies inside the square along that edge (along walls).
function edgeFade(g, x, y, dx, dy, d, T, col) {
  const a = Math.abs(d), inside = d < 0;
  let x0, y0, x1, y1;
  if (dx) { const ex = dx > 0 ? x + 1 : x; x0 = inside ? ex : ex; x1 = inside ? ex - dx * a : ex + dx * a; y0 = y; y1 = y + 1; }
  else { const ey = dy > 0 ? y + 1 : y; y0 = ey; y1 = inside ? ey - dy * a : ey + dy * a; x0 = x; x1 = x + 1; }
  const gr = dx ? g.createLinearGradient(x0 * T, 0, x1 * T, 0) : g.createLinearGradient(0, y0 * T, 0, y1 * T);
  gr.addColorStop(0, col); gr.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = gr; g.fillRect(Math.min(x0, x1) * T, Math.min(y0, y1) * T, Math.abs(x1 - x0) * T || T, Math.abs(y1 - y0) * T || T);
}

// ------------------------------------------------------------------ yard
// The truck apron outside: concrete in front of the docks and as a path round the building, asphalt
// beyond, a trench drain across the apron, gullies under the downpipes, tyre tracks out of each bay;
// the whole yard fades out into the page.
export function buildYard(W, group, downpipes) {
  const v = W.v, th = v.theme, dark = th.name === "dark", { w, h } = W.L, L = v.trailerL;
  const M = Math.max(9, L + 6), X0 = -M, Z0 = -M, yw = w + 2 * M, yh = h + 2 * M;
  const S = clamp(Math.floor(2400 / Math.max(yw, yh)), 12, 40);
  const cv = document.createElement("canvas"); cv.width = yw * S; cv.height = yh * S;
  const g = cv.getContext("2d"); g.translate(-X0 * S, -Z0 * S);
  const P = (x) => x * S, dirt = dark ? "0,0,0" : "30,32,36";
  g.fillStyle = th.asphalt; g.fillRect(P(X0), P(Z0), P(yw), P(yh));
  for (let i = 0; i < yw * yh * 0.3; i++) {                      // asphalt patches and fines
    const x = X0 + hash(i, 1.3) * yw, z = Z0 + hash(2.7, i) * yh, r = 0.3 + hash(i, 3.9) * 0.9, k = hash(i, 4.4) > 0.5;
    const gr = g.createRadialGradient(P(x), P(z), 0, P(x), P(z), P(r)); gr.addColorStop(0, `rgba(${k ? "255,255,255" : dirt},${dark ? 0.025 : 0.035})`); gr.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = gr; g.fillRect(P(x - r), P(z - r), P(2 * r), P(2 * r));
  }
  // apron: deep concrete in front of each dock wall, a narrower path along the other walls
  const sides = new Set(v.docks.map((d) => d.side)), A = L + 2.4, path = 0.75;
  const ap = { t: sides.has("t") ? A : path, b: sides.has("b") ? A : path, l: sides.has("l") ? A : path, r: sides.has("r") ? A : path };
  const ax0 = 1 - WT - ap.l, az0 = 1 - WT - ap.t, ax1 = w - 1 + WT + ap.r, az1 = h - 1 + WT + ap.b;
  g.fillStyle = th.apron; g.fillRect(P(ax0), P(az0), P(ax1 - ax0), P(az1 - az0));
  for (let z = az0; z < az1; z += 2) for (let x = ax0; x < ax1; x += 2) {
    const k = hash(x * 0.9, z * 1.3) - 0.5;
    g.fillStyle = `rgba(${k > 0 ? "255,255,255" : dirt},${Math.abs(k) * 0.06})`; g.fillRect(P(x), P(z), P(Math.min(2, ax1 - x)), P(Math.min(2, az1 - z)));
  }
  g.save(); g.globalAlpha = 0.6; g.strokeStyle = th.joint; g.lineWidth = Math.max(1, S * 0.03); g.beginPath();
  for (let x = 1 - WT; x > ax0; x -= 2) { g.moveTo(P(x), P(az0)); g.lineTo(P(x), P(az1)); }
  for (let x = 1 - WT + 2; x < ax1; x += 2) { g.moveTo(P(x), P(az0)); g.lineTo(P(x), P(az1)); }
  for (let z = 1 - WT; z > az0; z -= 2) { g.moveTo(P(ax0), P(z)); g.lineTo(P(ax1), P(z)); }
  for (let z = 1 - WT + 2; z < az1; z += 2) { g.moveTo(P(ax0), P(z)); g.lineTo(P(ax1), P(z)); }
  g.stroke(); g.restore();
  g.strokeStyle = `rgba(${dirt},${dark ? 0.5 : 0.28})`; g.lineWidth = Math.max(1, S * 0.05); g.strokeRect(P(ax0), P(az0), P(ax1 - ax0), P(az1 - az0));

  // trench drain across the dock apron, beyond the trailer ends
  const drain = (x0, z0, x1, z1) => {
    g.fillStyle = th.drain; g.fillRect(P(Math.min(x0, x1)), P(Math.min(z0, z1)), P(Math.abs(x1 - x0)) || 2, P(Math.abs(z1 - z0)) || 2);
    g.strokeStyle = `rgba(${dark ? "255,255,255,.08" : "255,255,255,.35"})`; g.lineWidth = Math.max(1, S * 0.015);
    const along = Math.abs(x1 - x0) > Math.abs(z1 - z0), n = Math.floor((along ? Math.abs(x1 - x0) : Math.abs(z1 - z0)) / 0.06);
    g.beginPath();
    for (let i = 0; i < n; i++) { const t = i * 0.06; if (along) { g.moveTo(P(Math.min(x0, x1) + t), P(Math.min(z0, z1))); g.lineTo(P(Math.min(x0, x1) + t), P(Math.max(z0, z1))); } else { g.moveTo(P(Math.min(x0, x1)), P(Math.min(z0, z1) + t)); g.lineTo(P(Math.max(x0, x1)), P(Math.min(z0, z1) + t)); } }
    g.stroke();
  };
  const dd = L + 1.3, dw = 0.1;
  if (sides.has("b")) drain(ax0 + 0.5, h - 1 + WT + dd, ax1 - 0.5, h - 1 + WT + dd + dw);
  if (sides.has("t")) drain(ax0 + 0.5, 1 - WT - dd - dw, ax1 - 0.5, 1 - WT - dd);
  if (sides.has("r")) drain(w - 1 + WT + dd, az0 + 0.5, w - 1 + WT + dd + dw, az1 - 0.5);
  if (sides.has("l")) drain(1 - WT - dd - dw, az0 + 0.5, 1 - WT - dd, az1 - 0.5);

  // each bay: painted guide lines either side of the trailer, tyre tracks out to the road, an oil stain
  for (const d of v.docks) {
    const xs = d.cells.map((p) => p[0]), ys = d.cells.map((p) => p[1]);
    const vert = d.side === "b" || d.side === "t", o = { b: 1, t: -1, r: 1, l: -1 }[d.side];
    const a0 = vert ? Math.min(...xs) : Math.min(...ys), a1 = (vert ? Math.max(...xs) : Math.max(...ys)) + 1, mid = (a0 + a1) / 2;
    const wall = { b: h - 1 + WT, t: 1 - WT, r: w - 1 + WT, l: 1 - WT }[d.side];
    const rect = (a, b, s, e, fill) => { g.fillStyle = fill; const lo = Math.min(s, e), hi = Math.max(s, e); if (vert) g.fillRect(P(a), P(lo), P(b - a), P(hi - lo)); else g.fillRect(P(lo), P(a), P(hi - lo), P(b - a)); };
    for (const a of [a0 - 0.14, a1 + 0.06]) rect(a, a + 0.08, wall + o * 0.3, wall + o * (L + 1.0), th.bay);
    g.save(); g.lineCap = "round"; g.strokeStyle = `rgba(${dirt},${dark ? 0.035 : 0.022})`;
    for (let k = 0; k < 4; k++) for (const s of [-0.34, -0.22, 0.22, 0.34]) {
      const off = mid + s + (hash(k, a0) - 0.5) * 0.12, sw = (hash(a0, k) - 0.5) * 3;
      g.lineWidth = S * 0.08; g.beginPath();
      const p0 = wall + o * 0.5, p1 = wall + o * (L + 2.2), p2 = wall + o * (M + L);
      if (vert) { g.moveTo(P(off), P(p0)); g.lineTo(P(off), P(p1)); g.quadraticCurveTo(P(off), P(p2), P(off + sw), P(p2)); }
      else { g.moveTo(P(p0), P(off)); g.lineTo(P(p1), P(off)); g.quadraticCurveTo(P(p2), P(off), P(p2), P(off + sw)); }
      g.stroke();
    }
    g.restore();
    const oz = wall + o * (L + 0.7), gr = g.createRadialGradient(vert ? P(mid) : P(oz), vert ? P(oz) : P(mid), 0, vert ? P(mid) : P(oz), vert ? P(oz) : P(mid), P(0.45));
    gr.addColorStop(0, `rgba(${dirt},${dark ? 0.18 : 0.1})`); gr.addColorStop(1, "rgba(0,0,0,0)"); g.fillStyle = gr; g.fillRect(P((vert ? mid : oz) - 0.5), P((vert ? oz : mid) - 0.5), P(1), P(1));
  }
  for (const [x, z] of downpipes) {                                       // gully under each downpipe
    g.fillStyle = th.drain; g.fillRect(P(x - 0.07), P(z - 0.07), P(0.14), P(0.14));
    g.strokeStyle = "rgba(255,255,255,.18)"; g.lineWidth = 1; g.strokeRect(P(x - 0.07), P(z - 0.07), P(0.14), P(0.14));
  }
  // fade to the page: keep the apron and a margin, feather beyond
  g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = "destination-in";
  const fx0 = (ax0 - X0 - 1.5) * S, fz0 = (az0 - Z0 - 1.5) * S, fx1 = (ax1 - X0 + 1.5) * S, fz1 = (az1 - Z0 + 1.5) * S, f = 3.2 * S;
  g.filter = `blur(${f}px)`; g.fillStyle = "#000"; g.fillRect(fx0, fz0, fx1 - fx0, fz1 - fz0); g.filter = "none";
  g.globalCompositeOperation = "source-over";

  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = v.renderer.capabilities.getMaxAnisotropy();
  const pbr = v.tierCfg.pbr;
  const mat = pbr ? new THREE.MeshStandardMaterial({ map: tex, roughness: 0.92, transparent: true, depthWrite: true })
    : new THREE.MeshLambertMaterial({ map: tex, transparent: true, depthWrite: true });
  if (pbr) patchConcrete(mat, concreteDetail(v.renderer), [yw, yh], { amt: 0.22, rough: 0.06 });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(yw, yh), mat);
  m.rotation.x = -Math.PI / 2; m.position.set(X0 + yw / 2, -YD, Z0 + yh / 2); m.receiveShadow = true; m.renderOrder = -2;
  group.add(m);
  return m;
}

// ------------------------------------------------------------------ walls
// A mesh builder that puts each face in a bucket (one material each), with uvs in scene units so
// repeating textures keep their real size.
class Buckets {
  constructor() { this.b = {}; }
  quad(name, [p0, p1, p2, p3], n, uv) {
    // wind the quad so its front faces along n, whatever order the corners came in
    const e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]], e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
    const cx = e1[1] * e2[2] - e1[2] * e2[1], cy = e1[2] * e2[0] - e1[0] * e2[2], cz = e1[0] * e2[1] - e1[1] * e2[0];
    if (cx * n[0] + cy * n[1] + cz * n[2] < 0) { [p1, p3] = [p3, p1]; uv = [uv[0], uv[3], uv[2], uv[1]]; }
    const B = (this.b[name] ||= { pos: [], nrm: [], uv: [], idx: [] }), k = B.pos.length / 3;
    for (const p of [p0, p1, p2, p3]) B.pos.push(p[0], p[1], p[2]);
    for (let i = 0; i < 4; i++) B.nrm.push(n[0], n[1], n[2]);
    for (const t of uv) B.uv.push(t[0], t[1]);
    B.idx.push(k, k + 1, k + 2, k, k + 2, k + 3);
  }
  geometry(name) {
    const B = this.b[name]; if (!B) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(B.pos, 3));
    g.setAttribute("normal", new THREE.Float32BufferAttribute(B.nrm, 3));
    g.setAttribute("uv", new THREE.Float32BufferAttribute(B.uv, 2));
    g.setIndex(B.idx); g.computeBoundingSphere(); g.computeBoundingBox();
    return g;
  }
}

// One straight wall side in its own frame: u along the wall, d from the inside face outward, y up.
function sideFrame(side, w, h) {
  return {
    t: { P: (u, y, d) => [u, y, 1 - d], n: [0, -1] },
    b: { P: (u, y, d) => [u, y, h - 1 + d], n: [0, 1] },
    l: { P: (u, y, d) => [1 - d, y, u], n: [-1, 0] },
    r: { P: (u, y, d) => [w - 1 + d, y, u], n: [1, 0] },
  }[side];
}

// A box in a side's frame; faces: which faces to emit, each with its bucket and uv function.
function wallBox(B, F, u0, u1, y0, y1, d0, d1, f) {
  const P = F.P, n = [F.n[0], 0, F.n[1]], o = P(0, 0, 0), a = P(1, 0, 0), U = [a[0] - o[0], 0, a[2] - o[2]];
  if (f.inner) B.quad(f.inner.b, [P(u0, y0, d0), P(u1, y0, d0), P(u1, y1, d0), P(u0, y1, d0)], [-n[0], 0, -n[2]], f.inner.uv(u0, u1, y0, y1));
  if (f.outer) B.quad(f.outer.b, [P(u0, y0, d1), P(u1, y0, d1), P(u1, y1, d1), P(u0, y1, d1)], n, f.outer.uv(u0, u1, y0, y1));
  if (f.top) B.quad(f.top.b, [P(u0, y1, d0), P(u1, y1, d0), P(u1, y1, d1), P(u0, y1, d1)], [0, 1, 0], f.top.uv(u0, u1, d0, d1));
  if (f.bottom) B.quad(f.bottom.b, [P(u0, y0, d0), P(u1, y0, d0), P(u1, y0, d1), P(u0, y0, d1)], [0, -1, 0], f.bottom.uv(u0, u1, d0, d1));
  if (f.ends) for (const [u, s] of [[u0, -1], [u1, 1]]) B.quad(f.ends.b, [P(u, y0, d0), P(u, y0, d1), P(u, y1, d1), P(u, y1, d0)], [U[0] * s, 0, U[2] * s], f.ends.uv(d0, d1, y0, y1));
}

// Builds the outer walls into `group`. Returns the downpipe positions (for the yard's gullies).
export function buildWalls(W, group, mat) {
  const v = W.v, th = v.theme, { w, h } = W.L, B = new Buckets(), box = new THREE.BoxGeometry(1, 1, 1);
  const steel = [], dark = [], red = [], door = [], pipes = [], downpipes = [], steps = [];
  const chargers = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (W.ch(x, y) === "c") chargers.push([x, y]);
  const uvWall = (s) => (u0, u1, y0, y1) => [[u0 / s, y0], [u1 / s, y0], [u1 / s, y1], [u0 / s, y1]];
  const base = { b: "base", uv: (u0, u1, y0, y1) => [[u0 / 2, (y0 + YD) / (BH + YD)], [u1 / 2, (y0 + YD) / (BH + YD)], [u1 / 2, (y1 + YD) / (BH + YD)], [u0 / 2, (y1 + YD) / (BH + YD)]] };
  const liner = { b: "liner", uv: (u0, u1, y0, y1) => [[u0, (y0 - BH) / 0.36], [u1, (y0 - BH) / 0.36], [u1, (y1 - BH) / 0.36], [u0, (y1 - BH) / 0.36]] };
  const clad = { b: "clad", uv: uvWall(0.12) };
  const cut = { b: "cut", uv: (u0, u1, d0, d1) => [[u0, 0], [u1, 0], [u1, 1], [u0, 1]] };
  const ledge = { b: "base", uv: (u0, u1, d0, d1) => [[u0 / 2, d0], [u1 / 2, d0], [u1 / 2, d1], [u0 / 2, d1]] };
  const endB = { b: "base", uv: (d0, d1, y0, y1) => [[d0, y0], [d1, y0], [d1, y1], [d0, y1]] };
  const endC = { b: "cut", uv: (d0, d1, y0, y1) => [[0, 0], [1, 0], [1, 1], [0, 1]] };

  for (const side of ["t", "b", "l", "r"]) {
    const F = sideFrame(side, w, h), horiz = side === "t" || side === "b";
    const ring = horiz ? (side === "t" ? 0 : h - 1) : (side === "l" ? 0 : w - 1);
    const lo = horiz ? 1 - WT : 1, hi = horiz ? w - 1 + WT : h - 1;
    // openings: ring squares on this side that are not wall (dock doors)
    const open = [];
    for (let k = 1; k < (horiz ? w - 1 : h - 1); k++) {
      const c = horiz ? W.ch(k, ring) : W.ch(ring, k);
      if (c !== "#") { const last = open[open.length - 1]; if (last && last[1] === k && last[2] === isDock(c)) last[1] = k + 1; else open.push([k, k + 1, isDock(c)]); }
    }
    const solid = []; let u = lo;
    for (const [a, b] of open) { if (a > u) solid.push([u, a]); u = b; }
    if (hi > u) solid.push([u, hi]);
    const ends = (u0, u1) => ({ ends: open.some(([a, b]) => Math.abs(a - u1) < 1e-6 || Math.abs(b - u0) < 1e-6) ? endB : null });
    for (const [u0, u1] of solid) {
      const e = ends(u0, u1).ends;
      wallBox(B, F, u0, u1, -YD, BH, 0, WT, { inner: base, outer: base, top: ledge, ends: e });
      // the side walls run 0.05 past their ends into the corners, closing the step at the cladding
      const c0 = !horiz && u0 === lo ? u0 - 0.05 : u0, c1 = !horiz && u1 === hi ? u1 + 0.05 : u1;
      wallBox(B, F, c0, c1, BH, WALL_H, 0.05, WT, { inner: liner, outer: clad, top: cut, ends: e ? endC : null });
    }
    for (const [a, b, dock] of open) {
      // under a dock door: the dock face down to the yard; above it: a lintel up to the cut
      wallBox(B, F, a, b, -YD, 0, 0, WT, { outer: base, top: ledge });
      wallBox(B, F, a, b, DH, WALL_H, 0.05, WT, { inner: liner, outer: clad, top: cut, bottom: cut });
    }
    // columns every two squares, clear of the openings; their cut tops show the steel section
    const inOpen = (u) => open.some(([a, b]) => u > a - 0.2 && u < b + 0.2);
    const colU = [];
    for (let k = 1; k <= (horiz ? w - 1 : h - 1); k += JOINT) if (!inOpen(k)) colU.push(k);
    if (horiz) for (const k of [1, w - 1]) if (!colU.includes(k)) colU.push(k);
    for (const k of colU) {
      const c = F.P(k, 0, 0);
      const flange = { x: c[0], y: (BH + WALL_H) / 2, z: c[2], s: horiz ? [0.11, WALL_H - BH, 0.018] : [0.018, WALL_H - BH, 0.11] };
      const off = (dd) => F.P(k, 0, dd);
      const f0 = off(-0.03), web = off(0.01);
      steel.push({ x: f0[0], y: flange.y, z: f0[2], sx: flange.s[0], sy: flange.s[1], sz: flange.s[2] });
      steel.push({ x: web[0], y: flange.y, z: web[2], sx: horiz ? 0.016 : 0.07, sy: flange.s[1], sz: horiz ? 0.07 : 0.016 });
    }
    // cable tray along the inside, just under the cut, carried over the doors
    { const a = F.P(lo + 0.05, 0, -0.08), b = F.P(hi - 0.05, 0, -0.08);
      steel.push({ x: (a[0] + b[0]) / 2, y: WALL_H - 0.075, z: (a[2] + b[2]) / 2, sx: horiz ? Math.abs(b[0] - a[0]) : 0.09, sy: 0.012, sz: horiz ? 0.09 : Math.abs(b[2] - a[2]) });
      for (const dd of [-0.125, -0.035]) { const p = F.P(0, 0, dd); steel.push({ x: horiz ? (a[0] + b[0]) / 2 : p[0], y: WALL_H - 0.062, z: horiz ? p[2] : (a[2] + b[2]) / 2, sx: horiz ? Math.abs(b[0] - a[0]) : 0.008, sy: 0.03, sz: horiz ? 0.008 : Math.abs(b[2] - a[2]) }); }
    }
    // on long walls without docks: a personnel door with steps down to the yard, extinguishers on
    // the base course every few bays, downpipes outside
    const hasDock = open.some((o) => o[2]);
    const len = hi - lo;
    const nearCharger = (u) => chargers.some(([cx, cy]) => { const p = F.P(u, 0, 0); return Math.hypot(p[0] - cx - 0.5, p[2] - cy - 0.5) < 1.6; });
    if (!hasDock && len > 8) {
      let du = Math.round(lo + len * 0.22) + 0.5; if (nearCharger(du)) du = Math.round(lo + len * 0.68) + 0.5;
      if (!nearCharger(du)) {
        const dw = 0.34, dh = 0.78;
        for (const [dd, sgn] of [[-0.006, -1], [WT + 0.006, 1]]) {
          const p = F.P(du, 0, dd);
          door.push({ x: p[0], y: dh / 2, z: p[2], sx: horiz ? dw : 0.012, sy: dh, sz: horiz ? 0.012 : dw });
          const fp = F.P(du, 0, dd + sgn * 0.004);
          for (const s of [-1, 1]) { const q = F.P(du + s * (dw / 2 + 0.015), 0, dd + sgn * 0.004); dark.push({ x: q[0], y: (dh + 0.03) / 2, z: q[2], sx: horiz ? 0.03 : 0.02, sy: dh + 0.03, sz: horiz ? 0.02 : 0.03 }); }
          dark.push({ x: fp[0], y: dh + 0.015, z: fp[2], sx: horiz ? dw + 0.06 : 0.02, sy: 0.03, sz: horiz ? 0.02 : dw + 0.06 });
        }
        // landing and two steps down to the yard
        for (let s = 0; s < 3; s++) {
          const depth = 0.36 + s * 0.14, top = -s * (YD / 3), p = F.P(du, 0, WT + depth / 2);
          steps.push({ x: p[0], y: (top - YD) / 2, z: p[2], sx: horiz ? 0.56 : depth, sy: top + YD, sz: horiz ? depth : 0.56 });
        }
      }
    }
    let n = 0;
    for (const k of colU) {
      if (k <= lo + 0.5 || k >= hi - 0.5) continue;
      n++;
      if (n % 3 === 1 && !nearCharger(k + 0.5)) {
        const p = F.P(k + 0.35, 0, -0.035), sgn = F.P(k + 0.35, 0, 0.044);
        red.push({ x: p[0], y: 0.3, z: p[2], c: "ext" });
        red.push({ x: sgn[0], y: 0.55, z: sgn[2], sx: horiz ? 0.08 : 0.006, sy: 0.08, sz: horiz ? 0.006 : 0.08 });
      }
      if ((!hasDock && n % 4 === 2) || (hasDock && n % 2 === 0)) {
        const p = F.P(k + 0.0, 0, WT + 0.04);
        pipes.push({ x: p[0], z: p[2] });
        const g = F.P(k, 0, WT + 0.12); downpipes.push([g[0], g[2]]);
      }
    }
  }

  // corner guards on the four outside corners of the building, down to the yard
  for (const [x, z] of [[1 - WT, 1 - WT], [w - 1 + WT, 1 - WT], [1 - WT, h - 1 + WT], [w - 1 + WT, h - 1 + WT]]) {
    steel.push({ x, y: (BH - YD) / 2, z, sx: 0.04, sy: BH + YD, sz: 0.04 });
  }
  // interior walls a user drew on the map: plain precast blocks
  const blocks = [];
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) if (W.ch(x, y) === "#") blocks.push({ x: x + 0.5, y: WALL_H / 2, z: y + 0.5, sy: WALL_H });

  // materials
  const g = (name) => B.geometry(name), add = (geo, m, cast = true) => { if (!geo) return; const o = new THREE.Mesh(geo, m); o.castShadow = cast; o.receiveShadow = true; group.add(o); return o; };
  const det = concreteDetail(v.renderer), pbr = v.tierCfg.pbr;
  const baseMat = mat({ color: th.precast, map: precastTexture(), roughness: 0.88, ...(pbr ? { normalMap: grooveNormal(), normalScale: new THREE.Vector2(1, 1) } : {}) });
  if (pbr) patchConcrete(baseMat, det, [1, 1], { amt: 0.2, rough: 0.05, scale: 2 });
  add(g("base"), baseMat);
  add(g("liner"), mat({ color: th.clad, map: linerTexture(), roughness: 0.5, metalness: 0.1 }));
  add(g("clad"), mat({ color: th.cladOut, roughness: 0.45, metalness: 0.25, ...(pbr ? { normalMap: ribNormal(), normalScale: new THREE.Vector2(1.6, 1.6) } : {}) }));
  add(g("cut"), mat({ color: th.cut, map: cutTexture(), roughness: 0.7 }), false);
  const inst = (list, m, cast = true) => W.instanced(box, m, list, { shadow: cast, parent: group });
  inst(steel, mat({ color: th.column, roughness: 0.5, metalness: 0.5 }));
  inst(dark, mat({ color: th.steelDark, roughness: 0.6, metalness: 0.3 }));
  inst(door, mat({ color: th.door, roughness: 0.5, metalness: 0.3 }));
  inst(blocks, baseMat);
  inst(steps, baseMat);
  // fire extinguishers: a squat cylinder and its sign; downpipes with a shoe
  const ext = red.filter((r) => r.c === "ext");
  if (ext.length) {
    const cyl = new THREE.CylinderGeometry(0.028, 0.028, 0.13, 12);
    const m = new THREE.InstancedMesh(cyl, mat({ color: th.extinguisher, roughness: 0.35, metalness: 0.1 }), ext.length), o = new THREE.Object3D();
    ext.forEach((e, i) => { o.position.set(e.x, e.y, e.z); o.updateMatrix(); m.setMatrixAt(i, o.matrix); });
    m.castShadow = true; group.add(m);
  }
  inst(red.filter((r) => r.c !== "ext"), mat({ color: th.extinguisher, roughness: 0.6 }), false);
  if (pipes.length) {
    const ph = WALL_H + YD, cyl = new THREE.CylinderGeometry(0.024, 0.024, ph, 10);
    const m = new THREE.InstancedMesh(cyl, mat({ color: th.column, roughness: 0.45, metalness: 0.4 }), pipes.length), o = new THREE.Object3D();
    pipes.forEach((p, i) => { o.position.set(p.x, ph / 2 - YD, p.z); o.updateMatrix(); m.setMatrixAt(i, o.matrix); });
    m.castShadow = true; group.add(m);
  }
  return downpipes;
}
