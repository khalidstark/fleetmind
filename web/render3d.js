// 3D view of the warehouse. Same contract as the 2D MapView: it only draws.
// Positions come from the World, routes and known obstacles from FleetMind.
import * as THREE from "three";
import { OrbitControls } from "./vendor/OrbitControls.js";
import { ROBOT_COLOURS, shelfBlocks, dimSides } from "./render.js";

const INK = "#1c2430", RACK = "#24508f", BEAM = "#e9792b", WOOD = "#c9a26b", WOOD_D = "#9a7848";
const FLOOR = "#cdcac2", WALL = "#d9dcde", WALL_CAP = "#3d4652", ORANGE = "#e4572e", GREEN = "#2e8b57", YELLOW = "#f2b705";
const STEEL = "#59626e", DARK = "#252c36", YARD = "#8d8f8e";
const CARTONS = ["#c9a26b", "#b98f5a", "#d6b27e", "#c4a373", "#e8e4da", "#5f87b8"];
const WALL_H = 0.95, FONT = '"Barlow Condensed", "Arial Narrow", sans-serif';
// ?hq: physically based materials, image-based light, ambient occlusion and the detailed forklift model.
// Used for filmed shots; without it the view is exactly the light everyday one.
const HQ = typeof location !== "undefined" && new URLSearchParams(location.search).has("hq");
const LM = (p = {}) => HQ ? new THREE.MeshStandardMaterial({ roughness: 0.78, metalness: 0, ...p }) : new THREE.MeshLambertMaterial(p);
const isShelf = (c) => c >= "A" && c <= "Z", isDock = (c) => c >= "1" && c <= "9";
const hash = (x, y) => { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); };
// Real pick rate -> colour of the bar on top of a rack: grey (never picked), then amber to red.
function heat(k) {
  if (k <= 0) return "#8a929c";
  const c = k < 0.5 ? new THREE.Color("#ffe58a").lerp(new THREE.Color("#f08c1a"), k * 2)
    : new THREE.Color("#f08c1a").lerp(new THREE.Color("#c2161f"), k * 2 - 2 + 1);
  return "#" + c.getHexString();
}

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
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping; this.renderer.toneMappingExposure = 1.12;
    this.rackH = 1.5; this.levels = 2; this.pitch = 0.8; this.trailerL = 2.75; this.trailerW = null;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color("#aeb3b7");
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.5, 600);
    this.controls = new OrbitControls(this.camera, canvas);
    Object.assign(this.controls, { enableDamping: true, dampingFactor: 0.12, maxPolarAngle: Math.PI * 0.46, minDistance: 6, zoomSpeed: 0.8 });
    this.controls.addEventListener("start", () => { this.moved = true; });
    this.scene.add(new THREE.HemisphereLight("#ffffff", "#8a8c8e", 1.7));
    this.sun = new THREE.DirectionalLight("#fff1d6", 2.3);
    this.sun.castShadow = true; this.sun.shadow.mapSize.set(4096, 4096); this.sun.shadow.bias = -0.0006; this.sun.shadow.normalBias = 0.03;
    this.scene.add(this.sun, this.sun.target);
    this.root = new THREE.Group(); this.scene.add(this.root);       // everything in grid coordinates
    this.gStatic = new THREE.Group(); this.gTrucks = new THREE.Group(); this.gRobots = new THREE.Group();
    this.gDyn = new THREE.Group(); this.gObst = new THREE.Group();
    this.root.add(this.gStatic, this.gTrucks, this.gRobots, this.gDyn, this.gObst);
    this.robots = new Map(); this.obst = new Map(); this.trucks = [];
    this.ray = new THREE.Raycaster();
    this.buildPools();
    if (HQ) this.initHQ();
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    const loop = () => { if (this.active) this.draw(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  async initHQ() {
    const [{ RoomEnvironment }, { GLTFLoader }, { EffectComposer }, { RenderPass }, { GTAOPass }, { OutputPass }] = await Promise.all([
      import("./vendor/jsm/environments/RoomEnvironment.js"), import("./vendor/jsm/loaders/GLTFLoader.js"),
      import("./vendor/jsm/postprocessing/EffectComposer.js"), import("./vendor/jsm/postprocessing/RenderPass.js"),
      import("./vendor/jsm/postprocessing/GTAOPass.js"), import("./vendor/jsm/postprocessing/OutputPass.js")]);
    const r = this.renderer;
    r.toneMappingExposure = 1.0;
    const pmrem = new THREE.PMREMGenerator(r);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.55;
    this.scene.children.filter((o) => o.isHemisphereLight).forEach((h) => { h.intensity = 0.75; });
    this.sun.intensity = 2.6; this.sun.shadow.radius = 3; this.sun.shadow.bias = -0.0002; this.sun.shadow.normalBias = 0.02;
    const rt = new THREE.WebGLRenderTarget(16, 16, { type: THREE.HalfFloatType, samples: 4 });
    this.composer = new EffectComposer(r, rt);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.gtao = new GTAOPass(this.scene, this.camera, 16, 16);
    this.gtao.updateGtaoMaterial({ radius: 0.45, distanceExponent: 1.6, thickness: 1.2, scale: 1.0, samples: 16 });
    this.gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 16 });
    this.gtao.blendIntensity = 0.9;
    this.composer.addPass(this.gtao);
    this.composer.addPass(new OutputPass());
    const gltf = await new GLTFLoader().loadAsync("models/forklift.glb");
    gltf.scene.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    this.glb = gltf.scene;
    // forklifts drawn so far used the simple model: drop them, the next update adds them again
    dispose(this.gRobots); this.robots.clear();
    this.resize();
  }

  // ------------------------------------------------------------ data in
  setLayout(init) {
    this.layout = init; this.grid = init.grid;
    this.anim.clear(); this.colours = {}; this.selected = null; this.snap = null;
    dispose(this.gRobots); this.robots.clear();
    dispose(this.gObst); this.obst.clear();
    this.docks = this.findDocks();
    // A site drawn to scale brings its own rack height and lets trailers be drawn at their real size.
    const sc = init.scale;
    this.levels = sc ? sc.rack_levels : 2;
    this.pitch = sc ? 1.5 / ((sc.cell_m[0] + sc.cell_m[1]) / 2) : 0.8;         // one storage level is about 1.5 m
    this.rackH = this.levels * this.pitch - 0.1;
    this.trailerL = sc ? 13.6 / Math.min(...sc.cell_m) * 0.86 : 2.75;          // a 13.6 m trailer, slightly shortened to keep it in frame
    this.trailerW = sc ? 2.55 / Math.max(...sc.cell_m) + 0.1 : null;
    this.root.position.set(-init.w / 2, 0, -init.h / 2);
    this.buildStatic(); this.buildTrucks(); this.buildDims(); this.moved = false; this.resize();
  }

  // Length and width of the building as dimension lines on the ground outside the walls.
  buildDims() {
    if (this.gDims) { dispose(this.gDims); this.root.remove(this.gDims); }
    this.gDims = new THREE.Group(); this.root.add(this.gDims);
    const m = this.layout.size_m;
    if (!m) return;
    const { w, h } = this.layout, sides = dimSides(this.docks), off = 1.2;
    const mat = new THREE.MeshBasicMaterial({ color: INK }), box = new THREE.BoxGeometry(1, 1, 1);
    const bar = (x, z, sx, sz) => { const b = new THREE.Mesh(box, mat); b.scale.set(sx, 0.03, sz); b.position.set(x, 0.02, z); this.gDims.add(b); };
    const tag = (v) => `${m.assumed ? "about " : ""}${v} m`;
    const zL = sides.length === "t" ? -off : h + off;
    const t = Math.max(0.07, w * 0.003);
    bar(w / 2, zL, w - 2, t); bar(1, zL, t, 0.7); bar(w - 1, zL, t, 0.7);
    const k = Math.max(1.1, w * 0.04);
    const a = sized(label(tag(m.x), { size: 56 }), k); a.position.set(w / 2, 0.6, zL); this.gDims.add(a);
    const xW = sides.width === "l" ? -off : w + off;
    bar(xW, h / 2, t, h - 2); bar(xW, 1, 0.7, t); bar(xW, h - 1, 0.7, t);
    const b = sized(label(tag(m.y), { size: 56 }), k); b.position.set(xW, 0.6, h / 2); this.gDims.add(b);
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
    for (const d of this.docks) pad[d.side] = this.trailerL + 1.6;
    if (this.layout.size_m) for (const side of Object.values(dimSides(this.docks))) pad[side] = Math.max(pad[side], 2.2);
    const x0 = -w / 2 - pad.l, x1 = w / 2 + pad.r, z0 = -h / 2 - pad.t, z1 = h / 2 + pad.b;
    const target = new THREE.Vector3((x0 + x1) / 2, 0, (z0 + z1) / 2);
    const dir = new THREE.Vector3(0.07, 0.8, 0.6).normalize(), v = new THREE.Vector3();
    const corners = [];
    for (const x of [x0, x1]) for (const z of [z0, z1]) for (const y of [0, this.rackH]) corners.push([x, y, z]);
    let d = 8;
    for (; d < 560; d *= 1.04) {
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
    if (this.composer) {
      const pr = this.renderer.getPixelRatio();
      this.composer.setPixelRatio(pr); this.composer.setSize(p.width, p.height);
    }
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
    let c = at(this.rackH); if (c && isShelf(this.ch(...c))) return c;
    c = at(0.55); if (c && this.robotAt(c)) return c;
    c = at(this.rackH / 2); if (c && isShelf(this.ch(...c))) return c;
    return at(0);
  }

  robotAt(cell) {
    if (!this.snap || !cell) return null;
    return this.snap.world.robots.find((r) => r.pos[0] === cell[0] && r.pos[1] === cell[1]) || null;
  }

  // ------------------------------------------------------------ static scene
  shelfAt(x, y) { return isShelf(this.ch(x, y)); }
  free(x, y) { const c = this.ch(x, y); return c === "." || c === "c"; }

  // Concrete slab with what a real floor has painted on it: safety lines along the rack faces,
  // marked lanes inside each truck door, the staging area, charger bays and aisle numbers.
  floorTexture() {
    const { w, h } = this.layout, T = Math.max(24, Math.min(64, Math.floor(4096 / Math.max(w, h))));
    const cv = document.createElement("canvas"); cv.width = w * T; cv.height = h * T;
    const c = cv.getContext("2d");
    c.fillStyle = FLOOR; c.fillRect(0, 0, cv.width, cv.height);
    for (let i = 0; i < w * h * 5; i++) {                      // speckle and wear, the same every time
      const px = hash(i, 1.7) * cv.width, py = hash(2.3, i) * cv.height, r = hash(i, i * 0.37);
      c.fillStyle = r > 0.5 ? "rgba(255,255,255,.05)" : "rgba(40,44,50,.045)";
      c.beginPath(); c.arc(px, py, T * (0.05 + r * 0.28), 0, 6.3); c.fill();
    }
    c.strokeStyle = "rgba(28,36,48,.10)"; c.lineWidth = Math.max(1, T / 32); c.beginPath();   // slab joints
    for (let x = 2; x < w; x += 2) { c.moveTo(x * T, T); c.lineTo(x * T, (h - 1) * T); }
    for (let y = 2; y < h; y += 2) { c.moveTo(T, y * T); c.lineTo((w - 1) * T, y * T); }
    c.stroke();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const ch = this.ch(x, y), px = x * T, py = y * T;
      if (ch === "#") { c.fillStyle = WALL_CAP; c.fillRect(px, py, T, T); continue; }
      if (isShelf(ch)) { c.fillStyle = "rgba(28,36,48,.16)"; c.fillRect(px, py, T, T); continue; }
      if (isDock(ch)) {                       // hazard stripes on the door sill
        c.fillStyle = "#e9e6dd"; c.fillRect(px, py, T, T);
        c.save(); c.beginPath(); c.rect(px, py, T, T); c.clip();
        c.strokeStyle = "rgba(242,183,5,.85)"; c.lineWidth = T * 0.13;
        for (let i = -T; i < T * 2; i += T * 0.42) { c.beginPath(); c.moveTo(px + i, py + T); c.lineTo(px + i + T, py); c.stroke(); }
        c.restore(); continue;
      }
      if (ch === "c") {
        c.fillStyle = "#9bd3b1"; c.fillRect(px + 2, py + 2, T - 4, T - 4);
        c.strokeStyle = GREEN; c.lineWidth = 3; c.strokeRect(px + 3, py + 3, T - 6, T - 6);
        c.fillStyle = "#14532d"; c.beginPath();
        const u = T / 10, cx = px + T / 2, cy = py + T / 2;
        c.moveTo(cx + u, cy - 3 * u); c.lineTo(cx - 2 * u, cy + 0.5 * u); c.lineTo(cx - 0.2 * u, cy + 0.5 * u);
        c.lineTo(cx - u, cy + 3 * u); c.lineTo(cx + 2 * u, cy - 0.5 * u); c.lineTo(cx + 0.2 * u, cy - 0.5 * u);
        c.closePath(); c.fill();
      }
      c.fillStyle = "rgba(236,178,8,.9)";      // yellow line where the floor meets a rack face
      const t = Math.max(2, T * 0.07), m = T * 0.03;
      if (this.shelfAt(x - 1, y)) c.fillRect(px + m, py, t, T);
      if (this.shelfAt(x + 1, y)) c.fillRect(px + T - m - t, py, t, T);
      if (this.shelfAt(x, y - 1)) c.fillRect(px, py + m, T, t);
      if (this.shelfAt(x, y + 1)) c.fillRect(px, py + T - m - t, T, t);
    }
    const st = this.layout.staging;
    if (st) {                                                   // staging floor in front of the doors
      const [x0, y0, x1, y1] = st;
      c.strokeStyle = "rgba(255,255,255,.8)"; c.lineWidth = T * 0.09; c.setLineDash([T * 0.6, T * 0.35]);
      c.strokeRect((x0 + 0.3) * T, (y0 + 0.3) * T, (x1 - x0 + 0.4) * T, (y1 - y0 + 0.4) * T);
      c.setLineDash([]);
      c.font = `700 ${T * 1.5}px ${FONT}`; c.textAlign = "center"; c.textBaseline = "middle"; c.fillStyle = "rgba(28,36,48,.2)";
      c.fillText("STAGING", (x0 + x1 + 1) / 2 * T, (y0 + (y1 - y0) * 0.36) * T);
    }
    c.textAlign = "center"; c.textBaseline = "middle";
    for (const d of this.docks) {                               // a marked lane inside each door
      const xs = d.cells.map((p) => p[0]), ys = d.cells.map((p) => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      const [dx, dy] = { b: [0, -1], t: [0, 1], l: [1, 0], r: [-1, 0] }[d.side];
      let depth = 0;
      while (depth < 3 && d.cells.every(([x, y]) => this.free(x + dx * (depth + 1), y + dy * (depth + 1)))) depth++;
      if (!depth) continue;
      const ax = dx ? (dx > 0 ? x1 + 1 : x0 - depth) : x0, ay = dy ? (dy > 0 ? y1 + 1 : y0 - depth) : y0;
      const aw = dx ? depth : x1 - x0 + 1, ah = dy ? depth : y1 - y0 + 1;
      c.strokeStyle = "rgba(236,178,8,.95)"; c.lineWidth = T * 0.1;
      c.strokeRect((ax + 0.08) * T, (ay + 0.08) * T, (aw - 0.16) * T, (ah - 0.16) * T);
      c.font = `700 ${T * Math.min(aw, ah) * 0.62}px ${FONT}`; c.fillStyle = "rgba(28,36,48,.3)";
      c.fillText(d.dock, (ax + aw / 2) * T, (ay + ah / 2 + 0.04) * T);
    }
    c.font = `700 ${T * 0.62}px ${FONT}`; c.fillStyle = "rgba(28,36,48,.48)";
    for (const a of this.layout.aisles) {
      const ends = a.cells.length > 5 ? [a.cells[0], a.cells[a.cells.length - 1]] : [a.cells[0]];
      for (const [x, y] of ends) c.fillText(a.name.replace("Aisle ", ""), (x + 0.5) * T, (y + 0.55) * T);
    }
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
    const { w, h } = this.layout, box = new THREE.BoxGeometry(1, 1, 1), H = this.rackH, pitch = this.pitch;
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(w + 90, h + 90), LM({ color: YARD }));
    ground.rotation.x = -Math.PI / 2; ground.position.set(w / 2, -0.03, h / 2); ground.receiveShadow = true;
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(w, h), LM({ map: this.floorTexture(), ...(HQ ? { roughness: 0.62 } : {}) }));
    floor.rotation.x = -Math.PI / 2; floor.position.set(w / 2, 0, h / 2); floor.receiveShadow = true;
    this.gStatic.add(ground, floor);

    const racks = this.layout.racks || null;
    let hottest = 1;
    if (racks) for (const r of Object.values(racks)) hottest = Math.max(hottest, r.picks);
    const walls = [], caps = [], posts = [], ties = [], beams = [], pallets = [], loads = [], guards = [], bars = [], chargers = [];
    const D = 0.74;                                             // rack depth, front post to back post
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const ch = this.ch(x, y), cx = x + 0.5, cz = y + 0.5;
      if (ch === "#") {
        walls.push({ x: cx, y: WALL_H / 2, z: cz, sy: WALL_H });
        caps.push({ x: cx, y: WALL_H + 0.03, z: cz, sy: 0.06 });
      } else if (ch === "c") {
        chargers.push({ x: x + 0.14, y: 0.42, z: y + 0.14, sx: 0.18, sy: 0.84, sz: 0.18 });
      } else if (isShelf(ch)) {
        // Which way does this rack row run? Along the longer run of shelf squares.
        let runX = 1, runZ = 1;
        for (let k = 1; this.shelfAt(x + k, y); k++) runX++;
        for (let k = 1; this.shelfAt(x - k, y); k++) runX++;
        for (let k = 1; this.shelfAt(x, y + k); k++) runZ++;
        for (let k = 1; this.shelfAt(x, y - k); k++) runZ++;
        const alongX = runX > runZ, U = alongX ? [1, 0] : [0, 1], V = alongX ? [0, 1] : [1, 0];
        const back = (s) => this.shelfAt(x + V[0] * s, y + V[1] * s);
        const lean = back(1) && !back(-1) ? -0.08 : back(-1) && !back(1) ? 0.08 : 0;   // back-to-back rows leave a gap between them
        const P = (u, v, yy, su, sy, sv, c) => ({
          x: cx + U[0] * u + V[0] * (v + lean), y: yy, z: cz + U[1] * u + V[1] * (v + lean),
          sx: alongX ? su : sv, sy, sz: alongX ? sv : su, c });
        const first = !this.shelfAt(x - U[0], y - U[1]), last = !this.shelfAt(x + U[0], y + U[1]);
        const frames = [first ? -0.46 : -0.5]; if (last) frames.push(0.46);
        for (const u of frames) {                               // upright frames: two posts and the ties between them
          for (const v of [-D / 2, D / 2]) posts.push(P(u, v, H / 2, 0.055, H, 0.055));
          for (let yy = 0.14; yy < H; yy += pitch * 0.5) ties.push(P(u, 0, yy, 0.03, 0.03, D));
          if (u !== -0.5) for (const v of [-D / 2, D / 2]) guards.push(P(u, v, 0.13, 0.1, 0.26, 0.1));
        }
        for (let L = 1; L < this.levels; L++) for (const v of [-D / 2, D / 2]) beams.push(P(0, v, L * pitch - 0.04, 1, 0.075, 0.045));
        for (let L = 0; L < this.levels; L++) for (const u of [-0.25, 0.25]) {
          const r = hash(x * 3.1 + u * 9 + L * 7.7, y * 1.9 + L);
          if (r < 0.05 + L * 0.07) continue;                    // empty pallet positions, more of them higher up
          const y0 = L * pitch, room = pitch - 0.19, hgt = room * (0.5 + 0.5 * hash(y + L * 3.3, x + u));
          pallets.push(P(u, 0, y0 + 0.03, 0.42, 0.05, 0.62));
          loads.push(P(u, 0, y0 + 0.055 + hgt / 2, 0.4, hgt, 0.58, CARTONS[Math.floor(hash(x + u * 5, y + L * 2.2) * CARTONS.length)]));
        }
        if (racks) {                                            // real pick rate of this rack, as a bar along its top
          const info = racks[x + "," + y], k = info ? Math.min(1, info.picks / (hottest * 0.6)) : 0;
          const side = lean < 0 ? -1 : lean > 0 ? 1 : 0;
          bars.push(P(0, side * (D / 2 + 0.02), H + 0.02, 1, 0.07, 0.14, heat(k)));
        }
      }
    }
    const lam = (color, extra) => LM({ color, ...extra });
    this.instanced(box, lam(WALL), walls);
    this.instanced(box, lam(WALL_CAP), caps, false);
    this.instanced(box, lam(RACK, HQ ? { roughness: 0.45, metalness: 0.35 } : {}), posts);
    this.instanced(box, lam("#3d6db0"), ties, false);
    this.instanced(box, lam(BEAM, HQ ? { roughness: 0.4, metalness: 0.25 } : {}), beams);
    if (HQ) {
      this.instanced(this.hqPallet(), lam(WOOD, { roughness: 0.9 }), pallets);
      this.instanced(this.hqCartons(), lam("#ffffff", { roughness: 0.85 }), loads);
    } else {
      this.instanced(box, lam(WOOD_D), pallets, false);
      this.instanced(box, lam("#ffffff"), loads);
    }
    this.instanced(box, lam(YELLOW), guards, false);
    this.instanced(box, new THREE.MeshBasicMaterial({ color: "#ffffff" }), bars, false);
    this.instanced(box, lam(GREEN, { emissive: "#1d6a40", emissiveIntensity: 0.5 }), chargers);
    for (const b of shelfBlocks(this.grid)) {
      const sp = sized(label(b.ch, { bg: RACK, size: 72, pad: 34, round: 18 }), racks ? 0.7 : 0.95);
      sp.position.set((b.x0 + b.x1 + 1) / 2, H + 0.75, (b.y0 + b.y1 + 1) / 2);
      this.gStatic.add(sp);
    }
  }

  // Unit-size pallet: deck boards on three stringers and blocks (scaled per rack slot).
  hqPallet() {
    const parts = [], add = (sx, sy, sz, x, y, z) => { const g = new THREE.BoxGeometry(sx, sy, sz); g.translate(x, y, z); parts.push(g); };
    for (let k = 0; k < 5; k++) add(1, 0.22, 0.15, 0, 0.39, -0.42 + k * 0.21);       // top deck
    for (const x of [-0.42, 0, 0.42]) { add(0.14, 0.2, 1, x, 0.18, 0); add(0.16, 0.3, 0.14, x, -0.1, -0.42); add(0.16, 0.3, 0.14, x, -0.1, 0); add(0.16, 0.3, 0.14, x, -0.1, 0.42); }
    for (const z of [-0.42, 0, 0.42]) add(1, 0.18, 0.13, 0, -0.41, z);                 // bottom boards
    return this._merge(parts);
  }
  // Unit-size load: a 2 x 2 x 2 stack of cartons with small gaps, so each carton reads on its own.
  hqCartons() {
    const parts = [], g = 0.025;
    for (const x of [-0.25, 0.25]) for (const z of [-0.25, 0.25]) for (const y of [-0.25, 0.25]) {
      const b = new THREE.BoxGeometry(0.5 - g, 0.5 - g * 0.6, 0.5 - g); b.translate(x, y, z); parts.push(b);
      const t = new THREE.BoxGeometry(0.12, 0.004, 0.5 - g + 0.004); t.translate(x, y + 0.25 - g * 0.3, z); parts.push(t);   // tape
    }
    return this._merge(parts);
  }
  _merge(parts) {
    let n = 0; for (const p of parts) n += p.index.count;
    const pos = [], nor = [], uv = [], idx = []; let base = 0;
    for (const p of parts) {
      pos.push(...p.attributes.position.array); nor.push(...p.attributes.normal.array); uv.push(...p.attributes.uv.array);
      for (const i of p.index.array) idx.push(i + base);
      base += p.attributes.position.count; p.dispose();
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
    g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx);
    return g;
  }

  // ------------------------------------------------------------ trucks and dock doors
  buildTrucks() {
    dispose(this.gTrucks); this.trucks = [];
    const box = new THREE.BoxGeometry(1, 1, 1), tyre = new THREE.CylinderGeometry(0.2, 0.2, 0.14, 16), L = this.trailerL;
    const white = LM({ color: "#f7f5ef" }), dark = LM({ color: "#2a323d" });
    const frame = LM({ color: WALL_CAP }), yellow = LM({ color: YELLOW });
    const glass = LM({ color: "#16202c" });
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
      const part = (mat, sx, sy, sz, x, y, z, geo = box) => {
        const m = new THREE.Mesh(geo, mat); m.scale.set(sx, sy, sz); m.position.set(x, y, z);
        m.castShadow = true; m.receiveShadow = true; g.add(m); return m;
      };
      // the door itself: a portal through the wall, a rolled-up shutter, bollards and rubber bumpers
      for (const sx of [-1, 1]) {
        part(frame, 0.14, 1.7, 1.02, sx * (width / 2 + 0.03), 0.85, -0.5);
        part(yellow, 0.1, 0.5, 0.1, sx * (width / 2 - 0.14), 0.25, -1.08);
        part(dark, 0.16, 0.26, 0.1, sx * (width / 2 - 0.3), 0.42, 0.05);
      }
      part(frame, width + 0.2, 0.16, 1.02, 0, 1.7, -0.5);
      part(LM({ color: "#aab2ba" }), width - 0.1, 0.2, 0.2, 0, 1.52, -0.12);

      const bw = this.trailerW ? Math.min(this.trailerW, width - 0.16) : width - 0.16, bedY = 0.42, z0 = 0.12;
      part(white, bw, 0.1, L, 0, bedY, L / 2 + z0);
      part(white, 0.06, 0.6, L, -bw / 2, bedY + 0.3, L / 2 + z0);
      part(white, 0.06, 0.6, L, bw / 2, bedY + 0.3, L / 2 + z0);
      part(white, bw, 0.6, 0.06, 0, bedY + 0.3, L + z0);
      part(dark, bw * 0.9, 0.08, L * 0.9, 0, bedY - 0.1, L / 2 + z0);
      const axles = L > 4 ? [L * 0.2, L * 0.2 + 0.46, L * 0.2 + 0.92] : [0.6, L - 0.5];
      for (const z of axles) for (const sx of [-1, 1]) {
        const m = part(dark, 1, 1, 1, sx * (bw / 2 - 0.09), 0.2, z + z0, tyre); m.rotation.z = Math.PI / 2;
      }
      const cw = Math.min(bw, 2.1) * (this.trailerW ? 0.98 : 1), cz = L + z0 + 0.6;
      const cab = part(LM({ color: "#2f6fb5" }), cw, 1.2, 0.95, 0, 0.82, cz);
      part(glass, cw * 0.88, 0.42, 0.05, 0, 1.06, cz + 0.47);
      part(dark, cw * 0.96, 0.14, 0.1, 0, 0.3, cz + 0.46);
      for (const z of [cz - 0.2, cz + 0.25]) for (const sx of [-1, 1]) {
        const m = part(dark, 1, 1, 1, sx * (cw / 2 - 0.06), 0.2, z, tyre); m.rotation.z = Math.PI / 2;
      }
      const pallets = new THREE.Group(); g.add(pallets);
      this.gTrucks.add(g);
      this.trucks.push({ d, g, pallets, cab, bw, bedY, z0, key: "", sprite: null });
    }
    this.palletGeo = new THREE.BoxGeometry(1, 1, 1);
    this.palletMat = LM({ color: WOOD });
  }

  updateTrucks() {
    const list = this.snap ? this.snap.fleet.trucks : [], L = this.trailerL;
    for (const T of this.trucks) {
      const t = list.find((t) => t.id === T.d.id) || {};
      const active = t.needed > 0, done = active && t.loaded >= t.needed;
      const text = active ? `${T.d.id}   ${t.loaded}/${t.needed}` : T.d.id;
      const bg = done ? GREEN : t.late || t.hold || t.at_risk ? ORANGE : active ? INK : "#6b7380";
      const key = text + bg;
      if (key === T.key) continue;
      T.key = key;
      if (T.sprite) { T.g.remove(T.sprite); T.sprite.material.map.dispose(); T.sprite.material.dispose(); }
      T.sprite = sized(label(text, { bg, size: 60 }), active ? 0.9 : 0.72);
      T.sprite.position.set(0, 2.1, Math.min(L / 2, 2.2) + 0.3);
      T.g.add(T.sprite);
      T.pallets.clear();
      // pallets go in from the cab end, two abreast in a real-size trailer
      const gap = 0.06, s = T.bw < 1.3 ? (T.bw - 0.12 - gap) / 2 : 0.44, sz = 0.42;
      const per = Math.max(1, Math.floor((T.bw - 0.1) / (s + gap))), rows = Math.max(1, Math.floor((L - 0.2) / (sz + gap)));
      const startX = -((per - 1) * (s + gap)) / 2;
      for (let i = 0; i < (t.loaded || 0); i++) {
        const layer = Math.floor(i / (per * rows)), j = i % (per * rows);
        const m = new THREE.Mesh(this.palletGeo, this.palletMat);
        m.scale.set(s, 0.36, sz);
        m.position.set(startX + (j % per) * (s + gap), T.bedY + 0.05 + 0.18 + layer * 0.38, T.z0 + L - 0.3 - Math.floor(j / per) * (sz + gap));
        m.castShadow = true; T.pallets.add(m);
      }
    }
  }

  // ------------------------------------------------------------ forklifts
  // A counterbalance truck: chassis, rounded counterweight, overhead guard, seat, two-stage mast and forks.
  addRobot(r) {
    if (this.glb) return this.addRobotHQ(r);
    const col = this.colours[r.id], g = new THREE.Group(), box = new THREE.BoxGeometry(1, 1, 1);
    const body = LM({ color: col }), dark = LM({ color: DARK });
    const steel = LM({ color: STEEL });
    // The truck turns about the middle of its footprint, and every part of it (forks and load
    // included) stays inside a circle 0.95 squares wide. Trucks are never closer than one square
    // centre to centre, so they cannot touch, even while one of them spins on the spot.
    const spin = new THREE.Group(); g.add(spin);
    const turn = new THREE.Group(); turn.scale.setScalar(0.7); turn.position.x = -0.09 * 0.7; spin.add(turn);   // forward is +x
    const part = (mat, sx, sy, sz, x, y, z, parent = turn) => {
      const m = new THREE.Mesh(box, mat); m.scale.set(sx, sy, sz); m.position.set(x, y, z); m.castShadow = true; parent.add(m); return m;
    };
    part(body, 0.52, 0.26, 0.5, -0.04, 0.3, 0);                       // chassis
    part(dark, 0.5, 0.05, 0.52, -0.04, 0.16, 0);                      // skirt
    const cw = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.25, 0.34, 20, 1, false, Math.PI, Math.PI), body);
    cw.position.set(-0.3, 0.33, 0); cw.castShadow = true; turn.add(cw);                           // rounded counterweight
    part(dark, 0.16, 0.06, 0.3, -0.12, 0.47, 0);                      // seat
    part(dark, 0.05, 0.22, 0.28, -0.2, 0.56, 0);                      // seat back
    part(dark, 0.03, 0.2, 0.03, 0.08, 0.52, 0);                       // steering column
    const wheelRim = new THREE.Mesh(new THREE.TorusGeometry(0.07, 0.014, 6, 14), dark);
    wheelRim.rotation.y = Math.PI / 2; wheelRim.rotation.z = 0.5; wheelRim.position.set(0.07, 0.63, 0); turn.add(wheelRim);
    for (const [x, z] of [[-0.28, -0.22], [-0.28, 0.22], [0.14, -0.22], [0.14, 0.22]]) part(dark, 0.03, 0.56, 0.03, x, 0.7, z);
    part(dark, 0.48, 0.03, 0.5, -0.07, 0.99, 0);                      // overhead guard
    for (const z of [-0.12, 0, 0.12]) part(dark, 0.44, 0.015, 0.02, -0.07, 1.01, z);
    for (const z of [-0.14, 0.14]) part(steel, 0.05, 1.2, 0.05, 0.25, 0.64, z);   // mast channels
    for (const y of [0.3, 0.75, 1.2]) part(steel, 0.04, 0.04, 0.3, 0.25, y, 0);   // mast cross-members
    const tyre = new THREE.CylinderGeometry(1, 1, 1, 16), hub = LM({ color: "#d9a514" });
    for (const [x, z, rad] of [[-0.26, -0.24, 0.1], [-0.26, 0.24, 0.1], [0.14, -0.25, 0.13], [0.14, 0.25, 0.13]]) {
      const m = new THREE.Mesh(tyre, dark); m.rotation.x = Math.PI / 2; m.scale.set(rad, 0.1, rad); m.position.set(x, rad, z); m.castShadow = true; turn.add(m);
      const k = new THREE.Mesh(tyre, hub); k.rotation.x = Math.PI / 2; k.scale.set(rad * 0.5, 0.11, rad * 0.5); k.position.set(x, rad, z); turn.add(k);
    }
    for (const z of [-0.18, 0.18]) {                                  // head lamps
      const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.03, 8, 6), new THREE.MeshBasicMaterial({ color: "#fff6cf" }));
      lamp.position.set(0.2, 0.9, z); turn.add(lamp);
    }
    const lift = new THREE.Group(); turn.add(lift);
    for (const z of [-0.13, 0.13]) { part(steel, 0.44, 0.025, 0.07, 0.5, 0, z, lift); part(steel, 0.03, 0.2, 0.07, 0.295, 0.09, z, lift); }
    part(steel, 0.03, 0.04, 0.4, 0.29, 0.2, 0, lift);                 // carriage
    for (const z of [-0.16, -0.05, 0.05, 0.16]) part(steel, 0.02, 0.34, 0.02, 0.29, 0.38, z, lift);   // load backrest
    part(steel, 0.02, 0.02, 0.36, 0.29, 0.55, 0, lift);
    const load = new THREE.Group(); lift.add(load);
    part(LM({ color: WOOD_D }), 0.42, 0.05, 0.44, 0.52, 0.04, 0, load);
    part(LM({ color: WOOD }), 0.4, 0.32, 0.42, 0.52, 0.225, 0, load);
    part(LM({ color: "#e8e4da" }), 0.401, 0.04, 0.421, 0.52, 0.3, 0, load);
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.07, 12, 8), new THREE.MeshBasicMaterial({ color: ORANGE }));
    beacon.position.set(-0.09, 1.07, 0); turn.add(beacon);
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.5, 0.6, 40), new THREE.MeshBasicMaterial({ color: INK, transparent: true, depthWrite: false }));
    ring.rotation.x = -Math.PI / 2; ring.position.y = 0.035; g.add(ring);
    const tag = sized(label(r.name.split(" ").pop(), { bg: col, fg: INK, size: 64, pad: 30, round: 47 }), 0.62);
    tag.position.y = 1.3; g.add(tag);
    g.position.set(r.pos[0] + 0.5, 0, r.pos[1] + 0.5);
    this.gRobots.add(g);
    this.robots.set(r.id, { g, turn: spin, lift, load, beacon, ring, body, col, yaw: Math.atan2(-r.heading[1], r.heading[0]) });
  }

  // The Blender model (tools/models/forklift.py), scaled to the same one-square footprint as the simple one.
  addRobotHQ(r) {
    const col = this.colours[r.id], g = new THREE.Group(), spin = new THREE.Group(); g.add(spin);
    const m = this.glb.clone(true);
    const L = 3.37, s = 0.9 / L;                        // model is 3.37 m nose to fork tips
    m.scale.setScalar(s); m.position.x = -0.225 * s; spin.add(m);
    let body = null, beaconMat = null;
    m.traverse((o) => {
      if (!o.isMesh) return;
      if (o.material.name === "Body") { body ||= o.material.clone(); o.material = body; body.color.set(col); }
      else if (o.material.name === "Amber") { beaconMat ||= o.material.clone(); o.material = beaconMat; }
    });
    const lift = m.getObjectByName("Lift"), load = m.getObjectByName("Load"), beacon = m.getObjectByName("Beacon");
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.5, 0.6, 40), new THREE.MeshBasicMaterial({ color: INK, transparent: true, depthWrite: false }));
    ring.rotation.x = -Math.PI / 2; ring.position.y = 0.035; g.add(ring);
    const tag = sized(label(r.name.split(" ").pop(), { bg: col, fg: INK, size: 64, pad: 30, round: 47 }), 0.62);
    tag.position.y = 1.0; g.add(tag);
    g.position.set(r.pos[0] + 0.5, 0, r.pos[1] + 0.5);
    this.gRobots.add(g);
    this.robots.set(r.id, { g, turn: spin, lift, load, beacon, beaconMat, ring, body, col, hq: true, liftK: 0.7 / s, yaw: Math.atan2(-r.heading[1], r.heading[0]) });
  }

  drawRobots(now) {
    if (!this.snap) return;
    for (const r of this.snap.world.robots) {
      const R = this.robots.get(r.id), a = this.anim.get(r.id); if (!R || !a) continue;
      const p = this.lerp(a, now);
      R.g.position.set(p[0] + 0.5, 0, p[1] + 0.5);
      const want = Math.atan2(-a.head[1], a.head[0]);
      let diff = want - R.yaw; diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      // a quarter turn takes one tick with the truck standing still, so finish the rotation within it
      const dt = Math.min(200, now - (R.seen || now)); R.seen = now;
      R.yaw += diff * (1 - Math.exp(-dt / Math.max(20, this.tickMs * 0.28))); R.turn.rotation.y = R.yaw;
      R.load.visible = !!r.load;
      const liftTo = r.load ? 0.3 : r.status === "loading" || r.status === "unloading" ? 0.22 : 0.07;
      if (R.hq) { const to = (liftTo - 0.07) * R.liftK; R.lift.position.y += (to - R.lift.position.y) * 0.15; }
      else R.lift.position.y += (liftTo - R.lift.position.y) * 0.15;
      R.body.color.set(r.offline ? "#9aa1ab" : R.col);
      const sel = this.selected === r.id, bad = r.broken || r.status === "blocked", pulse = (now % 1000) / 1000;
      R.beacon.visible = r.broken || r.offline || r.status === "charging" || r.status === "blocked";
      if (R.beacon.visible) {
        const bc = r.status === "charging" ? "#3ddc84" : r.offline ? "#8b93a0" : ORANGE;
        if (R.hq) { if (R.beaconMat) { R.beaconMat.color.set(bc); R.beaconMat.emissive.set(bc); } } else R.beacon.material.color.set(bc);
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
    this.pDash = pool(new THREE.BoxGeometry(1, HQ ? 0.003 : 0.02, 1), new THREE.MeshBasicMaterial(), 4000);
    this.pEnd = pool(new THREE.CylinderGeometry(0.2, 0.2, 0.03, 20), new THREE.MeshBasicMaterial(), 64);
    this.pSlot = pool(new THREE.BoxGeometry(1.04, 1, 1.04),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.42, depthWrite: false }), 256);
    this.hoverMesh = new THREE.Mesh(new THREE.RingGeometry(0.54, 0.7, 4), new THREE.MeshBasicMaterial({ color: INK, depthTest: false, transparent: true }));
    this.hoverMesh.rotation.x = -Math.PI / 2; this.hoverMesh.rotation.z = Math.PI / 4; this.hoverMesh.renderOrder = 5;
    this.gDyn.add(this.hoverMesh);
  }

  updateDynamic(now) {
    const o = new THREE.Object3D(), col = new THREE.Color(), fade = new THREE.Color(FLOOR);
    o.scale.set(1, 1, 1);
    let n = 0, e = 0;
    this.snap.fleet.robots.forEach((r, idx) => {
      if (!r.route || r.route.length < 2 || !r.online) return;
      const a = this.anim.get(r.id); if (!a) return;
      let start = 0;
      for (let i = 0; i < Math.min(3, r.route.length); i++) if (r.route[i][0] === a.to[0] && r.route[i][1] === a.to[1]) start = i;
      const pts = r.route.slice(start), y = HQ ? 0.008 + idx * 0.0012 : 0.03 + idx * 0.006;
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
      o.position.set(t.slot[0] + 0.5, this.rackH / 2 + 0.05, t.slot[1] + 0.5); o.scale.set(1, this.rackH + 0.12, 1); o.updateMatrix();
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
        const crate = new THREE.Mesh(new THREE.BoxGeometry(0.72, 0.5, 0.72), LM({ map: tex, transparent: true }));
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
      this.hoverMesh.position.set(this.hover[0] + 0.5, tall ? this.rackH + 0.09 : 0.05, this.hover[1] + 0.5);
      this.hoverMesh.material.color.set({ obstacle: ORANGE, shelf: RACK, aisle: "#ffffff", select: INK }[this.tool]);
    }
    if (this.composer) {
      // keep the shadow map tight around what the camera looks at, so close shots get crisp shadows
      const t = this.controls.target, d = this.camera.position.distanceTo(t), { w, h } = this.layout;
      const rad = Math.min(Math.max(w, h) * 0.75 + 6, Math.max(5, d * 1.1));
      const sc = this.sun.shadow.camera;
      if (Math.abs(sc.right - rad) > 0.01 || !this._sunT || this._sunT.distanceTo(t) > rad * 0.05) {
        this._sunT = t.clone();
        this.sun.target.position.copy(t);
        this.sun.position.set(t.x - rad * 0.55, rad * 1.6 + 4, t.z + rad * 0.7);
        Object.assign(sc, { left: -rad, right: rad, top: rad, bottom: -rad, near: 0.5, far: rad * 5 + 20 });
        sc.updateProjectionMatrix();
        this.gtao.updateGtaoMaterial({ radius: Math.min(2.5, Math.max(0.25, d * 0.035)) });
      }
      this.composer.render();
    } else this.renderer.render(this.scene, this.camera);
  }
}
