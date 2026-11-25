// 3D view of the warehouse. Same contract as the 2D MapView: it only draws.
// Positions come from the World, routes and known obstacles from FleetMind.
import * as THREE from "three";
import { OrbitControls } from "./vendor/OrbitControls.js";
import { ROBOT_COLOURS } from "./render.js";

const INK = "#1c2430", RACK = "#24508f", BEAM = "#e9792b", WOOD = "#c9a26b", WOOD_D = "#9a7848";
const FLOOR = "#d3d0c8", FLOOR_AISLE = "#c6c2b8", WALL = "#5d6775", ORANGE = "#e4572e", GREEN = "#2e8b57";
const WALL_H = 0.6, RACK_H = 1.6, TRAILER = 2.75, FONT = '"Barlow Condensed", "Arial Narrow", sans-serif';
const isShelf = (c) => c >= "A" && c <= "Z", isDock = (c) => c >= "1" && c <= "9";
const hash = (x, y) => { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); };

function dispose(obj) {
  obj.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    for (const m of [].concat(o.material || [])) { if (m.map) m.map.dispose(); m.dispose(); }
  });
  obj.clear();
}

function label(text, { bg = INK, fg = "#fff", size = 64, round = 14, pad = 22 } = {}) {
  const c = document.createElement("canvas"), g = c.getContext("2d");
  g.font = `700 ${size}px ${FONT}`;
  const w = Math.ceil(g.measureText(text).width) + pad * 2, h = size + pad;
  c.width = w; c.height = h;
  g.font = `700 ${size}px ${FONT}`;
  g.fillStyle = bg; g.beginPath(); g.roundRect(0, 0, w, h, round); g.fill();
  g.fillStyle = fg; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(text, w / 2, h / 2 + size * 0.04);
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  sp.userData.aspect = w / h; sp.renderOrder = 10;
  return sp;
}
function sized(sp, height) { sp.scale.set(height * sp.userData.aspect, height, 1); return sp; }

