// 3D view of the warehouse. Same contract as the 2D MapView: it only draws.
// Positions come from the World, routes and known obstacles from FleetMind.
// The parts live in web/3d/: quality tiers, themes, post-processing, labels, forklifts, motion, routes,
// camera moves and alert visuals. This file wires them to the API app.js uses (see CONTRACT.md).
import * as THREE from "three";
import { OrbitControls } from "./vendor/OrbitControls.js";
import { RoomEnvironment } from "./vendor/jsm/environments/RoomEnvironment.js";
import { ROBOT_COLOURS, dimSides } from "./render.js";
import { THEMES, pageTheme } from "./3d/themes.js";
import { TIERS, gpuName, initialTier, remember, rememberAuto, autoTier, forget, lower } from "./3d/quality.js";
import { Pipeline } from "./3d/post.js";
import { Labels } from "./3d/labels.js";
import { ShadowCache } from "./3d/shadowcache.js";
import { World } from "./3d/world.js";
import { Forklift, loadGlbKit, simpleKit, kitMaterials } from "./3d/forklift.js";
import { TickClock, Track } from "./3d/motion.js";
import { Routes } from "./3d/routes.js";
import { CameraRig } from "./3d/camera.js";
import { AlertFX } from "./3d/alerts.js";
import { isShelf, isDock, hash, OVERLAY, damp } from "./3d/util.js";

