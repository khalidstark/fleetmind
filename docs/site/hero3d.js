// Hero: one forklift moving pallets between two stacks, on a dark floor. Drag to turn the view.
import * as THREE from "three";
import { OrbitControls } from "three/addons/OrbitControls.js";

const stage = document.querySelector(".stage");
const canvas = stage.querySelector("canvas");
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;

const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x000000, 13, 26);
const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 80);
camera.position.set(11.6, 6.9, 13.2);

const controls = new OrbitControls(camera, canvas);
controls.target.set(0, 0.9, 0);
controls.enableZoom = false; controls.enablePan = false; controls.enableDamping = true; controls.dampingFactor = 0.06;
controls.minPolarAngle = 0.55; controls.maxPolarAngle = 1.32;
controls.autoRotate = !still; controls.autoRotateSpeed = 0.35;

// ---------- light: one hard key from above, a warm rim from behind, a cool fill
const key = new THREE.DirectionalLight(0xffffff, 2.6);
key.position.set(4, 10, 5); key.castShadow = true;
key.shadow.mapSize.set(2048, 2048); key.shadow.bias = -0.0004; key.shadow.normalBias = 0.02;
Object.assign(key.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8, near: 1, far: 30 });
scene.add(key);
const rim = new THREE.DirectionalLight(0xffcf6a, 1.6); rim.position.set(-7, 4, -6); scene.add(rim);
const fill = new THREE.DirectionalLight(0x6f9fff, 0.35); fill.position.set(-6, 2, 7); scene.add(fill);

// ---------- floor: matte concrete, a faint square grid and painted lane edges
const floor = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), new THREE.MeshStandardMaterial({ color: 0x0c0c0c, roughness: 0.92 }));
floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; scene.add(floor);
let grid = null;
const hemi = new THREE.HemisphereLight(0x8fa3b8, 0x050505, 0.45); scene.add(hemi);
function theme() {                    // black floor at night, pale concrete by day
  const light = document.documentElement.dataset.theme === "light";
  floor.material.color.set(light ? 0xe9e9e6 : 0x0c0c0c);
  scene.fog.color.set(light ? 0xffffff : 0x000000);
  hemi.intensity = light ? 1.1 : 0.45; hemi.groundColor.set(light ? 0xbdbdb8 : 0x050505);
  renderer.toneMappingExposure = light ? 0.95 : 1.05;
  if (grid) { scene.remove(grid); grid.geometry.dispose(); }
  grid = new THREE.GridHelper(40, 40, light ? 0xc9c9c5 : 0x2a2a2a, light ? 0xd8d8d4 : 0x1a1a1a);
  grid.position.y = 0.002; grid.material.transparent = true; grid.material.opacity = 0.7; scene.add(grid);
}
theme(); document.addEventListener("themechange", theme);
const paint = new THREE.MeshBasicMaterial({ color: 0xf2b705, transparent: true, opacity: 0.55 });
for (const z of [-1.25, 1.25]) for (let x = -7; x <= 7; x += 0.9) {
  const d = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.06), paint);
  d.rotation.x = -Math.PI / 2; d.position.set(x, 0.004, z); scene.add(d);
}
for (const s of [-1, 1]) {           // a painted bay frame under each stack
  const fr = new THREE.Mesh(new THREE.RingGeometry(0.98, 1.02, 4, 1), paint);
  fr.rotation.set(-Math.PI / 2, 0, Math.PI / 4); fr.scale.set(1.0, 0.86, 1); fr.position.set(s * 3.7, 0.004, 0); scene.add(fr);
}

// ---------- materials
const M = {
  body: new THREE.MeshStandardMaterial({ color: 0xf2b705, roughness: 0.45, metalness: 0.1 }),
  dark: new THREE.MeshStandardMaterial({ color: 0x1b1c1e, roughness: 0.7 }),
  tyre: new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.95 }),
  steel: new THREE.MeshStandardMaterial({ color: 0x6b7078, roughness: 0.38, metalness: 0.75 }),
  chrome: new THREE.MeshStandardMaterial({ color: 0xa8adb3, roughness: 0.25, metalness: 0.9 }),
  wood: new THREE.MeshStandardMaterial({ color: 0x8a6a45, roughness: 0.9 }),
  woodD: new THREE.MeshStandardMaterial({ color: 0x6b5034, roughness: 0.9 }),
  lamp: new THREE.MeshStandardMaterial({ color: 0xfff3d0, emissive: 0xfff3d0, emissiveIntensity: 2 }),
  beacon: new THREE.MeshStandardMaterial({ color: 0xff7a1a, emissive: 0xff6a00, emissiveIntensity: 2.5 }),
};
const box = new THREE.BoxGeometry(1, 1, 1);
function part(parent, mat, sx, sy, sz, x, y, z) {
  const m = new THREE.Mesh(box, mat); m.scale.set(sx, sy, sz); m.position.set(x, y, z);
  m.castShadow = true; m.receiveShadow = true; parent.add(m); return m;
}