export class MapView3D {
  constructor(canvas) {
    this.canvas = canvas;
    this.active = true;
    this.layout = null; this.grid = []; this.snap = null;
    this.anim = new Map(); this.tickMs = 220;
    this.hover = null; this.selected = null; this.tool = "select"; this.colours = {};
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color("#b9b6ae");
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.5, 400);
    this.controls = new OrbitControls(this.camera, canvas);
    Object.assign(this.controls, { enableDamping: true, dampingFactor: 0.12, maxPolarAngle: Math.PI * 0.46, minDistance: 6, zoomSpeed: 0.8 });
    this.controls.addEventListener("start", () => { this.moved = true; });
    this.scene.add(new THREE.HemisphereLight("#ffffff", "#8d8a84", 1.55));
    this.sun = new THREE.DirectionalLight("#fff4e0", 1.9);
    this.sun.castShadow = true; this.sun.shadow.mapSize.set(2048, 2048); this.sun.shadow.bias = -0.0006; this.sun.shadow.normalBias = 0.03;
    this.scene.add(this.sun, this.sun.target);
    this.root = new THREE.Group(); this.scene.add(this.root);       // everything in grid coordinates
    this.gStatic = new THREE.Group(); this.gTrucks = new THREE.Group(); this.gRobots = new THREE.Group();
    this.gDyn = new THREE.Group(); this.gObst = new THREE.Group();
    this.root.add(this.gStatic, this.gTrucks, this.gRobots, this.gDyn, this.gObst);
    this.robots = new Map(); this.obst = new Map(); this.trucks = [];
    this.ray = new THREE.Raycaster();
    this.buildPools();
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    const loop = () => { if (this.active) this.draw(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  // ------------------------------------------------------------ data in
  setLayout(init) {
    this.layout = init; this.grid = init.grid;
    this.anim.clear(); this.colours = {}; this.selected = null; this.snap = null;
    dispose(this.gRobots); this.robots.clear();
    dispose(this.gObst); this.obst.clear();
    this.docks = this.findDocks();
    this.root.position.set(-init.w / 2, 0, -init.h / 2);
    this.buildStatic(); this.buildTrucks(); this.moved = false; this.resize();
  }

  setGrid(grid) { this.grid = grid; if (this.layout) this.buildStatic(); }

  update(snap, tickMs) {
    this.tickMs = tickMs;
    const now = performance.now();
    snap.world.robots.forEach((r, i) => {
      if (!this.colours[r.id]) this.colours[r.id] = ROBOT_COLOURS[i % ROBOT_COLOURS.length];
      const a = this.anim.get(r.id);
      const cur = a ? this.lerp(a, now) : r.pos;
      const moved = !a || a.to[0] !== r.pos[0] || a.to[1] !== r.pos[1];
      if (moved) this.anim.set(r.id, { from: cur, to: r.pos, t0: now, head: r.heading });
      else a.head = r.heading;
      if (!this.robots.has(r.id)) this.addRobot(r);
    });
    this.snap = snap;
    if (!this.active) return;
    this.updateTrucks(); this.updateDynamic(now); this.updateObstacles();
  }

  activate(on) {
    this.active = on;
    if (on && this.snap) { this.resize(); this.updateTrucks(); this.updateDynamic(performance.now()); this.updateObstacles(); }
  }

  lerp(a, now) {
    const k = Math.min(1, (now - a.t0) / Math.max(60, this.tickMs));
    return [a.from[0] + (a.to[0] - a.from[0]) * k, a.from[1] + (a.to[1] - a.from[1]) * k];
  }

  ch(x, y) { return (this.grid[y] || "")[x] || "#"; }

  findDocks() {
    const out = {}, { w, h } = this.layout;
    this.grid.forEach((row, y) => [...row].forEach((c, x) => {
      if (isDock(c)) {
        const side = y === h - 1 ? "b" : y === 0 ? "t" : x === 0 ? "l" : "r";
        (out[c] ||= { dock: c, side, cells: [] }).cells.push([x, y]);
      }
    }));
    return Object.values(out).map((d) => {
      const t = this.layout.trucks.find((t) => t.dock === d.dock);
      return { ...d, id: t ? t.id : `Truck ${d.dock}` };
    });
  }

  // ------------------------------------------------------------ camera
  // Pull the camera back along a fixed direction until the whole site, trucks included, is in view.
  frame() {
    const { w, h } = this.layout, pad = { l: 0.6, r: 0.6, t: 0.6, b: 0.6 };
    for (const d of this.docks) pad[d.side] = TRAILER + 1.2;
    const x0 = -w / 2 - pad.l, x1 = w / 2 + pad.r, z0 = -h / 2 - pad.t, z1 = h / 2 + pad.b;
    const target = new THREE.Vector3((x0 + x1) / 2, 0, (z0 + z1) / 2);
    const dir = new THREE.Vector3(0.07, 0.8, 0.6).normalize(), v = new THREE.Vector3();
    const corners = [];
    for (const x of [x0, x1]) for (const z of [z0, z1]) for (const y of [0, RACK_H]) corners.push([x, y, z]);
    let d = 8;
    for (; d < 400; d *= 1.04) {
      this.camera.position.copy(target).addScaledVector(dir, d);
      this.camera.lookAt(target); this.camera.updateMatrixWorld();
      if (corners.every((c) => { v.set(...c).project(this.camera); return Math.abs(v.x) < 0.96 && v.y < 0.94 && v.y > -0.84; })) break;
    }
    this.controls.target.copy(target);
    this.controls.maxDistance = d * 2.2;
    this.controls.update();
    this.moved = false;
    const r = Math.max(w, h) * 0.75 + 6;
    this.sun.position.set(-w * 0.35, Math.max(w, h) * 0.9, h * 0.45);
    this.sun.target.position.set(0, 0, 0);
    Object.assign(this.sun.shadow.camera, { left: -r, right: r, top: r, bottom: -r, near: 1, far: Math.max(w, h) * 3 });
    this.sun.shadow.camera.updateProjectionMatrix();
  }

  resize() {
    const p = this.canvas.parentElement.getBoundingClientRect();
    if (p.width < 10 || p.height < 10) return;
    this.W = p.width; this.H = p.height;
    this.renderer.setSize(p.width, p.height, false);
    this.camera.aspect = p.width / p.height;
    this.camera.updateProjectionMatrix();
    if (this.layout && !this.moved) this.frame();
  }

  // Which grid square is under the pointer. Tall things are tested first so a click on a rack hits the rack.
  cellAt(px, py) {
    if (!this.layout || !this.W) return null;
    this.ray.setFromCamera(new THREE.Vector2((px / this.W) * 2 - 1, -(py / this.H) * 2 + 1), this.camera);
    const { origin, direction } = this.ray.ray, { w, h } = this.layout;
    const at = (height) => {
      if (Math.abs(direction.y) < 1e-6) return null;
      const t = (height - origin.y) / direction.y; if (t < 0) return null;
      const x = Math.floor(origin.x + direction.x * t + w / 2), y = Math.floor(origin.z + direction.z * t + h / 2);
      return x >= 0 && y >= 0 && x < w && y < h ? [x, y] : null;
    };
    let c = at(RACK_H); if (c && isShelf(this.ch(...c))) return c;
    c = at(0.55); if (c && this.robotAt(c)) return c;
    c = at(RACK_H / 2); if (c && isShelf(this.ch(...c))) return c;
    return at(0);
  }

  robotAt(cell) {
    if (!this.snap || !cell) return null;
    return this.snap.world.robots.find((r) => r.pos[0] === cell[0] && r.pos[1] === cell[1]) || null;
  }

  // ------------------------------------------------------------ static scene
  floorTexture() {
    const { w, h } = this.layout, T = Math.max(24, Math.min(64, Math.floor(4096 / Math.max(w, h))));
    const cv = document.createElement("canvas"); cv.width = w * T; cv.height = h * T;
    const c = cv.getContext("2d");
    const aisle = new Set();
    for (const a of this.layout.aisles) for (const [x, y] of a.cells) aisle.add(x + "," + y);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const ch = this.ch(x, y), px = x * T, py = y * T;
      c.fillStyle = ch === "#" ? WALL : isDock(ch) ? "#f1eee6" : aisle.has(x + "," + y) ? FLOOR_AISLE : FLOOR;
      c.fillRect(px, py, T, T);
      if (isDock(ch)) {                       // hazard stripes on the door sill
        c.save(); c.beginPath(); c.rect(px, py, T, T); c.clip();
        c.strokeStyle = "rgba(242,183,5,.75)"; c.lineWidth = T * 0.13;
        for (let i = -T; i < T * 2; i += T * 0.42) { c.beginPath(); c.moveTo(px + i, py + T); c.lineTo(px + i + T, py); c.stroke(); }
        c.restore();
      } else if (ch === "c") {
        c.fillStyle = "#9bd3b1"; c.fillRect(px + 2, py + 2, T - 4, T - 4);
        c.strokeStyle = GREEN; c.lineWidth = 3; c.strokeRect(px + 3, py + 3, T - 6, T - 6);
        c.fillStyle = "#14532d"; c.beginPath();
        const u = T / 10, cx = px + T / 2, cy = py + T / 2;
        c.moveTo(cx + u, cy - 3 * u); c.lineTo(cx - 2 * u, cy + 0.5 * u); c.lineTo(cx - 0.2 * u, cy + 0.5 * u);
        c.lineTo(cx - u, cy + 3 * u); c.lineTo(cx + 2 * u, cy - 0.5 * u); c.lineTo(cx + 0.2 * u, cy - 0.5 * u);
        c.closePath(); c.fill();
      }
    }
    c.strokeStyle = "rgba(28,36,48,.08)"; c.lineWidth = 1.5; c.beginPath();
    for (let x = 1; x < w; x++) { c.moveTo(x * T, T); c.lineTo(x * T, (h - 1) * T); }
    for (let y = 1; y < h; y++) { c.moveTo(T, y * T); c.lineTo((w - 1) * T, y * T); }
    c.stroke();
    c.font = `700 ${T * 0.62}px ${FONT}`; c.textAlign = "center"; c.textBaseline = "middle"; c.fillStyle = "rgba(28,36,48,.4)";
    for (const a of this.layout.aisles) { const [x, y] = a.cells[0]; c.fillText(a.name.replace("Aisle ", ""), (x + 0.5) * T, (y + 0.55) * T); }
    const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8;
    return tex;
  }

  instanced(geo, mat, list, shadow = true) {
    if (!list.length) return null;
    const m = new THREE.InstancedMesh(geo, mat, list.length), o = new THREE.Object3D(), col = new THREE.Color();
    list.forEach((it, i) => {
      o.position.set(it.x, it.y, it.z); o.scale.set(it.sx ?? 1, it.sy ?? 1, it.sz ?? 1); o.updateMatrix(); m.setMatrixAt(i, o.matrix);
      if (it.c) m.setColorAt(i, col.set(it.c));
    });
    m.castShadow = shadow; m.receiveShadow = true;
    this.gStatic.add(m);
    return m;
  }

  buildStatic() {
    dispose(this.gStatic);
    const { w, h } = this.layout, box = new THREE.BoxGeometry(1, 1, 1);
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(w + 60, h + 60), new THREE.MeshLambertMaterial({ color: "#a7a49c" }));
    ground.rotation.x = -Math.PI / 2; ground.position.set(w / 2, -0.03, h / 2); ground.receiveShadow = true;
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshLambertMaterial({ map: this.floorTexture() }));
    floor.rotation.x = -Math.PI / 2; floor.position.set(w / 2, 0, h / 2); floor.receiveShadow = true;
    this.gStatic.add(ground, floor);

