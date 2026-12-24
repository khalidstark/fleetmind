// Forklift models. Both the detailed Blender model (tools/models/forklift.py) and the simple light-view
// model are turned into the same "kit": a handful of merged meshes per moving part (body, lift, load,
// beacon, front and rear axles), so one forklift costs ~25 draw calls instead of ~160.
import * as THREE from "three";
import { merge, blobTexture, glowTexture, OVERLAY, SELECT, damp, clamp } from "./util.js";

// The truck turns about the middle of its footprint and stays inside a circle ~0.95 squares wide, so two
// trucks one square apart never touch, even while one spins on the spot. Forward is +x.
const FOOT = 0.9;

let _kitGlb = null;
export async function loadGlbKit(url = "models/forklift.glb") {
  if (_kitGlb) return _kitGlb;
  const { GLTFLoader } = await import("../vendor/jsm/loaders/GLTFLoader.js");
  const gltf = await new GLTFLoader().loadAsync(url);
  const model = gltf.scene, L = 3.37, s = FOOT / L, ox = -0.225 * s;      // 3.37 m nose to fork tips
  model.updateMatrixWorld(true);
  const groups = { base: new Map(), lift: new Map(), load: new Map(), beacon: new Map(), front: new Map(), rear: new Map() };
  const pivots = {};
  const node = (n) => model.getObjectByName(n);
  const anchor = { Lift: "lift", Load: "load", Beacon: "beacon", Front1: "front", "Front-1": "front", Rear1: "rear", "Rear-1": "rear" };
  // pivots in world units (model scaled and shifted to the turning centre)
  const P = (o) => new THREE.Vector3().setFromMatrixPosition(o.matrixWorld).multiplyScalar(s).add(new THREE.Vector3(ox, 0, 0));
  pivots.front = P(node("Front1")); pivots.front.z = 0; pivots.rear = P(node("Rear1")); pivots.rear.z = 0;
  pivots.beacon = P(node("Beacon"));
  pivots.base = new THREE.Vector3(); pivots.lift = new THREE.Vector3(); pivots.load = new THREE.Vector3();
  const scaleM = new THREE.Matrix4().makeTranslation(ox, 0, 0).multiply(new THREE.Matrix4().makeScale(s, s, s));
  const mats = {};
  model.traverse((o) => {
    if (!o.isMesh) return;
    let a = o.parent, key = "base";
    while (a && a !== model) { if (anchor[a.name]) { key = anchor[a.name]; break; } a = a.parent; }
    // geometry in world units relative to the part's pivot
    const m = scaleM.clone().multiply(o.matrixWorld);
    const pv = pivots[key];
    m.premultiply(new THREE.Matrix4().makeTranslation(-pv.x, -pv.y, -pv.z));
    const g = o.geometry.clone(); g.applyMatrix4(m);
    const name = o.material.name || "Dark";
    mats[name] ||= o.material;
    const list = groups[key].get(name) || []; list.push(g); groups[key].set(name, list);
  });
  const out = { kind: "glb", pivots, materials: mats, liftScale: 1, wheelR: { front: 0.27 * s, rear: 0.2 * s } };
  for (const [k, map] of Object.entries(groups)) out[k] = [...map.entries()].map(([mat, parts]) => {
    const geo = merge(parts); geo.userData.shared = true; geo.computeBoundingSphere(); return { geo, mat };
  });
  // shared materials, tuned for the scene's lighting
  for (const [n, m] of Object.entries(mats)) {
    m.userData.shared = true;
    if (m.emissive && m.emissiveIntensity) m.emissiveIntensity = Math.min(m.emissiveIntensity, 2.5);
    if (n === "Glass") { m.roughness = 0.08; m.metalness = 0.4; }
    if (n === "Chrome") m.envMapIntensity = 1.4;
  }
  _kitGlb = out;
  return out;
}