const STATUS_TEXT = { moving: "driving", loading: "picking", unloading: "dropping", charging: "charging", blocked: "waiting",
  error: "broken", offline: "offline", idle: "idle", paused: "paused" };
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export class MapView3D {
  constructor(canvas) {
    this.canvas = canvas;
    this.active = true; this.connected = true;
    this.layout = null; this.grid = []; this.snap = null; this.tickMs = 220;
    this._hover = null; this._selected = null; this.tool = "select"; this.colours = {};
    this.rackH = 1.5; this.levels = 2; this.pitch = 0.8; this.trailerL = 2.75; this.trailerW = null;
    this.docks = [];
    const r = this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance", stencil: false });
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.NeutralToneMapping;
    r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFSoftShadowMap; r.shadowMap.autoUpdate = false;
    r.info.autoReset = false;
    this.gpu = gpuName(r);
    this.tierInfo = initialTier(this.gpu);
    this.tierName = this.tierInfo.tier; this.tierCfg = TIERS[this.tierName];
    this.theme = THEMES[pageTheme()];
    this.stats = { renders: 0, frames: 0, calls: 0, tris: 0, ms: 0 };

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(36, 1, 0.3, 900);
    this.camera.layers.enable(OVERLAY);
    this.controls = new OrbitControls(this.camera, canvas);
    Object.assign(this.controls, { enableDamping: true, dampingFactor: 0.1, maxPolarAngle: Math.PI * 0.46, minDistance: 3, zoomSpeed: 0.9, rotateSpeed: 0.7, panSpeed: 0.9, screenSpacePanning: false });
    this.controls.addEventListener("start", () => { this.moved = true; });
    this.controls.addEventListener("change", () => { this.camChanged = true; });
    this.rig = new CameraRig(this.camera, this.controls, canvas);
    this.hemi = new THREE.HemisphereLight("#ffffff", "#8a8c8e", 0.6);
    this.sun = new THREE.DirectionalLight("#fff1d6", 2.4);
    this.sun.castShadow = true; this.sun.shadow.bias = -0.0003; this.sun.shadow.normalBias = 0.025;
    this.scene.add(this.hemi, this.sun, this.sun.target);
    this.shadows = new ShadowCache(r, this.sun);
    this.root = new THREE.Group(); this.scene.add(this.root);           // everything in grid coordinates
    this.labels = new Labels(canvas);
    this.labels.onResize = () => { this.dirty = true; };
    this.pipeline = new Pipeline(r, this.scene, this.camera);
    this.world = new World(this);
    this.gRobots = new THREE.Group(); this.gDyn = new THREE.Group(); this.root.add(this.gRobots, this.gDyn);
    this.routes = new Routes(this);
    this.alerts = new AlertFX(this);
    this.robots = new Map(); this.tracks = new Map(); this.clock = new TickClock();
    this.taskLevel = new Map(); this.wasLoaded = new Map(); this.lastTask = new Map();
    this.ray = new THREE.Raycaster();
    this.buildPools();
    this.applyTheme(false);
    this.kit = null; this.kitWaiting = true;                            // forklifts wait for their model: no flash, no snap
    this.ready = this.init().catch((err) => { console.warn("3D: falling back to the simple view:", err); this.kit = simpleKit(); this.kitWaiting = false; this.dirty = true; });

    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    // follow the page theme even when app.js does not call setTheme
    new MutationObserver(() => { const t = pageTheme(); if (t !== this.theme.name) this.setTheme(t); })
      .observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    canvas.addEventListener("dblclick", (e) => {
      const b = canvas.getBoundingClientRect(), c = this.cellAt(e.clientX - b.left, e.clientY - b.top);
      if (c) this.flyTo({ kind: "cell", cell: c });
    });
    this.lastFrame = performance.now(); this.lastRender = 0; this.dirty = true;
    const loop = (now) => { requestAnimationFrame(loop); try { this.frame(now); } catch (err) { if (!this._warned) { this._warned = true; console.warn("3D frame error:", err); } } };
    requestAnimationFrame(loop);
  }

  async init() {
    await this.pipeline.load();
    this.buildPipeline();
    await this.loadKit();
  }

  async loadKit() {
    this.kitWaiting = true;
    if (this.tierCfg.model === "glb") {
      try { this.kit = await loadGlbKit(); } catch (err) { console.warn("forklift model unavailable, using the simple one:", err); this.kit = simpleKit(); }
    } else this.kit = simpleKit();
    this.kitMats = kitMaterials(this.kit, this.theme, this.tierCfg.pbr);
    this.kitWaiting = false;
    this.rebuildRobots();
  }

  buildPipeline() {
    const T = this.tierCfg, r = this.renderer;
    r.shadowMap.type = T.pbr ? THREE.PCFSoftShadowMap : THREE.PCFShadowMap;
    this.sun.shadow.mapSize.set(T.shadow, T.shadow);
    if (this.sun.shadow.map) { this.sun.shadow.map.dispose(); this.sun.shadow.map = null; }
    this.shadows.invalidate();
    this.pipeline.build(T, this.theme);
    this.pipeline.setTheme(this.theme);
    this.resize(true);
    this.shadowDirty = true; this.dirty = true;
  }

  // ------------------------------------------------------------ quality
  get quality() { return this.tierName; }
  // tier: "high" | "medium" | "low" (kept as the user's choice) or "auto" (forget it and measure again)
  setQuality(tier, { store = true } = {}) {
    if (tier === "auto") {
      forget(); this.tierInfo = { tier: "high", forced: false, source: "gpu" };
      this.startProbe(); return;
    }
    if (!TIERS[tier]) return;
    if (store) remember(tier);
    this.probe = null; this.tierInfo.forced = this.tierInfo.forced || store;
    if (tier === this.tierName && this.pipeline.composer) return;
    const modelChanged = TIERS[tier].model !== this.tierCfg.model || TIERS[tier].pbr !== this.tierCfg.pbr;
    this.tierName = tier; this.tierCfg = TIERS[tier];
    this.applyTheme(false);
    this.buildPipeline();
    if (modelChanged) { this.rebuildScene(); this.loadKit(); }
  }

  // ------------------------------------------------------------ theme and connection
  setTheme(name) {
    if (!THEMES[name] || THEMES[name] === this.theme) return;
    this.theme = THEMES[name];
    this.applyTheme(true);
  }

  applyTheme(rebuild) {
    const th = this.theme, T = this.tierCfg, r = this.renderer;
    const c = document.createElement("canvas"); c.width = 4; c.height = 512;
    const g = c.getContext("2d"), gr = g.createLinearGradient(0, 0, 0, 512);
    gr.addColorStop(0, th.bgTop); gr.addColorStop(1, th.bgBottom); g.fillStyle = gr; g.fillRect(0, 0, 4, 512);
    if (this.scene.background) this.scene.background.dispose();
    this.scene.background = new THREE.CanvasTexture(c); this.scene.background.colorSpace = THREE.SRGBColorSpace;
    this.scene.fog = new THREE.Fog(th.fog, this.fogNear || 60, this.fogFar || 200);
    r.toneMappingExposure = th.exposure;
    this.hemi.color.set(th.hemiSky); this.hemi.groundColor.set(th.hemiGround);
    this.hemi.intensity = T.pbr ? th.hemi : th.hemi + th.hemiFlat;
    this.sun.color.set(th.sunColor); this.sun.intensity = T.pbr ? th.sun : th.sun * 0.9;
    if (T.pbr) {
      if (!this.envTex) { const pm = new THREE.PMREMGenerator(r); this.envTex = pm.fromScene(new RoomEnvironment(), 0.04).texture; pm.dispose(); }
      this.scene.environment = this.envTex; this.scene.environmentIntensity = th.env;
    } else this.scene.environment = null;
    this.labels.setTheme(th.name);
    this.pipeline.setTheme(th);
    this.hoverMesh.material.color.set(th.ink);
    if (rebuild && this.layout) {
      this.rebuildScene();
      if (this.kit) { this.kitMats = kitMaterials(this.kit, th, T.pbr); for (const R of this.robots.values()) R.setTheme(th); }
      if (this.snap) { this.world.updateTrucks(this.snap.fleet.trucks, this.snap.fleet.alerts || []); this.alerts.update(this.snap); }
    }
    this.dirty = true; this.shadowDirty = true;
  }

  setConnected(on) {
    this.connected = !!on;
    this.canvas.style.transition = "filter .6s ease";
    this.canvas.style.filter = on ? "" : "grayscale(.9) brightness(.9) contrast(.92)";
    this.labels.setConnected(on);
    this.dirty = true;
  }

  // ------------------------------------------------------------ data in
  setLayout(init) {
    this.layout = init; this.grid = init.grid;
    this.colours = {}; this._selected = null; this.snap = null;
    this.clock.reset(); this.tracks.clear(); this.taskLevel.clear(); this.wasLoaded.clear(); this.lastTask.clear();
    this.rig.follow(null);
    this.disposeRobots();
    this.routes.clear(); this.alerts.clear();
    this.docks = this.findDocks();
    // A site drawn to scale brings its own rack height and lets trailers be drawn at their real size.
    const sc = init.scale;
    this.levels = sc ? sc.rack_levels : 2;
    this.pitch = sc ? 1.5 / ((sc.cell_m[0] + sc.cell_m[1]) / 2) : 0.8;         // one storage level is about 1.5 m
    this.rackH = this.levels * this.pitch - 0.1;
    this.trailerL = sc ? 13.6 / Math.min(...sc.cell_m) * 0.86 : 2.75;          // a 13.6 m trailer, slightly shortened to keep it in frame
    this.trailerW = sc ? 2.55 / Math.max(...sc.cell_m) + 0.1 : null;
    this.root.position.set(-init.w / 2, 0, -init.h / 2);
    this.rebuildScene();
    this.rig.lastInput = performance.now(); this.rig.stopOrbit();
    this.moved = false; this.inset = null; this.insetAt = 0; this.resize(true);
    this.startProbe();
  }

  rebuildScene() {
    this.world.build(); this.world.buildTrucks(); this.world.buildDims();
    this.alerts.clear(); this.routes.clear();
    this.dirty = true; this.shadowDirty = true;
  }

  setGrid(grid) { this.grid = grid; if (this.layout) { this.world.build(); this.dirty = true; this.shadowDirty = true; } }

  update(snap, tickMs) {
    this.tickMs = tickMs;
    const now = performance.now(), k = snap.world.tick ?? snap.fleet.tick ?? 0;
    this.clock.observe(k, now, tickMs);
    snap.world.robots.forEach((r, i) => {
      if (!this.colours[r.id]) this.colours[r.id] = ROBOT_COLOURS[i % ROBOT_COLOURS.length];
      let t = this.tracks.get(r.id); if (!t) this.tracks.set(r.id, (t = new Track()));
      t.push(k, r.pos, r.heading);
    });
    this.snap = snap;
    this.fleetById = new Map(snap.fleet.robots.map((r) => [r.id, r]));
    this.tasksById = new Map((snap.fleet.tasks || []).map((t) => [t.id, t]));
    if (!this.kitWaiting) for (const r of snap.world.robots) if (!this.robots.has(r.id)) this.addRobot(r);
    for (const id of [...this.robots.keys()]) if (!snap.world.robots.some((r) => r.id === id)) { this.robots.get(id).dispose(); this.robots.delete(id); }
    this.alertIndex(snap);
    if (!this.insetAt) this.insetAt = now + 250;        // the forklift chips are on the page by then
    if (!this.active) return;
    this.refresh();
  }

  // Everything that changes per snapshot rather than per frame.
  refresh() {
    const snap = this.snap; if (!snap) return;
    const alerts = snap.fleet.alerts || [];
    this.world.updateTrucks(snap.fleet.trucks, alerts);
    this.routes.update(snap.fleet.robots, this.colours, snap.fleet.time, this.letters);
    this.alerts.update(snap);
    this.updateSlots();
    this.updateTags();
    this.dirty = true;
  }

  alertIndex(snap) {
    const m = new Map();
    for (const a of snap.fleet.alerts || []) {
      if (a.state === "resolved" || !a.entity || a.entity.kind !== "robot") continue;
      const cur = m.get(a.entity.id) || { severity: null, battery: false };
      if (/batt/.test(a.rule || "")) cur.battery = true;
      const rank = { info: 1, warning: 2, critical: 3 };
      if (!cur.severity || rank[a.severity] > rank[cur.severity]) cur.severity = a.severity;
      m.set(a.entity.id, cur);
    }
    this.robotAlerts = m;
  }

  activate(on) {
    this.active = on;
    this.labels.show(on);
    if (on && this.snap) { this.resize(); this.refresh(); }
    this.dirty = true;
  }

  get selected() { return this._selected; }
  // What the briefing is telling now ({ entity, alert } ids): it draws its own ring there, so the floor's marks for it rest.
  announce(entity, alert) {
    if (entity === this.announced && alert === this.announcedAlert) return;
    this.announced = entity; this.announcedAlert = alert; this.updateTags();
    if (this.snap) { this.alerts.update(this.snap); this.world.updateTrucks(this.snap.fleet.trucks, this.snap.fleet.alerts || []); }
    this.labels.controlsAt = 0; this.dirty = true;
  }
  // Which trucks say their figures on the floor: the chosen one, and all of them while the Trucks panel is out of sight.
  setFocusTruck(id) { this.focusTruck = id; if (this.snap && this.active) this.refresh(); }
  setDims(on) { this.showDims = on; this.world.gDims.visible = on; this.dirty = true; }      // the measure lines come with "About this site"
  setTruckWords(on) { if (this.truckWords === on) return; this.truckWords = on; if (this.snap && this.active) this.refresh(); }
  set selected(id) {
    if (id === this._selected) return;
    this._selected = id; this.dirty = true;
    for (const [rid, R] of this.robots) R.setSelected(rid === id);
    this.updateTags();
  }
  get hover() { return this._hover; }
  set hover(c) {
    const same = c === this._hover || (c && this._hover && c[0] === this._hover[0] && c[1] === this._hover[1]);
    if (same) return;
    this._hover = c; this.dirty = true;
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

  // ------------------------------------------------------------ forklifts
  addRobot(r) {
    const R = new Forklift(this.kit, this.kitMats, r, this.colours[r.id], this.theme, { shadows: this.tierCfg.robotShadows });
    const letter = r.name.split(" ").pop(); (this.letters ||= {})[r.id] = letter;
    R.tag = this.labels.make("fm3d-tag", `<b>${esc(letter)}</b><span class="tx"><span class="nm">${esc(r.name)}</span><span class="st"></span><span class="jb"></span><span class="bt"><span class="bat"><i></i></span><span class="bn"></span></span></span>`, { center: [0.5, 1] });
    R.tag.element.style.setProperty("--c", this.colours[r.id]);
    R.tag.position.set(0, this.kit.kind === "glb" ? 0.82 : 1.05, 0);
    R.g.add(R.tag);
    this.labels.pickable(R.tag, "robot", r.id);
    R.setSelected(this._selected === r.id);
    this.gRobots.add(R.g);
    this.robots.set(r.id, R);
    R.tagKey = "";
  }

  disposeRobots() { for (const R of this.robots.values()) R.dispose(); this.gRobots.clear(); this.robots.clear(); }
  rebuildRobots() {
    this.disposeRobots();
    if (this.snap && !this.kitWaiting) { for (const r of this.snap.world.robots) this.addRobot(r); this.updateTags(); }
    this.dirty = true; this.shadowDirty = true;
  }

  updateTags() {
    if (!this.snap) return;
    for (const r of this.snap.world.robots) {
      const R = this.robots.get(r.id); if (!R || !R.tag) continue;
      const f = this.fleetById?.get(r.id) || {}, al = this.robotAlerts?.get(r.id);
      const broken = r.broken || r.status === "error", off = r.offline || r.status === "offline";
      const b = Math.round(r.battery ?? 100);
      const cls = ["fm3d", "fm3d-tag", this._selected === r.id ? "sel" : "", broken || al?.severity === "critical" ? "crit" : r.status === "blocked" || al?.severity === "warning" ? "warn" : r.status === "charging" ? "charge" : "", off ? "offline" : "", b < 20 ? "low" : "", this.announced === r.id ? "said" : ""].join(" ");
      let st = STATUS_TEXT[r.status] || r.status;
      if (broken) st = "Broken down"; else if (off) st = "No connection"; else if (al && al.title && !f.job) st = al.title;
      st = st.charAt(0).toUpperCase() + st.slice(1);
      const job = f.job || "";
      const key = cls + st + job + b;
      if (key === R.tagKey) continue;
      R.tagKey = key;
      const el = R.tag.element;
      el.className = cls;
      el.querySelector(".st").textContent = st;
      el.querySelector(".jb").textContent = job;
      el.querySelector(".bn").textContent = `${b}% battery`;
      el.querySelector(".bat i").style.width = b + "%";
      el.title = `${r.name}. ${st}${job ? `, ${job}` : ""}. Battery ${b}%`;
    }
  }

  // Fork height for what the truck is doing: up to the rack level at a pick, the trailer bed at a drop.
  liftFor(r, f) {
    if (r.status === "loading") {
      const t = f && f.task ? this.tasksById.get(f.task) : null;
      const lvl = t ? this.levelFor(t) : 0;
      return lvl * this.pitch + 0.02;
    }
    if (r.status === "unloading") return 0.48;
    return r.load ? 0.1 : 0.015;
  }
  levelFor(t) {
    if (this.taskLevel.has(t.id)) return this.taskLevel.get(t.id);
    const list = this.world.slots.get(t.slot.join(",")) || [];
    const lv = list.length ? list[Math.floor(hash(t.slot[0] + t.id.length, t.slot[1] + 3.3) * list.length)].level : 0;
    this.taskLevel.set(t.id, lv);
    return lv;
  }

  // ------------------------------------------------------------ camera
  // Space the controls over the map take at the top and bottom, so the overview keeps the doors and trucks clear of them.
  measureInset() {
    const h = this.canvas.parentElement.getBoundingClientRect().height;      // the controls live in the panel's head: only labels need room
    return { top: Math.min(30, h * 0.08), bottom: Math.min(44, h * 0.1) };
  }

  // Pull the camera back along a fixed direction until the whole site, trucks included, is in view.
  overview() {
    const { w, h } = this.layout, L = this.trailerL;
    // what must be in view: the building (walls and racks), each truck at its door and the dimension lines
    const pts = [];
    for (const x of [-w / 2, w / 2]) for (const z of [-h / 2, h / 2]) for (const y of [0, this.rackH]) pts.push(new THREE.Vector3(x, y, z));
    for (const d of this.docks) {
      const xs = d.cells.map((c) => c[0] - w / 2), zs = d.cells.map((c) => c[1] - h / 2);
      const a = Math.min(...xs) - 0.3, b = Math.max(...xs) + 1.3, c0 = Math.min(...zs) - 0.3, c1 = Math.max(...zs) + 1.3;
      const out = { b: [0, 1], t: [0, -1], l: [-1, 0], r: [1, 0] }[d.side], far = L + 1.4;
      for (const [x, z] of [[a, c0], [b, c0], [a, c1], [b, c1]]) for (const y of [0, 1.6]) pts.push(new THREE.Vector3(x + out[0] * far, y, z + out[1] * far));
    }
    if (this.layout.size_m) {
      const sd = dimSides(this.docks), zL = sd.length === "t" ? -h / 2 - 1.6 : h / 2 + 1.6, xW = sd.width === "l" ? -w / 2 - 1.8 : w / 2 + 1.8;
      pts.push(new THREE.Vector3(0, 0, zL), new THREE.Vector3(xW, 0, 0));
    }
    const box = new THREE.Box3().setFromPoints(pts), target = box.getCenter(new THREE.Vector3()); target.y = 0;
    const cam = this.camera.clone(), v = new THREE.Vector3();
    const I = this.inset || (this.inset = this.measureInset()), HH = this.H || 700;
    const lim = { x: 0.95, top: 1 - (2 * I.top) / HH, bottom: -1 + (2 * I.bottom) / HH };
    const fit = (dir) => {
      let d = 6;
      for (let pass = 0; pass < 3; pass++) {
        for (d = 6; d < 700; d *= 1.02) {
          cam.position.copy(target).addScaledVector(dir, d); cam.lookAt(target); cam.updateMatrixWorld();
          if (pts.every((p) => { v.copy(p).project(cam); return Math.abs(v.x) < lim.x && v.y < lim.top && v.y > lim.bottom; })) break;
        }
        // centre the content on screen: shift the target by the offset of its projected bounds
        let x0 = 1, x1 = -1, y0 = 1, y1 = -1;
        for (const p of pts) { v.copy(p).project(cam); x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y); }
        const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2 - (lim.top + lim.bottom) / 2;
        if (Math.abs(cx) < 0.01 && Math.abs(cy) < 0.01) break;
        const hh = Math.tan((cam.fov * Math.PI) / 360) * d, hw = hh * cam.aspect;
        const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0), up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
        const shift = right.multiplyScalar(cx * hw).add(up.multiplyScalar(cy * hh)); shift.y = 0;
        target.add(shift);
      }
      return d;
    };
    // a steeper view in a tall panel, so a wide building is not a thin strip across the middle
    const asp = this.camera.aspect || 1.4, steep = Math.min(1, Math.max(0, (1.45 - asp) / 0.5));
    // and a lower one when the controls leave only a wide, short band (tablet), so it fills the width
    const low = Math.min(1, Math.max(0, ((this.W || 1) / Math.max(80, HH - I.top - I.bottom) - 2.1) / 1.6));
    const dir = new THREE.Vector3(0.12, 0.78 + 0.34 * steep - 0.32 * low, 0.62).normalize();
    const d = fit(dir), s = new THREE.Spherical().setFromVector3(dir), t1 = target.clone();
    const top = fit(new THREE.Vector3(0, 1, 0.0001).normalize());
    return { target: t1, topTarget: target.clone(), d, phi: s.phi, theta: s.theta, top };
  }

  frame0() {
    const o = this.ov = this.overview(), c = this.controls;
    this.camera.position.copy(o.target).add(new THREE.Vector3().setFromSphericalCoords(o.d, o.phi, o.theta));
    this.camera.lookAt(o.target);
    c.target.copy(o.target); c.maxDistance = o.d * 2.4; c.update();
    this.moved = false;
    const span = Math.max(this.layout.w, this.layout.h);
    this.fogNear = o.d * 1.15; this.fogFar = o.d * 2.6 + span;
    if (this.scene.fog) { this.scene.fog.near = this.fogNear; this.scene.fog.far = this.fogFar; }
    this.sunAt(o.target, o.d);
  }

  // Keep the shadow map tight around what the camera looks at, so close shots get crisp shadows.
  sunAt(t, d) {
    const { w, h } = this.layout;
    const rad = Math.min(Math.max(w, h) * 0.75 + 6, Math.max(5, d * 0.9));
    const sc = this.sun.shadow.camera;
    if (this._sunT && Math.abs(sc.right - rad) < rad * 0.08 && this._sunT.distanceTo(t) < rad * 0.08) return;
    this._sunT = t.clone();
    this.sun.target.position.copy(t);
    // light from behind and to the left of the default view: shadows fall toward the camera, where they read
    this.sun.position.set(t.x - rad * 0.7, rad * 1.45 + 4, t.z - rad * 0.55);
    Object.assign(sc, { left: -rad, right: rad, top: rad, bottom: -rad, near: 0.5, far: rad * 5 + 20 });
    sc.updateProjectionMatrix();
    this.shadowDirty = true;
    if (this.pipeline.gtao) this.pipeline.gtao.updateGtaoMaterial({ radius: Math.min(2.2, Math.max(0.3, d * 0.03)) });
  }

  setCameraPreset(name) {
    if (!this.layout) return;
    const o = this.ov || this.overview(), { w, h } = this.layout;
    this.rig.follow(null); this.moved = true;
    if (name === "overview") return this.rig.fly(o.target, { d: o.d, phi: o.phi, theta: o.theta });
    if (name === "top") return this.rig.fly(o.topTarget, { d: o.top, phi: 0.0001, theta: 0 });
    if (name === "docks" && this.docks.length) {
      const c = new THREE.Vector3(); let n = 0;
      for (const d of this.docks) for (const [x, y] of d.cells) { c.x += x + 0.5; c.z += y + 0.5; n++; }
      c.divideScalar(n); c.x -= w / 2; c.z -= h / 2;
      const side = this.docks[0].side, out = { b: [0, 1], t: [0, -1], l: [-1, 0], r: [1, 0] }[side];
      const tgt = c.clone().add(new THREE.Vector3(out[0], 0, out[1]).multiplyScalar(this.trailerL * 0.25));
      const theta = Math.atan2(-out[0], -out[1]);             // stand inside the building, looking out at the doors
      return this.rig.fly(tgt, { d: o.d * 0.5, phi: 0.95, theta });
    }
    if (name === "aisles") {
      let ax = 0, az = 0;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (isShelf(this.ch(x, y))) { if (isShelf(this.ch(x + 1, y))) ax++; if (isShelf(this.ch(x, y + 1))) az++; }
      const theta = ax >= az ? Math.PI / 2 + 0.25 : 0.25;    // look down the rack rows
      return this.rig.fly(new THREE.Vector3(0, 0, 0), { d: o.d * 0.55, phi: 1.12, theta });
    }
  }

  follow(id) {
    this.rig.follow(id || null);
    if (id) { const p = this.robotWorldPos(id); if (p) this.rig.fly(p, { d: Math.min(this.camDist(), 7.5), phi: Math.min(this.camPhi(), 0.95) }); this.moved = true; }
  }

  flyTo(entity, { follow = false } = {}) {
    if (!this.layout || !entity) return;
    const { w, h } = this.layout, o = this.ov || this.overview();
    this.moved = true; this.rig.follow(null);
    const at = (x, y) => new THREE.Vector3(x + 0.5 - w / 2, 0, y + 0.5 - h / 2);
    let p = null, d = 7;
    let track = null;
    if (entity.kind === "robot") { p = this.robotWorldPos(entity.id); d = 6; track = () => this.robotWorldPos(entity.id); if (p && follow) this.rig.follow(entity.id); }
    else if (entity.kind === "truck") {
      const D = this.docks.find((x) => x.id === entity.id) || this.docks.find((x) => entity.id && x.dock === String(entity.id).replace(/\D/g, ""));
      if (D) {
        const xs = D.cells.map((c) => c[0]), ys = D.cells.map((c) => c[1]), out = { b: [0, 1], t: [0, -1], l: [-1, 0], r: [1, 0] }[D.side];
        p = at((Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2).add(new THREE.Vector3(out[0], 0, out[1]).multiplyScalar(this.trailerL * 0.35));
        d = 8 + this.trailerL * 0.6;
      }
    } else if (entity.cell) { p = at(entity.cell[0], entity.cell[1]); d = 7; }
    else if (entity.kind === "aisle") {
      const a = (this.layout.aisles || []).find((x) => x.name === entity.id || x.name === `Aisle ${entity.id}`);
      if (a) { const c = a.cells[Math.floor(a.cells.length / 2)]; p = at(c[0], c[1]); d = Math.min(o.d * 0.6, 4 + a.cells.length * 0.6); }
    }
    if (!p) return this.setCameraPreset("overview");
    this.rig.fly(p, { d: Math.min(d, o.d), phi: Math.min(this.camPhi(), 0.9), track });
    this.dirty = true;
  }

  camDist() { return this.camera.position.distanceTo(this.controls.target); }
  camPhi() { return new THREE.Spherical().setFromVector3(this.camera.position.clone().sub(this.controls.target)).phi; }
  robotWorldPos(id) { const R = this.robots.get(id); if (!R) return null; return R.g.getWorldPosition(new THREE.Vector3()); }

  resize(force) {
    const p = this.canvas.parentElement.getBoundingClientRect();
    if (p.width < 10 || p.height < 10) return;
    const pw = Math.floor(p.width), ph = Math.floor(p.height);
    const sizeChanged = pw !== this.W || ph !== this.H;
    if (sizeChanged) this.inset = null;
    this.W = pw; this.H = ph;
    const pr = this.wantPr || this.pixelRatio(false);
    if (sizeChanged || force || pr !== this.pr) {
      this.pr = pr;
      this.renderer.setPixelRatio(pr); this.renderer.setSize(pw, ph, false);
      this.pipeline.setSize(pw, ph, pr);
      this.labels.setSize(pw, ph);
      this.camera.aspect = pw / ph; this.camera.updateProjectionMatrix();
    }
    if (this.layout && (!this.moved || !this.ov)) this.frame0();
    else if (this.layout) this.ov = this.overview();
    this.dirty = true;
  }
  pixelRatio(moving) {
    const dpr = window.devicePixelRatio || 1, T = this.tierCfg;
    return Math.min(dpr, moving ? T.prMoving : T.pr);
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
    c = at(0.45); if (c && this.robotAt(c)) return c;
    c = at(this.rackH / 2); if (c && isShelf(this.ch(...c))) return c;
    return at(0);
  }

  robotAt(cell) {
    if (!this.snap || !cell) return null;
    return this.snap.world.robots.find((r) => r.pos[0] === cell[0] && r.pos[1] === cell[1]) || null;
  }

  // ------------------------------------------------------------ pick marks and hover
  buildPools() {
    const n = 256;
    this.pSlot = new THREE.InstancedMesh(new THREE.BoxGeometry(1.02, 1, 1.02),
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.09, depthWrite: false, toneMapped: false }), n);
    this.pSlot.count = 0; this.pSlot.frustumCulled = false; this.pSlot.layers.set(OVERLAY); this.pSlot.renderOrder = 5;
    this.pSlot.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
    const frame = new THREE.RingGeometry(0.7, 0.725, 4, 1); frame.rotateZ(Math.PI / 4); frame.rotateX(-Math.PI / 2);
    this.pSlotEdge = new THREE.InstancedMesh(frame, new THREE.MeshBasicMaterial({ toneMapped: false, side: THREE.DoubleSide }), n);
    this.pSlotEdge.count = 0; this.pSlotEdge.frustumCulled = false; this.pSlotEdge.layers.set(OVERLAY);
    this.pSlotEdge.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
    this.hoverMesh = new THREE.Mesh(new THREE.RingGeometry(0.54, 0.66, 4), new THREE.MeshBasicMaterial({ color: "#1c2430", depthTest: false, transparent: true, opacity: 0.85 }));
    this.hoverMesh.rotation.x = -Math.PI / 2; this.hoverMesh.rotation.z = Math.PI / 4; this.hoverMesh.renderOrder = 8; this.hoverMesh.layers.set(OVERLAY);
    this.gDyn.add(this.pSlot, this.pSlotEdge, this.hoverMesh);
  }

  updateSlots() {
    const o = new THREE.Object3D(), col = new THREE.Color();
    let s = 0; const seen = new Set();
    for (const t of this.snap.fleet.tasks || []) {
      if (t.status === "picked" || s >= 256) continue;
      const k = t.slot.join(","); if (seen.has(k)) continue; seen.add(k);
      col.set(t.robot ? this.colours[t.robot] : "#ffffff");
      const vol = new THREE.Color(this.theme.blue).lerp(new THREE.Color("#ffffff"), 0.35);
      o.position.set(t.slot[0] + 0.5, this.rackH / 2 + 0.05, t.slot[1] + 0.5); o.scale.set(1, this.rackH + 0.12, 1); o.updateMatrix();
      this.pSlot.setMatrixAt(s, o.matrix); this.pSlot.setColorAt(s, vol);
      o.position.y = this.rackH + 0.12; o.scale.set(1, 1, 1); o.updateMatrix();
      this.pSlotEdge.setMatrixAt(s, o.matrix); this.pSlotEdge.setColorAt(s++, col);
    }
    for (const p of [this.pSlot, this.pSlotEdge]) { p.count = s; p.instanceMatrix.needsUpdate = true; p.instanceColor.needsUpdate = true; }
  }

  // ------------------------------------------------------------ frame probe (2 s), steps down a tier
  // runs for every warehouse that has no answer yet, unless the user or the URL chose the tier
  startProbe() {
    this.probe = null;
    if (this.tierInfo.forced || this.tierInfo.source !== "gpu") return;
    const known = autoTier(this.gpu, this.layout?.id);
    this.setQuality(known || "high", { store: false });
    if (known) return;
    this.probe = { t0: performance.now() + 1500, frames: [], tier: this.tierName };
  }
  runProbe(now, dt) {
    const P = this.probe;
    if (!P || now < P.t0 || document.hidden || this.kitWaiting || !this.snap) return false;
    if (now - P.t0 < 2000) return true;
    // frame cost measured with a 1-pixel read-back after each render (see frame()), so it includes the
    // GPU time that rAF intervals hide while the driver queues frames
    const f = P.frames.slice().sort((a, b) => a - b), med = f[Math.floor(f.length * 0.5)] || 16, fps = 1000 / (med + 2);
    const need = this.tierName === "high" ? 45 : 30;
    this.probeLog = (this.probeLog || []).concat([{ tier: this.tierName, fps: Math.round(fps) }]);
    if (fps < need && this.tierName !== "low") {
      this.setQuality(lower(this.tierName), { store: false });
      this.probe = { t0: performance.now() + 1200, frames: [] };
      return true;
    }
    this.probe = null; rememberAuto(this.tierName, this.gpu, this.layout?.id);
    return false;
  }

  // ------------------------------------------------------------ per frame
  frame(now) {
    const dt = Math.min(0.1, Math.max(0, (now - this.lastFrame) / 1000)); this.lastFrame = now;
    if (!this.active || !this.layout || !this.W) return;
    this.stats.frames++;
    if (this.labels.readControls(now)) this.dirty = true;
    // frame the overview once more when the forklift chips first appear, then leave the camera alone
    if (this.insetAt > 0 && now > this.insetAt) {
      this.insetAt = -1;
      const I = this.measureInset();
      if (!this.inset || Math.abs(I.bottom - this.inset.bottom) > 8) { this.inset = I; this.resize(true); }
    }
    // camera
    const fid = this.rig.followId, fpos = fid ? this.robotWorldPos(fid) : null;
    const rigMoving = this.rig.update(dt, now, fpos, this.connected && !this.probe);
    this.camChanged = false;
    const ctrl = this.controls.update(dt);
    const camMoving = rigMoving || ctrl || this.camChanged;
    if (camMoving) { this.camMovingSince ||= now; this.camStill = 0; } else if (this.camMovingSince) { this.camMovingSince = 0; this.camStill = now; }
    // forklifts: move = something drives or lifts; busy = an effect pulses or flows; stat = static things
    // changed (doors, restocked slots) so the shadow map must be redrawn
    let busy = false, move = false, stat = false;
    if (this.snap) {
      const rt = this.clock.at(now), positions = this.positions || (this.positions = new Map());
      for (const r of this.snap.world.robots) {
        const R = this.robots.get(r.id), tr = this.tracks.get(r.id); if (!R || !tr) continue;
        const p = tr.sample(rt); if (!p) continue;
        const f = this.fleetById.get(r.id), al = this.robotAlerts?.get(r.id);
        // a picked pallet leaves its rack slot
        const had = this.wasLoaded.get(r.id);
        if (f && f.task) this.lastTask.set(r.id, f.task);
        if (r.load && had === false) {
          const t = this.tasksById.get(this.lastTask.get(r.id)) || (f && this.tasksById.get(f.task));
          if (t) this.world.takeFromSlot(t.slot, this.levelFor(t), now);
        }
        this.wasLoaded.set(r.id, !!r.load);
        move = R.animate(dt, now, {
          x: p.x, y: p.y, yaw: p.yaw, robot: r, load: !!r.load, battery: r.battery, selected: this._selected === r.id,
          liftTo: this.liftFor(r, f), liftTau: Math.max(0.06, this.tickMs / 1000 * 0.35), turnTau: Math.max(0.04, this.tickMs / 1000 * 0.25),
          alertRobot: al?.severity, alertBattery: al?.battery, announced: this.announced === r.id,
        }) || move;
        positions.set(r.id, [p.x, p.y]);
        if (r.offline || r.broken || r.status === "charging" || r.status === "blocked" || al) busy = true;
      }
      busy = this.routes.animate(dt, now, positions, this._selected, this.focusTruck) || busy;
    }
    const trucks = this.world.animateTrucks(dt, now);           // 2: doors or shutters moved, 1: a light pulses
    const slots = this.world.animateSlots(now), took = this.world.takeShadow();
    stat = trucks === 2 || slots || took;
    if (stat) this.shadowDirty = true;                          // kept until a frame actually redraws the shadows
    busy = trucks === 1 || busy;
    busy = this.alerts.animate(dt, now) || busy;
    const dist = this.camDist();
    const roofBusy = this.world.animateRoof(dt, dist, this.ov ? this.ov.d : dist, this.camera.position.y - this.root.position.y);
    // hover marker
    this.hoverMesh.visible = !!this._hover;
    if (this._hover) {
      const tall = isShelf(this.ch(...this._hover));
      this.hoverMesh.position.set(this._hover[0] + 0.5, tall ? this.rackH + 0.16 : 0.03, this._hover[1] + 0.5);
      this.hoverMesh.material.color.set({ obstacle: this.theme.orange, shelf: this.theme.rack, aisle: "#ffffff", select: this.theme.ink }[this.tool] || this.theme.ink);
    }
    // AO fades back in after the camera stops; pixel ratio drops while it moves (only matters on hi-dpi)
    const T = this.tierCfg;
    let aoK = 1;
    if (this.pipeline.gtao && !T.aoMoving && this.camStill) { aoK = Math.min(1, (now - this.camStill) / 280); if (aoK < 1) busy = true; else this.camStill = 0; }
    this.wantPr = this.pixelRatio(camMoving && now - this.camMovingSince > 250);
    if (this.wantPr !== this.pr) this.resize(true);
    const probing = this.runProbe(now, dt);
    // render on demand: something changed, something moves, or an ambient effect (flowing routes,
    // pulses) needs its next frame, which is capped at ~30 fps
    const gap = now - this.lastRender, motionGap = 1000 / T.motionFps - 4;
    const due = this.dirty || camMoving || roofBusy || probing || ((move || stat || this.shadowDirty) && gap > motionGap) || (busy && gap > 32);
    if (!due) return;
    this.dirty = false; this.lastRender = now;
    if (this.ov) this.sunAt(this.controls.target, dist);
    // shadows: the static site is drawn into the shadow map only when it changes, and kept; moving
    // forklifts are drawn on top of that copy at most shadowHz times a second (see shadowcache.js).
    // The probe counts as busy forklifts, so it pays the same shadow cost as a working floor.
    const robotShadow = (move || probing) && T.robotShadows && now - (this.lastShadow || 0) > 1000 / (T.shadowHz || 30) - 4;
    if (this.shadowDirty || !this.shadows.valid) { this.shadows.request("bake", [this.gRobots, this.gDyn]); this.shadowDirty = false; this.lastShadow = now; }
    else if (robotShadow) { this.shadows.request("overlay", [this.gRobots, this.gDyn]); this.lastShadow = now; }
    const sel = this._selected && this.robots.get(this._selected);
    const t0 = performance.now();
    this.renderer.info.reset();
    this.pipeline.render({ moving: camMoving, aoK, outline: sel && T.outline ? { color: this.theme.ink, strength: 1 } : null });
    if (this.labels.render(this.scene, this.camera, dist)) this.dirty = true;
    if (probing && this.probe) {
      const gl = this.renderer.getContext(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, this._px || (this._px = new Uint8Array(4)));
      this.probe.frames.push(performance.now() - t0);
    }
    this.stats.ms = performance.now() - t0;
    this.stats.renders++;
    const info = this.renderer.info.render; this.stats.calls = info.calls; this.stats.tris = info.triangles;
  }
}