// ---------- forklift (metres; forward is +x)
const truck = new THREE.Group(); scene.add(truck);
part(truck, M.body, 1.45, 0.52, 1.0, -0.05, 0.5, 0);                       // chassis
part(truck, M.dark, 1.47, 0.1, 1.04, -0.05, 0.22, 0);                      // skirt
const cw = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 0.72, 28, 1, false, Math.PI, Math.PI), M.body);
cw.position.set(-0.72, 0.62, 0); cw.castShadow = true; truck.add(cw);   // rounded counterweight
part(truck, M.dark, 0.36, 0.1, 0.6, -0.2, 0.81, 0);                       // seat
part(truck, M.dark, 0.09, 0.45, 0.58, -0.38, 1.04, 0);                   // seat back
part(truck, M.dark, 0.05, 0.42, 0.05, 0.22, 0.96, 0);                    // steering column
const wheel = new THREE.Mesh(new THREE.TorusGeometry(0.15, 0.025, 8, 24), M.dark);
wheel.rotation.set(0, Math.PI / 2, 0.55); wheel.position.set(0.18, 1.18, 0); truck.add(wheel);
for (const [x, z] of [[-0.6, -0.47], [-0.6, 0.47], [0.38, -0.47], [0.38, 0.47]]) part(truck, M.dark, 0.06, 1.3, 0.06, x, 1.4, z);
part(truck, M.dark, 1.06, 0.06, 1.0, -0.11, 2.06, 0);                     // overhead guard
for (const z of [-0.25, 0, 0.25]) part(truck, M.dark, 0.98, 0.03, 0.05, -0.11, 2.1, z);
const wheels = [];
for (const [x, z, r] of [[-0.55, -0.5, 0.24], [-0.55, 0.5, 0.24], [0.42, -0.52, 0.3], [0.42, 0.52, 0.3]]) {
  const w = new THREE.Group(); w.position.set(x, r, z); truck.add(w);
  const t = new THREE.Mesh(new THREE.CylinderGeometry(r, r, 0.22, 24), M.tyre); t.rotation.x = Math.PI / 2; t.castShadow = true; w.add(t);
  const h = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.55, r * 0.55, 0.23, 6), M.steel); h.rotation.x = Math.PI / 2; w.add(h);
  wheels.push({ w, r });
}
for (const z of [-0.38, 0.38]) { const l = new THREE.Mesh(new THREE.SphereGeometry(0.06, 12, 8), M.lamp); l.position.set(0.4, 1.95, z); truck.add(l); }
const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.09, 16, 10), M.beacon); beacon.position.set(-0.5, 2.17, 0); truck.add(beacon);
const beaconLight = new THREE.PointLight(0xff7a1a, 0, 5, 2); beaconLight.position.copy(beacon.position); truck.add(beaconLight);
// mast: fixed outer channels, an inner stage that rises at half speed, and the carriage with forks
for (const z of [-0.36, 0.36]) part(truck, M.steel, 0.1, 2.3, 0.08, 0.78, 1.25, z);
for (const y of [0.2, 2.35]) part(truck, M.steel, 0.08, 0.08, 0.8, 0.78, y, 0);
const inner = new THREE.Group(); truck.add(inner);
for (const z of [-0.27, 0.27]) part(inner, M.chrome, 0.07, 2.2, 0.06, 0.84, 1.2, z);
part(inner, M.steel, 0.06, 0.07, 0.6, 0.84, 2.3, 0);
const lift = new THREE.Group(); truck.add(lift);
part(lift, M.dark, 0.06, 0.5, 0.86, 0.9, 0.3, 0);                          // carriage plate
for (const z of [-0.36, -0.12, 0.12, 0.36]) part(lift, M.dark, 0.04, 0.6, 0.04, 0.9, 0.85, z);   // load backrest
part(lift, M.dark, 0.04, 0.04, 0.8, 0.9, 1.15, 0);
for (const z of [-0.26, 0.26]) {                                           // forks
  part(lift, M.steel, 1.12, 0.05, 0.13, 1.48, 0.025, z);
  part(lift, M.steel, 0.05, 0.42, 0.13, 0.94, 0.21, z);
}