// The light view's forklift, built from boxes, in the same kit form (world units, forward +x).
let _kitSimple = null;
export function simpleKit() {
  if (_kitSimple) return _kitSimple;
  const box = (sx, sy, sz, x, y, z) => { const g = new THREE.BoxGeometry(sx, sy, sz); g.translate(x, y, z); return g; };
  const cyl = (r, h, x, y, z, axis = "y", seg = 14) => { const g = new THREE.CylinderGeometry(r, r, h, seg); if (axis === "z") g.rotateX(Math.PI / 2); g.translate(x, y, z); return g; };
  const k = 0.7, ox = -0.09 * k, S = (g) => { g.scale(k, k, k); g.translate(ox, 0, 0); return g; };
  const base = {
    Body: [box(0.52, 0.26, 0.5, -0.04, 0.3, 0)],
    Weight: [(() => { const g = new THREE.CylinderGeometry(0.25, 0.25, 0.34, 20, 1, false, Math.PI, Math.PI); g.translate(-0.3, 0.33, 0); return g; })(), box(0.16, 0.34, 0.5, -0.32, 0.33, 0)],
    Accent: [box(0.3, 0.05, 0.505, -0.04, 0.36, 0), box(0.48, 0.03, 0.04, -0.07, 1.0, 0.23), box(0.48, 0.03, 0.04, -0.07, 1.0, -0.23)],
    Dark: [box(0.5, 0.05, 0.52, -0.04, 0.16, 0), box(0.48, 0.02, 0.5, -0.07, 0.985, 0),
      ...[[-0.28, -0.22], [-0.28, 0.22], [0.14, -0.22], [0.14, 0.22]].map(([x, z]) => box(0.03, 0.56, 0.03, x, 0.7, z))],
    Steel: [box(0.05, 1.2, 0.05, 0.25, 0.64, -0.14), box(0.05, 1.2, 0.05, 0.25, 0.64, 0.14), ...[0.3, 0.75, 1.2].map((y) => box(0.04, 0.04, 0.3, 0.25, y, 0))],
  };
  const lift = { Steel: [box(0.44, 0.025, 0.07, 0.5, 0.0125, -0.13), box(0.44, 0.025, 0.07, 0.5, 0.0125, 0.13), box(0.03, 0.2, 0.07, 0.295, 0.1, -0.13), box(0.03, 0.2, 0.07, 0.295, 0.1, 0.13), box(0.03, 0.04, 0.4, 0.29, 0.2, 0), box(0.02, 0.34, 0.36, 0.29, 0.38, 0)] };
  const load = { WoodDark: [box(0.42, 0.05, 0.44, 0.52, 0.05, 0)], Carton: [box(0.4, 0.32, 0.42, 0.52, 0.235, 0)], Tape: [box(0.401, 0.04, 0.421, 0.52, 0.31, 0)] };
  const front = { Rubber: [cyl(0.13, 0.1, 0.14, 0, 0.25, "z"), cyl(0.13, 0.1, 0.14, 0, -0.25, "z")].map((g) => { g.translate(-0.14, 0, 0); return g; }) };
  const rear = { Rubber: [cyl(0.1, 0.1, 0, 0, 0.24, "z"), cyl(0.1, 0.1, 0, 0, -0.24, "z")] };
  const beacon = { Amber: [new THREE.SphereGeometry(0.07, 12, 8)] };
  const pack = (o) => Object.entries(o).map(([mat, parts]) => { const geo = merge(parts.map(S)); geo.userData.shared = true; geo.computeBoundingSphere(); return { geo, mat }; });
  // pivots: front axle at (0.14, 0.13), rear at (-0.26, 0.1), beacon on the roof (model units * k)
  const v = (x, y) => new THREE.Vector3(x * k + ox, y * k, 0);
  const frontParts = Object.entries(front).map(([mat, parts]) => { const geo = merge(parts.map((g) => { g.scale(k, k, k); return g; })); geo.userData.shared = true; return { geo, mat }; });
  const rearParts = Object.entries(rear).map(([mat, parts]) => { const geo = merge(parts.map((g) => { g.scale(k, k, k); return g; })); geo.userData.shared = true; return { geo, mat }; });
  const beaconParts = Object.entries(beacon).map(([mat, parts]) => { const geo = merge(parts.map((g) => { g.scale(k, k, k); return g; })); geo.userData.shared = true; return { geo, mat }; });
  _kitSimple = {
    kind: "simple", base: pack(base), lift: pack(lift), load: pack(load), front: frontParts, rear: rearParts, beacon: beaconParts,
    pivots: { front: v(0.14, 0.13), rear: v(-0.26, 0.1), beacon: v(-0.09, 1.07), lift: new THREE.Vector3(), load: new THREE.Vector3() },
    materials: {}, liftScale: 1, wheelR: { front: 0.13 * k, rear: 0.1 * k },
  };
  return _kitSimple;
}