    const walls = [], posts = [], decks = [], crates = [], chargers = [], boxes = {};
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const ch = this.ch(x, y), cx = x + 0.5, cz = y + 0.5;
      if (ch === "#") walls.push({ x: cx, y: WALL_H / 2, z: cz, sy: WALL_H });
      else if (ch === "c") chargers.push({ x: x + 0.13, y: 0.4, z: y + 0.13, sx: 0.16, sy: 0.8, sz: 0.16 });
      else if (isShelf(ch)) {
        const b = (boxes[ch] ||= { x0: x, x1: x, y0: y, y1: y });
        b.x0 = Math.min(b.x0, x); b.x1 = Math.max(b.x1, x); b.y0 = Math.min(b.y0, y); b.y1 = Math.max(b.y1, y);
        for (const [dx, dz] of [[0.05, 0.05], [0.95, 0.05], [0.05, 0.95], [0.95, 0.95]])
          posts.push({ x: x + dx, y: RACK_H / 2, z: y + dz, sx: 0.07, sy: RACK_H, sz: 0.07 });
        for (const lvl of [0.06, 0.92]) {
          decks.push({ x: cx, y: lvl, z: cz, sx: 0.98, sy: 0.07, sz: 0.98 });
          const r = hash(x + lvl * 7, y);
          if (lvl > 0.5 && r < 0.12) continue;                       // some upper bays are empty
          const s = 0.68 + r * 0.16, hgt = 0.42 + hash(y, x + lvl) * 0.2;
          crates.push({ x: cx, y: lvl + 0.035 + hgt / 2, z: cz, sx: s, sy: hgt, sz: s,
            c: r > 0.72 ? "#b98f5a" : r > 0.4 ? WOOD : "#d6b27e" });
        }
      }
    }
    this.instanced(box, new THREE.MeshLambertMaterial({ color: WALL }), walls);
    this.instanced(box, new THREE.MeshLambertMaterial({ color: RACK }), posts);
    this.instanced(box, new THREE.MeshLambertMaterial({ color: BEAM }), decks);
    this.instanced(box, new THREE.MeshLambertMaterial({ color: "#ffffff" }), crates);
    this.instanced(box, new THREE.MeshLambertMaterial({ color: GREEN, emissive: "#1d6a40", emissiveIntensity: 0.5 }), chargers);
    for (const [ch, b] of Object.entries(boxes)) {
      const sp = sized(label(ch, { bg: RACK, size: 72, pad: 34, round: 18 }), 0.95);
      sp.position.set((b.x0 + b.x1 + 1) / 2, RACK_H + 0.75, (b.y0 + b.y1 + 1) / 2);
      this.gStatic.add(sp);
    }
  }

  // ------------------------------------------------------------ trucks
  buildTrucks() {
    dispose(this.gTrucks); this.trucks = [];
    const box = new THREE.BoxGeometry(1, 1, 1);
    const white = new THREE.MeshLambertMaterial({ color: "#f7f5ef" }), dark = new THREE.MeshLambertMaterial({ color: "#2a323d" });
    for (const d of this.docks) {
      const xs = d.cells.map((p) => p[0]), ys = d.cells.map((p) => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs) + 1, y0 = Math.min(...ys), y1 = Math.max(...ys) + 1;
      const vert = d.side === "b" || d.side === "t";
      const width = vert ? x1 - x0 : y1 - y0;
      // local frame: x across the door, z pointing away from the building
      const g = new THREE.Group();
      if (d.side === "b") g.position.set((x0 + x1) / 2, 0, y1);
      else if (d.side === "t") { g.position.set((x0 + x1) / 2, 0, y0); g.rotation.y = Math.PI; }
      else if (d.side === "r") { g.position.set(x1, 0, (y0 + y1) / 2); g.rotation.y = Math.PI / 2; }
      else { g.position.set(x0, 0, (y0 + y1) / 2); g.rotation.y = -Math.PI / 2; }
      const part = (mat, sx, sy, sz, x, y, z) => {
        const m = new THREE.Mesh(box, mat); m.scale.set(sx, sy, sz); m.position.set(x, y, z);
        m.castShadow = true; m.receiveShadow = true; g.add(m); return m;
      };
      const bw = width - 0.16, bedY = 0.34;
      part(white, bw, 0.12, TRAILER, 0, bedY, TRAILER / 2 + 0.04);
      part(white, 0.07, 0.62, TRAILER, -bw / 2, bedY + 0.31, TRAILER / 2 + 0.04);
      part(white, 0.07, 0.62, TRAILER, bw / 2, bedY + 0.31, TRAILER / 2 + 0.04);
      part(white, bw, 0.62, 0.07, 0, bedY + 0.31, TRAILER + 0.04);
      for (const sx of [-1, 1]) for (const z of [0.6, TRAILER - 0.5]) part(dark, 0.2, 0.3, 0.5, sx * (bw / 2 - 0.16), 0.15, z);
      const cab = part(new THREE.MeshLambertMaterial({ color: "#2f6fb5" }), Math.min(bw, 2.1), 1.25, 0.95, 0, 0.72, TRAILER + 0.62);
      part(dark, Math.min(bw, 2.1) * 0.86, 0.42, 0.05, 0, 0.98, TRAILER + 1.1);
      const pallets = new THREE.Group(); g.add(pallets);
      this.gTrucks.add(g);
      this.trucks.push({ d, g, pallets, cab, bw, bedY, key: "", sprite: null });
    }
    this.palletGeo = new THREE.BoxGeometry(1, 1, 1);
    this.palletMat = new THREE.MeshLambertMaterial({ color: WOOD });
  }

  updateTrucks() {
    const list = this.snap ? this.snap.fleet.trucks : [];
    for (const T of this.trucks) {
      const t = list.find((t) => t.id === T.d.id) || {};
      const active = t.needed > 0, done = active && t.loaded >= t.needed;
      const text = active ? `${T.d.id}   ${t.loaded}/${t.needed}` : T.d.id;
      const bg = done ? GREEN : t.late || t.hold || t.at_risk ? ORANGE : active ? INK : "#6b7380";
      const key = text + bg;
      if (key === T.key) continue;
      T.key = key;
      if (T.sprite) { T.g.remove(T.sprite); T.sprite.material.map.dispose(); T.sprite.material.dispose(); }
      T.sprite = sized(label(text, { bg, size: 60 }), active ? 0.72 : 0.58);
      T.sprite.position.set(0, 1.9, TRAILER / 2 + 0.3);
      T.g.add(T.sprite);
      T.pallets.clear();
      const s = 0.44, gap = 0.08, per = Math.max(1, Math.floor((T.bw - 0.2) / (s + gap))), rows = Math.floor((TRAILER - 0.2) / (s + gap));
      const startX = -((per - 1) * (s + gap)) / 2;
      for (let i = 0; i < (t.loaded || 0); i++) {
        const layer = Math.floor(i / (per * rows)), j = i % (per * rows);
        const m = new THREE.Mesh(this.palletGeo, this.palletMat);
        m.scale.set(s, 0.36, s);
        m.position.set(startX + (j % per) * (s + gap), T.bedY + 0.06 + 0.18 + layer * 0.38, TRAILER - 0.3 - Math.floor(j / per) * (s + gap));
        m.castShadow = true; T.pallets.add(m);
      }
    }
  }

  // ------------------------------------------------------------ forklifts
  addRobot(r) {
    const col = this.colours[r.id], g = new THREE.Group(), box = new THREE.BoxGeometry(1, 1, 1);
    const body = new THREE.MeshLambertMaterial({ color: col }), dark = new THREE.MeshLambertMaterial({ color: "#252c36" });
    const steel = new THREE.MeshLambertMaterial({ color: "#59626e" });
    const turn = new THREE.Group(); turn.scale.setScalar(1.22); g.add(turn);                     // forward is +x
    const part = (mat, sx, sy, sz, x, y, z, parent = turn) => {
      const m = new THREE.Mesh(box, mat); m.scale.set(sx, sy, sz); m.position.set(x, y, z); m.castShadow = true; parent.add(m); return m;
    };
    part(body, 0.6, 0.3, 0.5, -0.08, 0.3, 0);
    part(dark, 0.2, 0.36, 0.5, -0.32, 0.36, 0);                       // counterweight
    part(dark, 0.14, 0.2, 0.3, -0.08, 0.54, 0);                       // seat
    for (const [x, z] of [[-0.3, -0.22], [-0.3, 0.22], [0.12, -0.22], [0.12, 0.22]]) part(dark, 0.035, 0.52, 0.035, x, 0.7, z);
    part(body, 0.5, 0.04, 0.5, -0.09, 0.97, 0);                       // roof
    for (const z of [-0.14, 0.14]) part(steel, 0.05, 1.15, 0.05, 0.25, 0.62, z);   // mast
    const wheel = new THREE.CylinderGeometry(0.11, 0.11, 0.09, 14);
    for (const [x, z] of [[-0.24, -0.25], [-0.24, 0.25], [0.14, -0.25], [0.14, 0.25]]) {
      const m = new THREE.Mesh(wheel, dark); m.rotation.x = Math.PI / 2; m.position.set(x, 0.11, z); turn.add(m);
    }
    const lift = new THREE.Group(); turn.add(lift);
    for (const z of [-0.13, 0.13]) part(steel, 0.42, 0.03, 0.08, 0.48, 0, z, lift);
    part(steel, 0.04, 0.3, 0.38, 0.29, 0.14, 0, lift);
    const load = part(new THREE.MeshLambertMaterial({ color: WOOD }), 0.4, 0.36, 0.44, 0.5, 0.2, 0, lift);
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.07, 12, 8), new THREE.MeshBasicMaterial({ color: ORANGE }));
    beacon.position.set(-0.09, 1.05, 0); turn.add(beacon);
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.56, 0.68, 40), new THREE.MeshBasicMaterial({ color: INK, transparent: true, depthWrite: false }));
    ring.rotation.x = -Math.PI / 2; ring.position.y = 0.035; g.add(ring);
    const tag = sized(label(r.name.split(" ").pop(), { bg: col, fg: INK, size: 64, pad: 30, round: 47 }), 0.62);
    tag.position.y = 1.55; g.add(tag);
    g.position.set(r.pos[0] + 0.5, 0, r.pos[1] + 0.5);
    this.gRobots.add(g);
    this.robots.set(r.id, { g, turn, lift, load, beacon, ring, body, col, yaw: Math.atan2(-r.heading[1], r.heading[0]) });
  }

  drawRobots(now) {
    if (!this.snap) return;
    for (const r of this.snap.world.robots) {
      const R = this.robots.get(r.id), a = this.anim.get(r.id); if (!R || !a) continue;
      const p = this.lerp(a, now);
      R.g.position.set(p[0] + 0.5, 0, p[1] + 0.5);
      const want = Math.atan2(-a.head[1], a.head[0]);
      let diff = want - R.yaw; diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      R.yaw += diff * 0.22; R.turn.rotation.y = R.yaw;
      R.load.visible = !!r.load;
      const liftTo = r.load ? 0.3 : r.status === "loading" || r.status === "unloading" ? 0.22 : 0.07;
      R.lift.position.y += (liftTo - R.lift.position.y) * 0.15;
      R.body.color.set(r.offline ? "#9aa1ab" : R.col);
      const sel = this.selected === r.id, bad = r.broken || r.status === "blocked", pulse = (now % 1000) / 1000;
      R.beacon.visible = r.broken || r.offline || r.status === "charging" || r.status === "blocked";
      if (R.beacon.visible) {
        R.beacon.material.color.set(r.status === "charging" ? "#3ddc84" : r.offline ? "#8b93a0" : ORANGE);
        R.beacon.scale.setScalar(r.offline ? 1 : 0.8 + 0.7 * Math.abs(Math.sin(now / 260)));
      }
      R.ring.visible = sel || bad || r.offline;
      if (R.ring.visible) {
        R.ring.material.color.set(bad ? ORANGE : r.offline ? "#6b7280" : INK);
        const k = bad && !sel ? pulse : 0;
        R.ring.scale.setScalar(1 + k * 0.7); R.ring.material.opacity = bad && !sel ? 1 - k : 1;
      }
    }
  }

  // ------------------------------------------------------------ routes, pick marks, hover
  buildPools() {
    const pool = (geo, mat, n) => {
      const m = new THREE.InstancedMesh(geo, mat, n); m.count = 0; m.frustumCulled = false;
      m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
      this.gDyn.add(m); return m;
    };
    this.pDash = pool(new THREE.BoxGeometry(1, 0.02, 1), new THREE.MeshBasicMaterial(), 4000);
    this.pEnd = pool(new THREE.CylinderGeometry(0.2, 0.2, 0.03, 20), new THREE.MeshBasicMaterial(), 64);
    this.pSlot = pool(new THREE.BoxGeometry(1.04, RACK_H + 0.06, 1.04),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.42, depthWrite: false }), 256);
    this.hoverMesh = new THREE.Mesh(new THREE.RingGeometry(0.54, 0.7, 4), new THREE.MeshBasicMaterial({ color: INK, depthTest: false, transparent: true }));
    this.hoverMesh.rotation.x = -Math.PI / 2; this.hoverMesh.rotation.z = Math.PI / 4; this.hoverMesh.renderOrder = 5;
    this.gDyn.add(this.hoverMesh);
  }

  updateDynamic(now) {
    const o = new THREE.Object3D(), col = new THREE.Color(), fade = new THREE.Color(FLOOR);
    let n = 0, e = 0;
    this.snap.fleet.robots.forEach((r, idx) => {
      if (!r.route || r.route.length < 2 || !r.online) return;
      const a = this.anim.get(r.id); if (!a) return;
      let start = 0;
      for (let i = 0; i < Math.min(3, r.route.length); i++) if (r.route[i][0] === a.to[0] && r.route[i][1] === a.to[1]) start = i;
      const pts = r.route.slice(start), y = 0.03 + idx * 0.006;
      col.set(this.colours[r.id]); if (this.selected && this.selected !== r.id) col.lerp(fade, 0.72);
      const wide = this.selected === r.id ? 0.24 : 0.17;
      for (let i = 1; i < pts.length && n < 4000; i++) {
        const [ax, ay] = pts[i - 1], [bx, by] = pts[i]; if (ax === bx && ay === by) continue;
        o.position.set((ax + bx) / 2 + 0.5, y, (ay + by) / 2 + 0.5);
        o.scale.set(ax !== bx ? 0.56 : wide, 1, ay !== by ? 0.56 : wide); o.rotation.set(0, 0, 0); o.updateMatrix();
        this.pDash.setMatrixAt(n, o.matrix); this.pDash.setColorAt(n++, col);
      }
      if (e < 64) {
        const end = pts[pts.length - 1];
        o.position.set(end[0] + 0.5, y + 0.01, end[1] + 0.5); o.scale.set(1, 1, 1); o.updateMatrix();
        this.pEnd.setMatrixAt(e, o.matrix); this.pEnd.setColorAt(e++, col);
      }
    });
    this.pDash.count = n; this.pEnd.count = e;
    let s = 0; const seen = new Set();
    for (const t of this.snap.fleet.tasks) {
      if (t.status === "picked" || s >= 256) continue;
      const k = t.slot.join(","); if (seen.has(k)) continue; seen.add(k);
      o.position.set(t.slot[0] + 0.5, RACK_H / 2, t.slot[1] + 0.5); o.scale.set(1, 1, 1); o.updateMatrix();
      this.pSlot.setMatrixAt(s, o.matrix); this.pSlot.setColorAt(s++, col.set(t.robot ? this.colours[t.robot] : "#ffffff"));
    }
    this.pSlot.count = s;
    for (const p of [this.pDash, this.pEnd, this.pSlot]) { p.instanceMatrix.needsUpdate = true; p.instanceColor.needsUpdate = true; }
  }

  updateObstacles() {
    const known = new Set(this.snap.fleet.known_obstacles.map((p) => p.join(",")));
    const real = new Set(this.snap.world.obstacles.map((p) => p.join(",")));
    const all = new Set([...known, ...real]);
    for (const [k, O] of this.obst) if (!all.has(k)) { dispose(O.g); this.gObst.remove(O.g); this.obst.delete(k); }
    for (const k of all) {
      let O = this.obst.get(k);
      if (!O) {
        const [x, y] = k.split(",").map(Number), g = new THREE.Group();
        const cv = document.createElement("canvas"); cv.width = cv.height = 64; const c = cv.getContext("2d");
        c.fillStyle = "#fff"; c.fillRect(0, 0, 64, 64); c.strokeStyle = ORANGE; c.lineWidth = 11;
        for (let i = -64; i < 128; i += 26) { c.beginPath(); c.moveTo(i, 64); c.lineTo(i + 64, 0); c.stroke(); }
        const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
        const crate = new THREE.Mesh(new THREE.BoxGeometry(0.72, 0.5, 0.72), new THREE.MeshLambertMaterial({ map: tex, transparent: true }));
        crate.position.y = 0.25; crate.rotation.y = 0.35; crate.castShadow = true;
        const ring = new THREE.Mesh(new THREE.RingGeometry(0.5, 0.6, 36), new THREE.MeshBasicMaterial({ color: ORANGE, transparent: true, depthWrite: false }));
        ring.rotation.x = -Math.PI / 2; ring.position.y = 0.04;
        g.add(crate, ring); g.position.set(x + 0.5, 0, y + 0.5);
        this.gObst.add(g); O = { g, crate, ring }; this.obst.set(k, O);
      }
      O.real = real.has(k); O.known = known.has(k);
      O.crate.material.opacity = O.real ? 1 : 0.35;
      O.ring.material.color.set(O.known ? INK : ORANGE);
    }
  }

  draw() {
    if (!this.layout || !this.W) return;
    const now = performance.now();
    this.controls.update();
    this.drawRobots(now);
    for (const O of this.obst.values()) {            // pulse while FleetMind has not been told
      const k = O.real && !O.known ? (now % 1400) / 1400 : 0;
      O.ring.scale.setScalar(1 + k * 1.3); O.ring.material.opacity = O.real && !O.known ? 1 - k : 0.9;
    }
    this.hoverMesh.visible = !!this.hover;
    if (this.hover) {
      const tall = isShelf(this.ch(...this.hover));
      this.hoverMesh.position.set(this.hover[0] + 0.5, tall ? RACK_H + 0.03 : 0.05, this.hover[1] + 0.5);
      this.hoverMesh.material.color.set({ obstacle: ORANGE, shelf: RACK, aisle: "#ffffff", select: INK }[this.tool]);
    }
    this.renderer.render(this.scene, this.camera);
  }
}