// ---------- pallets with cartons (1.2 m long along x, 1.0 m wide, 1.05 m tall loaded)
const H = 1.05;
const cartonMats = [0x7d6a4f, 0x86734f, 0x75634a, 0x8b7856].map(c => new THREE.MeshStandardMaterial({ color: c, roughness: 0.93 }));
const tape = new THREE.MeshStandardMaterial({ color: 0x3b3227, roughness: 0.8 });
function pallet(seed) {
  const g = new THREE.Group();
  for (const z of [-0.45, 0, 0.45]) part(g, M.woodD, 1.2, 0.1, 0.12, 0, 0.075, z);          // blocks/stringers
  for (const z of [-0.45, 0, 0.45]) part(g, M.wood, 1.2, 0.022, 0.13, 0, 0.011, z);          // bottom boards
  for (let i = 0; i < 6; i++) part(g, M.wood, 0.16, 0.024, 1.0, -0.5 + i * 0.2, 0.137, 0);    // deck boards
  let k = seed;
  for (let ix = 0; ix < 2; ix++) for (let iz = 0; iz < 2; iz++) for (let iy = 0; iy < 2; iy++) {
    const c = part(g, cartonMats[(k++) % 4], 0.57, 0.43, 0.48, -0.29 + ix * 0.58, 0.37 + iy * 0.44, -0.245 + iz * 0.49);
    part(g, tape, 0.575, 0.03, 0.06, c.position.x, c.position.y + 0.2, c.position.z);
  }
  return g;
}
const SA = 3.7, FORK = 1.48;                 // stack x, fork centre ahead of the truck centre
const stacks = { "-1": [], "1": [] };
for (let i = 0; i < 3; i++) { const p = pallet(i); p.position.set(-SA, i * H, 0); scene.add(p); stacks["-1"].push(p); }

// ---------- motion: a queue of eased moves over one state
const S = { x: -SA + FORK + 1.8, yaw: Math.PI, lift: 0.1 };
let facing = -1, from = -1, yaw = Math.PI;
const queue = []; let cur = null;
const ease = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
const step = (d, to, end) => queue.push({ d, to, end });

function plan() {
  const s = from, d = -from, n = stacks[s].length, m = stacks[d].length;
  const pickY = (n - 1) * H + 0.045, placeY = m * H;
  if (facing !== s) { step(0.7, { lift: 0.1 }); yaw += Math.PI; step(1.9, { yaw }); facing = s; }
  step(1.6, { x: s * (SA - FORK - 0.9), lift: pickY });
  step(1.3, { x: s * (SA - FORK) });
  step(0.8, { lift: pickY + 0.12 }, () => lift.attach(stacks[s].pop()));
  step(1.4, { x: s * (SA - FORK - 1.8) });
  step(0.9, { lift: 0.27 });
  yaw += Math.PI; step(1.9, { yaw }); facing = d;
  step(2.6, { x: d * (SA - FORK - 0.9), lift: placeY + 0.21 });
  step(1.2, { x: d * (SA - FORK) });
  step(0.7, { lift: placeY + 0.165 }, () => {
    const p = lift.children[lift.children.length - 1]; scene.attach(p);
    p.position.set(d * SA, placeY, 0); p.rotation.set(0, 0, 0); stacks[d].push(p);
  });
  step(0.4, { lift: placeY + 0.045 });
  step(1.4, { x: d * (SA - FORK - 1.8) });
  step(0.8, { lift: 0.1 });
  if (stacks[s].length === 0) from = d;   // stack empty: start carrying the other way
}

function update(dt) {
  if (!cur) {
    if (!queue.length) plan();
    cur = queue.shift(); cur.t = 0; cur.from = {};
    for (const k in cur.to) cur.from[k] = S[k];
  }
  cur.t += dt;
  const k = Math.min(1, cur.t / cur.d), e = ease(k), px = S.x;
  for (const f in cur.to) S[f] = cur.from[f] + (cur.to[f] - cur.from[f]) * e;
  const dx = S.x - px;
  for (const { w, r } of wheels) w.rotation.z -= (dx * Math.cos(S.yaw)) / r;
  if (k >= 1) { cur.end && cur.end(); cur = null; }
}

function pose() {
  truck.position.x = S.x; truck.rotation.y = S.yaw;
  lift.position.y = S.lift; inner.position.y = Math.max(0, S.lift - 0.2) * 0.5;
}

// ---------- sizing: the scene sits right of the copy on wide screens
function resize() {
  const w = stage.clientWidth, h = stage.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  const wide = w > 980;
  camera.setViewOffset(w, h, wide ? -w * 0.31 : 0, wide ? h * 0.05 : h * 0.02, w, h);
  camera.fov = wide ? 30 : 34;
  camera.updateProjectionMatrix();
}
addEventListener("resize", resize); resize();

// ---------- loop: paused while the hero is off screen
let visible = true, last = 0, clock = 0;
new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) requestAnimationFrame(frame); }).observe(stage);
function frame(now) {
  const dt = Math.min(0.05, (now - (last || now)) / 1000); last = now;
  if (!still) { clock += dt; update(dt); }
  pose();
  const pulse = Math.max(0, Math.sin(clock * 6));
  beaconLight.intensity = still ? 0 : pulse * 2.2; M.beacon.emissiveIntensity = 0.8 + pulse * 2.4;
  controls.update();
  renderer.render(scene, camera);
  if (visible) requestAnimationFrame(frame); else last = 0;
}
pose(); requestAnimationFrame(frame);
stage.classList.add("ready");