// Shared materials for the simple kit (and fallbacks for any name the glb lacks).
export function kitMaterials(kit, theme, pbr) {
  const M = (p) => (pbr ? new THREE.MeshStandardMaterial({ roughness: 0.6, metalness: 0, ...p }) : new THREE.MeshLambertMaterial({ color: p.color, emissive: p.emissive || 0x000000 }));
  const fallback = {
    Body: M({ color: theme.body, roughness: 0.34 }), Weight: M({ color: theme.weight, roughness: 0.42 }), Accent: M({ color: "#888888", roughness: 0.35 }), Dark: M({ color: "#23272e" }),
    Steel: M({ color: "#6b727c", metalness: 0.6, roughness: 0.4 }), Rubber: M({ color: "#141518", roughness: 0.9 }),
    WoodDark: M({ color: "#9b7646", roughness: 0.9 }), Carton: M({ color: "#c69a5f", roughness: 0.85 }), Tape: M({ color: "#e8e0c8" }),
  };
  const out = {};
  for (const [n, m] of Object.entries(fallback)) { m.userData.shared = true; out[n] = m; }
  for (const [n, m] of Object.entries(kit.materials)) out[n] = m;
  if (out.Body.color) out.Body.color.set(theme.body);
  if (out.Weight && out.Weight.color) out.Weight.color.set(theme.weight);
  return out;
}

const _ringGeo = new THREE.RingGeometry(0.5, 0.6, 48); _ringGeo.userData.shared = true;
const _blobGeo = new THREE.PlaneGeometry(1, 1); _blobGeo.rotateX(-Math.PI / 2); _blobGeo.userData.shared = true;
const _markGeo = new THREE.RingGeometry(0.62, 0.68, 48); _markGeo.rotateX(-Math.PI / 2); _markGeo.userData.shared = true;
const _batGeo = new THREE.RingGeometry(0.47, 0.53, 64, 1); _batGeo.rotateX(-Math.PI / 2); _batGeo.userData.shared = true;

// Ground arc showing the battery: its length is the charge left, turquoise when full, orange, then red.
function batteryMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: { frac: { value: 1 }, color: { value: new THREE.Color("#13b5b5") }, opacity: { value: 0 } },
    vertexShader: "varying vec2 vP; void main(){ vP = position.xz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: `uniform float frac; uniform vec3 color; uniform float opacity; varying vec2 vP;
      void main(){ float a = atan(vP.x, -vP.y) / 6.2831853 + 0.5; float on = step(a, frac);
        gl_FragColor = vec4(mix(vec3(0.5), color, on), opacity * mix(0.22, 1.0, on)); }`,
    transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
}

export class Forklift {
  constructor(kit, mats, robot, colour, theme, { shadows = true } = {}) {
    this.id = robot.id; this.colour = colour; this.kit = kit;
    const g = this.g = new THREE.Group();
    this.yawNode = new THREE.Group(); g.add(this.yawNode);
    this.rollNode = new THREE.Group(); this.yawNode.add(this.rollNode);
    // per-forklift materials: identity accent, status light bars, alert beacon
    this.accent = (mats.Accent || mats.Body).clone(); this.accent.color.set(colour); this.accent.userData.shared = false;
    if (this.accent.emissive) { this.accent.emissive.set(colour); this.accent.emissiveIntensity = 0.08; }
    this.status = mats.Status ? mats.Status.clone() : null;
    this.amber = (mats.Amber || new THREE.MeshBasicMaterial({ color: "#e8770e" })).clone();
    const own = { Accent: this.accent, Status: this.status, Amber: this.amber };
    const meshes = this.meshes = [];
    const build = (parts, parent) => { for (const p of parts) { const m = new THREE.Mesh(p.geo, own[p.mat] || mats[p.mat] || mats.Dark); m.castShadow = shadows; m.receiveShadow = true; parent.add(m); meshes.push(m); } };
    build(kit.base, this.rollNode);
    this.front = new THREE.Group(); this.front.position.copy(kit.pivots.front); this.rollNode.add(this.front); build(kit.front, this.front);
    this.rear = new THREE.Group(); this.rear.position.copy(kit.pivots.rear); this.rollNode.add(this.rear); build(kit.rear, this.rear);
    this.lift = new THREE.Group(); this.lift.position.copy(kit.pivots.lift); this.rollNode.add(this.lift); build(kit.lift, this.lift);
    this.load = new THREE.Group(); this.lift.add(this.load); build(kit.load, this.load);
    this.beacon = new THREE.Group(); this.beacon.position.copy(kit.pivots.beacon); this.rollNode.add(this.beacon); build(kit.beacon, this.beacon);
    for (const m of this.beacon.children) m.castShadow = false;
    // beacon glow (a camera-facing sprite, additive, overlay layer)
    this.glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture(), color: "#ff6a3d", blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
    this.glow.scale.setScalar(0.55); this.glow.position.copy(kit.pivots.beacon).add(new THREE.Vector3(0, 0.03, 0)); this.glow.layers.set(OVERLAY);
    this.rollNode.add(this.glow);
    // contact shadow, battery arc, alert halo: all overlays on the ground
    this.blob = new THREE.Mesh(_blobGeo, new THREE.MeshBasicMaterial({ map: blobTexture(), transparent: true, depthWrite: false, opacity: 0.5, color: 0x000000 }));
    this.blob.scale.set(1.05, 1, 0.78); this.blob.position.y = 0.004; this.blob.layers.set(OVERLAY); this.blob.renderOrder = -1;
    this.yawNode.add(this.blob);
    this.battery = new THREE.Mesh(_batGeo, batteryMaterial()); this.battery.position.y = 0.012; this.battery.layers.set(OVERLAY); g.add(this.battery);
    this.halo = new THREE.Mesh(_ringGeo, new THREE.MeshBasicMaterial({ color: "#d63a2f", transparent: true, depthWrite: false, opacity: 0 }));
    this.halo.rotation.x = -Math.PI / 2; this.halo.position.y = 0.015; this.halo.layers.set(OVERLAY); g.add(this.halo);
    this.haloGlow = new THREE.Mesh(_markGeo, new THREE.MeshBasicMaterial({ color: "#d63a2f", transparent: true, depthWrite: false, opacity: 0 }));
    this.haloGlow.position.y = 0.01; this.haloGlow.layers.set(OVERLAY); g.add(this.haloGlow);
    // state
    this.yaw = Math.atan2(-robot.heading[1], robot.heading[0]); this.yawNode.rotation.y = this.yaw;
    this.roll = 0; this.liftY = 0; this.wheel = 0; this.flick = 0; this.selected = false;
    this.place(robot.pos[0], robot.pos[1]);
    this.setTheme(theme);
  }

  place(x, y) { this.g.position.set(x + 0.5, 0, y + 0.5); this.px = x; this.py = y; }

  setTheme(theme) {
    this.blob.material.opacity = theme.name === "dark" ? 0.62 : 0.42;
    this.theme = theme;
  }

  setSelected(on) {
    if (this.selected === on) return;
    this.selected = on;
    for (const m of this.meshes) { if (on) m.layers.enable(SELECT); else m.layers.disable(SELECT); }
  }

  // dt in seconds. st: { x, y, yaw, moving, speed, robot, fleetRobot, liftTo, alerts }
  animate(dt, now, st) {
    const th = this.theme;
    // position and heading
    const dx = st.x - this.px, dy = st.y - this.py, dist = Math.hypot(dx, dy);
    this.place(st.x, st.y);
    let diff = st.yaw - this.yaw; diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    const turn = diff * damp(dt, st.turnTau);
    this.yaw += turn; this.yawNode.rotation.y = this.yaw;
    // lean a little into the turn when driving, and pitch back slightly under load
    const yawRate = dt > 0 ? turn / dt : 0, v = dt > 0 ? dist / dt : 0;
    const rollTo = clamp(-yawRate * v * 0.035, -0.06, 0.06);
    this.roll += (rollTo - this.roll) * damp(dt, 0.12);
    this.rollNode.rotation.x = this.roll;
    // wheels roll by the distance travelled (sign: forward along the truck's own +x)
    const fwd = dx * Math.cos(this.yaw) - dy * Math.sin(this.yaw);
    this.front.rotation.z -= fwd / this.kit.wheelR.front; this.rear.rotation.z -= fwd / this.kit.wheelR.rear;
    // forks: eased toward the height the job needs
    this.liftY += (st.liftTo - this.liftY) * damp(dt, st.liftTau);
    this.lift.position.y = this.kit.pivots.lift.y + this.liftY;
    this.load.visible = st.load;
    // lights
    const r = st.robot, broken = r.broken || r.status === "error", offline = r.offline || r.status === "offline";
    const blocked = r.status === "blocked" || st.alertRobot === "warning", charging = r.status === "charging";
    const crit = broken || st.alertRobot === "critical";
    const beaconOn = crit || offline || blocked || charging;
    this.beacon.visible = beaconOn;
    const pulse = 0.5 + 0.5 * Math.sin(now / 160);
    const bc = charging ? th.turquoise : offline ? "#8b93a0" : crit ? th.red : th.orange;
    this.amber.color.set(bc); if (this.amber.emissive) { this.amber.emissive.set(bc); this.amber.emissiveIntensity = offline ? 0.4 : 1.2 + 1.2 * pulse; }
    this.glow.visible = beaconOn && !offline;
    if (this.glow.visible) { this.glow.material.color.set(bc); this.glow.material.opacity = charging ? 0.3 : 0.2 + 0.3 * pulse; this.glow.scale.setScalar(0.3 + 0.12 * pulse); }
    if (this.status) {
      const sc = crit ? th.red : blocked ? th.orange : offline ? "#59616b" : charging ? th.turquoise : r.status === "idle" || r.status === "paused" ? "#5d7fae" : th.turquoise;
      this.status.color.set(sc); this.status.emissive.set(sc); this.status.emissiveIntensity = offline ? 0 : crit ? 0.9 + 0.9 * pulse : 0.8;
    }
    // red halo on a broken forklift
    const haloK = crit ? (now % 1100) / 1100 : 0;
    this.halo.visible = this.haloGlow.visible = crit && !st.announced;       // while the briefing rings it, one ring is enough
    if (crit) {
      this.halo.scale.setScalar(1 + haloK * 0.9); this.halo.material.opacity = 1 - haloK; this.halo.material.color.set(th.red);
      this.haloGlow.material.opacity = 0.7 + 0.3 * pulse; this.haloGlow.material.color.set(th.red);
    }
    // battery arc: shown when low, selected, or flagged by an alert
    const b = (st.battery ?? 100) / 100, showBat = st.selected || b < 0.3 || st.alertBattery || charging;
    const bm = this.battery.material.uniforms;
    bm.opacity.value += ((showBat ? 1 : 0) - bm.opacity.value) * damp(dt, 0.2);
    this.battery.visible = bm.opacity.value > 0.02;
    if (this.battery.visible) {
      bm.frac.value = clamp(b, 0.02, 1);
      const c = b > 0.5 ? new THREE.Color(th.turquoise) : b > 0.25 ? new THREE.Color(th.turquoise).lerp(new THREE.Color(th.orange), (0.5 - b) / 0.25) : new THREE.Color(th.orange).lerp(new THREE.Color(th.red), clamp((0.25 - b) / 0.15, 0, 1));
      bm.color.value.copy(c);
    }
    // offline: the truck flickers and greys out
    const vis = offline ? (Math.sin(now / 90) + Math.sin(now / 37) > -0.2) : true;
    this.rollNode.visible = vis || !offline;
    this.accent.color.set(offline ? "#7d8590" : this.colour);
    this.offline = offline;
    return dist > 1e-4 || Math.abs(diff) > 1e-3 || Math.abs(st.liftTo - this.liftY) > 1e-3 || Math.abs(this.roll) > 1e-3;
  }

  dispose() {
    this.accent.dispose(); this.status?.dispose(); this.amber.dispose();
    this.glow.material.dispose(); this.blob.material.dispose(); this.battery.material.dispose(); this.halo.material.dispose(); this.haloGlow.material.dispose();
    if (this.tag) this.tag.element.remove();
    this.g.removeFromParent(); this.g.clear();
  }
}
