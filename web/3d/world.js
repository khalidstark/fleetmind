// The static warehouse: floor with its painted markings, walls, racks and their loads, chargers,
// dock doors with levellers, and the trucks at the doors (instanced pallets in each trailer).
import * as THREE from "three";
import { shelfBlocks, dimSides } from "../render.js";
import { isShelf, isDock, hash, dispose, merge, blobTexture, OVERLAY, damp } from "./util.js";

const WALL_H = 0.95;
const FONT = '"Helvetica Neue",Helvetica,Arial,"Liberation Sans",sans-serif';
const CARTONS = ["#c9a26b", "#b98f5a", "#d4ae7a", "#c4a373", "#bd9461"];

export class World {
  constructor(view) {
    this.v = view;
    this.gStatic = new THREE.Group(); this.gTrucks = new THREE.Group(); this.gDims = new THREE.Group(); this.gRoof = new THREE.Group();
    view.root.add(this.gStatic, this.gTrucks, this.gDims, this.gRoof);
    this.trucks = []; this.slots = new Map(); this.taken = new Map();
  }

  get L() { return this.v.layout; }
  ch(x, y) { return (this.v.grid[y] || "")[x] || "#"; }
  shelfAt(x, y) { return isShelf(this.ch(x, y)); }
  free(x, y) { const c = this.ch(x, y); return c === "." || c === "c"; }

  mat(p) {
    const T = this.v.tierCfg;
    if (T.pbr) return new THREE.MeshStandardMaterial({ roughness: 0.75, metalness: 0, ...p });
    const { roughness, metalness, envMapIntensity, ...rest } = p;
    return new THREE.MeshLambertMaterial(rest);
  }

  // ------------------------------------------------------------ floor
  // Concrete slab with what a real floor has painted on it: lane lines along the rack faces, marked lanes
  // inside each truck door with chevrons on the sill, the staging area, charger bays and aisle numbers.
  // Returns the colour map and, for the dark theme, a glow map of the markings alone.
  floorTextures() {
    const { w, h } = this.L, th = this.v.theme, T = Math.max(32, Math.min(96, Math.floor(4096 / Math.max(w, h))));
    const mk = () => { const c = document.createElement("canvas"); c.width = w * T; c.height = h * T; return c; };
    const cv = mk(), c = cv.getContext("2d"), ecv = th.markEmissive ? mk() : null, e = ecv ? ecv.getContext("2d") : null;
    if (e) { e.fillStyle = "#000"; e.fillRect(0, 0, ecv.width, ecv.height); }
    const both = (fn) => { fn(c, false); if (e) fn(e, true); };
    c.fillStyle = th.floor; c.fillRect(0, 0, cv.width, cv.height);
    // broad mottling of a trowelled slab, then fine speckle and wear
    for (let i = 0; i < w * h * 0.25; i++) {
      const px = hash(i, 9.1) * cv.width, py = hash(4.7, i) * cv.height, r = T * (1.5 + hash(i, 2.2) * 4);
      const gr = c.createRadialGradient(px, py, 0, px, py, r), dark = hash(i, 5.5) > 0.5;
      gr.addColorStop(0, dark ? "rgba(30,34,40,.045)" : th.name === "dark" ? "rgba(255,255,255,.015)" : "rgba(255,255,255,.05)"); gr.addColorStop(1, "rgba(0,0,0,0)");
      c.fillStyle = gr; c.fillRect(px - r, py - r, r * 2, r * 2);
    }
    for (let i = 0; i < w * h * 9; i++) {
      const px = hash(i, 1.7) * cv.width, py = hash(2.3, i) * cv.height, r = hash(i, i * 0.37);
      c.fillStyle = r > 0.5 ? th.speckLight : th.speckDark;
      c.fillRect(px, py, T * (0.02 + r * 0.06), T * (0.02 + r * 0.06));
    }
    // tyre marks along the aisles, very faint
    c.strokeStyle = th.name === "dark" ? "rgba(0,0,0,.10)" : "rgba(40,44,50,.035)"; c.lineWidth = T * 0.12;
    for (const a of this.L.aisles || []) {
      if (a.cells.length < 2) continue;
      c.beginPath(); a.cells.forEach(([x, y], i) => { const px = (x + 0.5 + (hash(x, y) - 0.5) * 0.2) * T, py = (y + 0.5) * T; i ? c.lineTo(px, py) : c.moveTo(px, py); }); c.stroke();
    }
    c.strokeStyle = th.joint; c.lineWidth = Math.max(1.5, T / 36); c.beginPath();       // saw-cut slab joints
    for (let x = 3; x < w; x += 3) { c.moveTo(x * T, T); c.lineTo(x * T, (h - 1) * T); }
    for (let y = 3; y < h; y += 3) { c.moveTo(T, y * T); c.lineTo((w - 1) * T, y * T); }
    c.stroke();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const ch = this.ch(x, y), px = x * T, py = y * T;
      if (ch === "#") { c.fillStyle = th.wallCap; c.fillRect(px, py, T, T); continue; }
      if (isShelf(ch)) { c.fillStyle = th.rackShade; c.fillRect(px, py, T, T); continue; }
      if (isDock(ch)) {                                   // chevrons on the door sill: orange on ink, never yellow
        both((g, glow) => {
          g.fillStyle = glow ? "#000" : th.hazardBase; g.fillRect(px, py, T, T);
          g.save(); g.beginPath(); g.rect(px, py, T, T); g.clip();
          g.strokeStyle = glow ? "rgba(240,138,44,.55)" : th.hazard; g.lineWidth = T * 0.12;
          for (let i = -T; i < T * 2; i += T * 0.36) { g.beginPath(); g.moveTo(px + i, py + T); g.lineTo(px + i + T, py); g.stroke(); }
          g.restore();
        });
        continue;
      }
      if (ch === "c") {                                   // charger bay: turquoise box and a bolt
        both((g, glow) => {
          g.fillStyle = glow ? "rgba(38,179,179,.06)" : th.chargerFloor; g.fillRect(px + T * 0.06, py + T * 0.06, T * 0.88, T * 0.88);
          g.strokeStyle = glow ? "rgba(38,179,179,.4)" : th.charger; g.lineWidth = T * 0.05; g.strokeRect(px + T * 0.08, py + T * 0.08, T * 0.84, T * 0.84);
          g.fillStyle = glow ? "rgba(38,179,179,.4)" : th.charger; g.beginPath();
          const u = T / 11, cx = px + T / 2, cy = py + T / 2;
          g.moveTo(cx + u, cy - 3 * u); g.lineTo(cx - 2 * u, cy + 0.5 * u); g.lineTo(cx - 0.2 * u, cy + 0.5 * u);
          g.lineTo(cx - u, cy + 3 * u); g.lineTo(cx + 2 * u, cy - 0.5 * u); g.lineTo(cx + 0.2 * u, cy - 0.5 * u); g.closePath(); g.fill();
        });
      }
      // white lane line where the floor meets a rack face
      both((g, glow) => {
        g.fillStyle = glow ? "rgba(255,255,255,.12)" : th.laneLine;
        const t = Math.max(2, T * 0.06), m = T * 0.05;
        if (this.shelfAt(x - 1, y)) g.fillRect(px + m, py, t, T);
        if (this.shelfAt(x + 1, y)) g.fillRect(px + T - m - t, py, t, T);
        if (this.shelfAt(x, y - 1)) g.fillRect(px, py + m, T, t);
        if (this.shelfAt(x, y + 1)) g.fillRect(px, py + T - m - t, T, t);
      });
    }
    const st = this.L.staging;
    if (st) {
      const [x0, y0, x1, y1] = st;
      c.fillStyle = th.staging; c.fillRect((x0 + 0.3) * T, (y0 + 0.3) * T, (x1 - x0 + 0.4) * T, (y1 - y0 + 0.4) * T);
      both((g, glow) => {
        g.strokeStyle = glow ? "rgba(110,170,255,.25)" : th.stagingLine; g.lineWidth = T * 0.06; g.setLineDash([T * 0.5, T * 0.3]);
        g.strokeRect((x0 + 0.3) * T, (y0 + 0.3) * T, (x1 - x0 + 0.4) * T, (y1 - y0 + 0.4) * T); g.setLineDash([]);
      });
      c.font = `500 ${T * 1.1}px ${FONT}`; c.textAlign = "center"; c.textBaseline = "middle"; c.fillStyle = th.mark;
      c.fillText("Staging", (x0 + x1 + 1) / 2 * T, (y0 + (y1 - y0) * 0.36) * T);
    }
    c.textAlign = "center"; c.textBaseline = "middle";
    for (const d of this.v.docks) {                         // a marked lane inside each door
      const xs = d.cells.map((p) => p[0]), ys = d.cells.map((p) => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      const [dx, dy] = { b: [0, -1], t: [0, 1], l: [1, 0], r: [-1, 0] }[d.side];
      let depth = 0;
      while (depth < 3 && d.cells.every(([x, y]) => this.free(x + dx * (depth + 1), y + dy * (depth + 1)))) depth++;
      if (!depth) continue;
      const ax = dx ? (dx > 0 ? x1 + 1 : x0 - depth) : x0, ay = dy ? (dy > 0 ? y1 + 1 : y0 - depth) : y0;
      const aw = dx ? depth : x1 - x0 + 1, ah = dy ? depth : y1 - y0 + 1;
      both((g, glow) => {
        g.strokeStyle = glow ? "rgba(240,138,44,.45)" : th.hazard; g.lineWidth = T * 0.07;
        g.strokeRect((ax + 0.1) * T, (ay + 0.1) * T, (aw - 0.2) * T, (ah - 0.2) * T);
      });
      c.font = `500 ${T * Math.min(aw, ah) * 0.55}px ${FONT}`; c.fillStyle = th.mark;
      c.fillText(d.dock, (ax + aw / 2) * T, (ay + ah / 2 + 0.04) * T);
    }
    c.font = `500 ${T * 0.55}px ${FONT}`; c.fillStyle = th.markStrong;
    for (const a of this.L.aisles || []) {
      const ends = a.cells.length > 5 ? [a.cells[0], a.cells[a.cells.length - 1]] : [a.cells[0]];
      for (const [x, y] of ends) c.fillText(a.name.replace("Aisle ", ""), (x + 0.5) * T, (y + 0.55) * T);
    }
    const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = this.v.renderer.capabilities.getMaxAnisotropy();
    let etex = null;
    if (ecv) { etex = new THREE.CanvasTexture(ecv); etex.colorSpace = THREE.SRGBColorSpace; etex.anisotropy = tex.anisotropy; }
    return { tex, etex };
  }

  instanced(geo, mat, list, { shadow = true, receive = true, parent = this.gStatic } = {}) {
    if (!list.length) return null;
    const m = new THREE.InstancedMesh(geo, mat, list.length), o = new THREE.Object3D(), col = new THREE.Color();
    list.forEach((it, i) => {
      o.position.set(it.x, it.y, it.z); o.rotation.set(0, it.ry || 0, 0); o.scale.set(it.sx ?? 1, it.sy ?? 1, it.sz ?? 1); o.updateMatrix(); m.setMatrixAt(i, o.matrix);
      if (it.c) m.setColorAt(i, col.set(it.c));
    });
    m.castShadow = shadow; m.receiveShadow = receive;
    m.computeBoundingSphere();
    parent.add(m);
    return m;
  }

  build() {
    dispose(this.gStatic); this.slots.clear(); this.taken.clear();
    const v = this.v, th = v.theme, { w, h } = this.L, box = new THREE.BoxGeometry(1, 1, 1), H = v.rackH, pitch = v.pitch;
    // yard: large ground fading into the background (fog does the fade)
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(w + 400, h + 400), this.mat({ color: v.tierCfg.pbr ? th.yard : th.yardFlat, roughness: 0.95 }));
    ground.rotation.x = -Math.PI / 2; ground.position.set(w / 2, -0.03, h / 2); ground.receiveShadow = true;
    const { tex, etex } = this.floorTextures();
    const fm = this.mat({ map: tex, roughness: th.floorRough, metalness: 0, ...(etex ? { emissiveMap: etex, emissive: new THREE.Color("#ffffff"), emissiveIntensity: th.markEmissive } : {}) });
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(w, h), fm);
    floor.rotation.x = -Math.PI / 2; floor.position.set(w / 2, 0, h / 2); floor.receiveShadow = true;
    this.floor = floor;
    this.gStatic.add(ground, floor);
    // the yard: a painted bay either side of each trailer, so the trucks stand on something
    const bays = [], out = { b: [0, 1], t: [0, -1], l: [-1, 0], r: [1, 0] }, len = v.trailerL + 1.6;
    for (const d of v.docks) {
      const xs = d.cells.map((p) => p[0]), ys = d.cells.map((p) => p[1]), [ox, oz] = out[d.side];
      const x0 = Math.min(...xs), x1 = Math.max(...xs) + 1, z0 = Math.min(...ys), z1 = Math.max(...ys) + 1;
      for (const s of [0, 1]) bays.push(oz
        ? { x: s ? x1 + 0.12 : x0 - 0.12, y: -0.02, z: (oz > 0 ? z1 : z0) + oz * (0.15 + len / 2), sx: 0.05, sy: 0.01, sz: len }
        : { x: (ox > 0 ? x1 : x0) + ox * (0.15 + len / 2), y: -0.02, z: s ? z1 + 0.12 : z0 - 0.12, sx: len, sy: 0.01, sz: 0.05 });
    }
    this.instanced(box, new THREE.MeshBasicMaterial({ color: th.bay, toneMapped: false }), bays, { shadow: false, receive: false });

    const racks = this.L.racks || null;
    let hottest = 1;
    if (racks) for (const r of Object.values(racks)) hottest = Math.max(hottest, r.picks);
    const walls = [], caps = [], plinths = [], posts = [], ties = [], beams = [], feet = [], pallets = [], guards = [], bars = [];
    const loads = { carton: [], wrap: [], tote: [] };
    const chargers = [], chargerLights = [];
    const D = 0.74;                                            // rack depth, front post to back post
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const ch = this.ch(x, y), cx = x + 0.5, cz = y + 0.5;
      if (ch === "#") {
        walls.push({ x: cx, y: WALL_H / 2 + 0.09, z: cz, sy: WALL_H - 0.18 + 0.001 });
        plinths.push({ x: cx, y: 0.1, z: cz, sy: 0.2, sx: 1.0, sz: 1.0 });
        caps.push({ x: cx, y: WALL_H + 0.025, z: cz, sy: 0.05, sx: 1.02, sz: 1.02 });
      } else if (ch === "c") {
        // charger: a slim pillar against the bay corner with a turquoise light strip
        const wx = this.ch(x - 1, y) === "#" ? -1 : this.ch(x + 1, y) === "#" ? 1 : 0, wz = this.ch(x, y - 1) === "#" ? -1 : this.ch(x, y + 1) === "#" ? 1 : (wx ? 0 : -1);
        const px = cx + wx * 0.36, pz = cz + wz * 0.36;
        chargers.push({ x: px, y: 0.42, z: pz, sx: 0.2, sy: 0.84, sz: 0.2 });
        chargerLights.push({ x: px - wx * 0.105, y: 0.52, z: pz - wz * 0.105, sx: wx ? 0.012 : 0.12, sy: 0.36, sz: wz ? 0.012 : 0.12 });
      } else if (isShelf(ch)) {
        let runX = 1, runZ = 1;
        for (let k = 1; this.shelfAt(x + k, y); k++) runX++;
        for (let k = 1; this.shelfAt(x - k, y); k++) runX++;
        for (let k = 1; this.shelfAt(x, y + k); k++) runZ++;
        for (let k = 1; this.shelfAt(x, y - k); k++) runZ++;
        const alongX = runX > runZ, U = alongX ? [1, 0] : [0, 1], V = alongX ? [0, 1] : [1, 0];
        const back = (s) => this.shelfAt(x + V[0] * s, y + V[1] * s);
        const lean = back(1) && !back(-1) ? -0.08 : back(-1) && !back(1) ? 0.08 : 0;
        const P = (u, vv, yy, su, sy, sv, c) => ({
          x: cx + U[0] * u + V[0] * (vv + lean), y: yy, z: cz + U[1] * u + V[1] * (vv + lean),
          sx: alongX ? su : sv, sy, sz: alongX ? sv : su, c });
        const first = !this.shelfAt(x - U[0], y - U[1]), last = !this.shelfAt(x + U[0], y + U[1]);
        const frames = [first ? -0.46 : -0.5]; if (last) frames.push(0.46);
        for (const u of frames) {
          for (const vv of [-D / 2, D / 2]) { posts.push(P(u, vv, H / 2, 0.05, H, 0.06)); feet.push(P(u, vv, 0.01, 0.1, 0.02, 0.12)); }
          for (let yy = 0.16; yy < H - 0.05; yy += pitch * 0.42) ties.push(P(u, 0, yy, 0.025, 0.025, D));
          if (first && u === frames[0] || last && u === 0.46) for (const vv of [-D / 2, D / 2]) guards.push(P(u + (u < 0 ? -0.05 : 0.05), vv, 0.16, 0.06, 0.32, 0.12));
        }
        for (let Lv = 1; Lv < v.levels; Lv++) for (const vv of [-D / 2, D / 2]) beams.push(P(0, vv, Lv * pitch - 0.04, 1, 0.08, 0.045));
        for (let Lv = 0; Lv < v.levels; Lv++) for (const u of [-0.25, 0.25]) {
          const r = hash(x * 3.1 + u * 9 + Lv * 7.7, y * 1.9 + Lv);
          if (r < 0.05 + Lv * 0.06) continue;                 // empty positions, more of them higher up
          const y0 = Lv * pitch, room = pitch - 0.2, hgt = room * (0.55 + 0.45 * hash(y + Lv * 3.3, x + u));
          pallets.push(P(u, 0, y0 + 0.035, 0.44, 0.07, 0.66));
          const kind = hash(x + u * 7, y * 2.1 + Lv * 5.3), t = kind < 0.56 ? "carton" : kind < 0.86 ? "wrap" : "tote";
          const c = t === "carton" ? CARTONS[Math.floor(hash(x + u * 5, y + Lv * 2.2) * CARTONS.length)]
            : t === "wrap" ? (hash(u + x, Lv) > 0.5 ? "#e9edf1" : "#dde3ea") : (hash(x, u + Lv) > 0.5 ? "#2f6fb5" : "#3a4350");
          const it = P(u, 0, y0 + 0.07 + hgt / 2, 0.42, hgt, 0.62, c);
          it.ry = (hash(x * 1.3 + u, y + Lv) - 0.5) * 0.06;
          const key = `${x},${y}`;
          const list = loads[t]; list.push(it);
          (this.slots.get(key) || this.slots.set(key, []).get(key)).push({ t, i: list.length - 1, level: Lv, it });
        }
        if (racks) {
          const info = racks[x + "," + y], k = info ? Math.min(1, info.picks / (hottest * 0.6)) : 0;
          const side = lean < 0 ? -1 : lean > 0 ? 1 : 0;
          bars.push(P(0, side * (D / 2 + 0.02), H + 0.03, 0.96, 0.05, 0.1, heat(k)));
        }
      }
    }
    const steel = { roughness: 0.42, metalness: 0.45 };
    this.instanced(box, this.mat({ color: th.wall, roughness: 0.85 }), walls);
    this.instanced(box, this.mat({ color: th.plinth, roughness: 0.9 }), plinths);
    this.instanced(box, this.mat({ color: th.wallCap, roughness: 0.6 }), caps, { shadow: false });
    this.instanced(box, this.mat({ color: th.rack, ...steel }), posts);
    this.instanced(box, this.mat({ color: th.rack, ...steel }), feet, { shadow: false });
    this.instanced(box, this.mat({ color: th.rackTie, ...steel }), ties, { shadow: false });
    this.instanced(box, this.mat({ color: th.beam, roughness: 0.38, metalness: 0.3 }), beams);
    this.instanced(box, this.mat({ color: th.name === "light" ? "#2c2e31" : "#5a5c60", roughness: 0.5 }), guards, { shadow: false });
    const pbr = v.tierCfg.pbr;
    this.palletGeo = pbr ? palletGeometry() : box;
    this.instanced(this.palletGeo, this.mat({ color: "#c49a62", roughness: 0.9 }), pallets);
    this.loadMeshes = {
      carton: this.instanced(pbr ? cartonGeometry() : box, this.mat({ color: "#ffffff", roughness: 0.85 }), loads.carton),
      wrap: this.instanced(pbr ? wrapGeometry() : box, this.mat({ color: "#ffffff", roughness: 0.28, metalness: 0.0, envMapIntensity: 1.3 }), loads.wrap),
      tote: this.instanced(pbr ? toteGeometry() : box, this.mat({ color: "#ffffff", roughness: 0.5 }), loads.tote),
    };
    if (bars.length) this.instanced(box, new THREE.MeshBasicMaterial({ color: "#ffffff", toneMapped: false }), bars, { shadow: false });
    this.instanced(box, this.mat({ color: "#e9ecef", roughness: 0.4, metalness: 0.2 }), chargers);
    this.chargerMat = this.mat({ color: th.charger, emissive: new THREE.Color(th.charger), emissiveIntensity: 0.9 });
    this.instanced(box, this.chargerMat, chargerLights, { shadow: false });
    this.buildRackLabels();
    this.buildRoof();
  }

  buildRackLabels() {
    const v = this.v;
    for (const o of this.rackLabels || []) v.labels.forget(o);
    this.rackLabels = [];
    // two racks standing back to back share one label, so a dense site does not get two chips on one spot
    const blocks = shelfBlocks(v.grid), used = new Set();
    const mate = (b) => blocks.find((q) => q !== b && !used.has(q) && ((q.x0 === b.x1 + 1 && q.y0 === b.y0 && q.y1 === b.y1) || (q.y0 === b.y1 + 1 && q.x0 === b.x0 && q.x1 === b.x1)));
    const mid = (b) => new THREE.Vector3((b.x0 + b.x1 + 1) / 2, v.rackH + 0.12, (b.y0 + b.y1 + 1) / 2);
    for (const b of blocks) {
      if (used.has(b)) continue;
      used.add(b);
      const q = mate(b); if (q) used.add(q);
      const o = v.labels.make("fm3d-rack", q ? `<span>${b.ch}</span><span>${q.ch}</span>` : b.ch, { fade: [1.25, 1.9], center: [0.5, 1] });
      o.position.copy(mid(b));
      if (q) { o.position.lerp(mid(q), 0.5); o.userData.pair = mid(q); }
      this.gStatic.add(o); this.rackLabels.push(o);
    }
  }

  // Roof trusses and high-bay lamps: they fade in when the camera comes close, so overviews stay clear.
  buildRoof() {
    dispose(this.gRoof);
    const { w, h } = this.L, v = this.v, y = v.rackH + 1.15;
    const mat = new THREE.MeshStandardMaterial({ color: "#85878a", roughness: 0.5, metalness: 0.5, transparent: true, opacity: 0, depthWrite: false });
    const lampMat = new THREE.MeshBasicMaterial({ color: "#f4f4f2", transparent: true, opacity: 0, toneMapped: false });
    const parts = [], lamps = [];
    const along = w >= h, n = along ? Math.floor(w / 4) : Math.floor(h / 4);
    for (let i = 1; i < n; i++) {
      const p = (i / n) * (along ? w : h);
      if (along) { parts.push(bx(0.06, 0.06, h - 1, p, y, h / 2)); parts.push(bx(0.04, 0.04, h - 1, p, y - 0.32, h / 2)); }
      else { parts.push(bx(w - 1, 0.06, 0.06, w / 2, y, p)); parts.push(bx(w - 1, 0.04, 0.04, w / 2, y - 0.32, p)); }
      const span = along ? h : w;
      for (let k = 1; k < span - 1; k += 1.2) {
        const a = along ? [p, y - 0.16, k] : [k, y - 0.16, p];
        const g = new THREE.BoxGeometry(0.025, 0.36, 0.025); g.rotateZ(along ? 0 : 0.8); g.rotateX(along ? 0.8 : 0); g.translate(...a); parts.push(g);
        if ((k | 0) % 4 === 1) lamps.push(along ? [p, y - 0.45, k] : [k, y - 0.45, p]);
      }
    }
    if (!parts.length) return;
    const truss = new THREE.Mesh(merge(parts), mat); truss.renderOrder = 4; truss.layers.set(OVERLAY);
    const lampGeo = merge(lamps.map(([x, yy, z]) => { const g = new THREE.CylinderGeometry(0.16, 0.2, 0.05, 16); g.translate(x, yy, z); return g; }));
    const lampMesh = new THREE.Mesh(lampGeo, lampMat); lampMesh.renderOrder = 4; lampMesh.layers.set(OVERLAY);
    this.gRoof.add(truss, lampMesh);
    this.roof = { mat, lampMat, k: 0, y };
  }

  // Called every frame with the camera distance to its target: roof structure fades in when close.
  animateRoof(dt, dist, overview, camY = Infinity) {
    if (!this.roof) return false;
    // shown when zoomed in, but not once the camera is down at roof height, where lamps fill the view
    const want = dist < overview * 0.42 && camY > this.roof.y + 2.5 ? 0.85 : 0;
    const k = this.roof.k + (want - this.roof.k) * damp(dt, 0.25);
    this.roof.k = Math.abs(k - want) < 0.005 ? want : k;
    this.roof.mat.opacity = this.roof.k * 0.75; this.roof.lampMat.opacity = this.roof.k;
    this.gRoof.visible = this.roof.k > 0.01;
    return this.roof.k !== want;
  }

  // A pallet leaves the rack when it is picked (hidden for a while, then restocked).
  takeFromSlot(slot, level, now) {
    const list = this.slots.get(slot.join(","));
    if (!list || !list.length) return;
    const pick = list.find((s) => s.level === level && !this.taken.has(s)) || list.find((s) => !this.taken.has(s));
    if (!pick) return;
    this.taken.set(pick, { until: now + 45000, k: 1 });
    this.setLoadScale(pick, 0);
  }
  setLoadScale(s, k) {
    const m = this.loadMeshes[s.t]; if (!m) return;
    const o = new THREE.Object3D(), it = s.it;
    o.position.set(it.x, it.y - (1 - k) * it.sy / 2, it.z); o.rotation.set(0, it.ry || 0, 0); o.scale.set(it.sx * Math.max(k, 1e-3), it.sy * Math.max(k, 1e-3), it.sz * Math.max(k, 1e-3));
    o.updateMatrix(); m.setMatrixAt(s.i, o.matrix); m.instanceMatrix.needsUpdate = true;
  }
  animateSlots(now) {
    let busy = false;
    for (const [s, t] of this.taken) {
      if (now < t.until) continue;
      const k = Math.min(1, (now - t.until) / 600);
      this.setLoadScale(s, k); busy = true;
      if (k >= 1) this.taken.delete(s);
    }
    return busy;
  }

  // Length and width of the building as dimension lines on the ground outside the walls.
  buildDims() {
    for (const o of this.dimLabels || []) this.v.labels.forget(o);
    this.dimLabels = [];
    dispose(this.gDims);
    const m = this.L.size_m;
    if (!m) return;
    const { w, h } = this.L, sides = dimSides(this.v.docks), off = 1.2, th = this.v.theme;
    const mat = new THREE.MeshBasicMaterial({ color: th.dim, toneMapped: false }), box = new THREE.BoxGeometry(1, 1, 1);
    const bar = (x, z, sx, sz) => { const b = new THREE.Mesh(box, mat); b.scale.set(sx, 0.01, sz); b.position.set(x, 0.005, z); b.layers.set(OVERLAY); this.gDims.add(b); };
    const tag = (val) => `${m.assumed ? "about " : ""}${val} m`;
    const zL = sides.length === "t" ? -off : h + off, t = Math.max(0.04, w * 0.002);
    bar(w / 2, zL, w - 2, t); bar(1, zL, t, 0.5); bar(w - 1, zL, t, 0.5);
    const a = this.v.labels.make("fm3d-dim", tag(m.x), { center: [0.5, 0.5] }); a.position.set(w / 2, 0.05, zL); this.gDims.add(a);
    const xW = sides.width === "l" ? -off : w + off;
    bar(xW, h / 2, t, h - 2); bar(xW, 1, 0.5, t); bar(xW, h - 1, 0.5, t);
    const b = this.v.labels.make("fm3d-dim", tag(m.y), { center: [0.5, 0.5] }); b.position.set(xW, 0.05, h / 2); this.gDims.add(b);
    this.dimLabels.push(a, b);
  }

  // ------------------------------------------------------------ trucks and dock doors
  buildTrucks() {
    for (const T of this.trucks) if (T.label) this.v.labels.forget(T.label);
    dispose(this.gTrucks); this.trucks = [];
    const v = this.v, th = v.theme, L = v.trailerL, box = new THREE.BoxGeometry(1, 1, 1);
    const tyre = new THREE.CylinderGeometry(0.2, 0.2, 0.14, 24); tyre.rotateZ(Math.PI / 2);
    const rim = new THREE.CylinderGeometry(0.11, 0.11, 0.15, 16); rim.rotateZ(Math.PI / 2);
    const white = this.mat({ color: th.truck, roughness: 0.45 }), dark = this.mat({ color: th.truckDark, roughness: 0.7 });
    const frame = this.mat({ color: th.wallCap, roughness: 0.55, metalness: 0.2 }), steel = this.mat({ color: "#8d96a0", roughness: 0.35, metalness: 0.7 });
    const rubber = this.mat({ color: "#16181c", roughness: 0.9 }), glass = this.mat({ color: "#0e1620", roughness: 0.08, metalness: 0.5 });
    const cabMat = this.mat({ color: th.cab, roughness: 0.32, metalness: 0.15 }), stripe = this.mat({ color: th.trailerStripe, roughness: 0.4 });
    const floorMat = this.mat({ color: "#6d6255", roughness: 0.85 }), shutter = this.mat({ color: "#b6bdc5", roughness: 0.45, metalness: 0.4 });
    const bumper = this.mat({ color: "#1b1e23", roughness: 0.9 }), lightMat = this.mat({ color: "#ffffff", emissive: new THREE.Color("#ffffff"), emissiveIntensity: 0 });
    for (const d of v.docks) {
      const xs = d.cells.map((p) => p[0]), ys = d.cells.map((p) => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs) + 1, y0 = Math.min(...ys), y1 = Math.max(...ys) + 1;
      const vert = d.side === "b" || d.side === "t", width = vert ? x1 - x0 : y1 - y0;
      // local frame: x across the door, z pointing away from the building, door plane at z = 0
      const g = new THREE.Group();
      if (d.side === "b") g.position.set((x0 + x1) / 2, 0, y1);
      else if (d.side === "t") { g.position.set((x0 + x1) / 2, 0, y0); g.rotation.y = Math.PI; }
      else if (d.side === "r") { g.position.set(x1, 0, (y0 + y1) / 2); g.rotation.y = Math.PI / 2; }
      else { g.position.set(x0, 0, (y0 + y1) / 2); g.rotation.y = -Math.PI / 2; }
      const part = (mat, sx, sy, sz, x, y, z, geo = box, parent = g) => {
        const m = new THREE.Mesh(geo, mat); m.scale.set(sx, sy, sz); m.position.set(x, y, z);
        m.castShadow = true; m.receiveShadow = true; parent.add(m); return m;
      };
      // the door: a portal through the wall, a shutter that rolls up while the truck is served,
      // rubber seals and bumpers, a dock light and the leveller plate bridging to the trailer bed
      for (const sx of [-1, 1]) {
        part(frame, 0.12, 1.62, 1.0, sx * (width / 2 + 0.02), 0.81, -0.5);
        part(bumper, 0.1, 1.2, 0.12, sx * (width / 2 - 0.06), 0.9, 0.06);
        part(bumper, 0.14, 0.18, 0.1, sx * (width / 2 - 0.32), 0.36, 0.05);
      }
      part(frame, width + 0.16, 0.14, 1.0, 0, 1.69, -0.5);
      part(bumper, width - 0.1, 0.16, 0.12, 0, 1.58, 0.06);
      const sh = part(shutter, width - 0.12, 1.0, 0.05, 0, 1.04, -0.08);
      const glowStrip = part(lightMat.clone(), width - 0.2, 0.035, 0.03, 0, 1.5, 0.1); glowStrip.castShadow = false;
      const leveller = new THREE.Group(); leveller.position.set(0, 0.42, -0.05); g.add(leveller);
      part(steel, Math.min(width - 0.3, 1.2), 0.03, 0.42, 0, 0, 0.21, box, leveller);
      const doorGlow = new THREE.Mesh(frameGeometry(width - 0.42, 1.5, 0.07), new THREE.MeshBasicMaterial({ color: th.orange, transparent: true, opacity: 0, depthWrite: false }));
      doorGlow.rotation.x = -Math.PI / 2; doorGlow.position.set(0, 0.02, -1.0); doorGlow.layers.set(OVERLAY); g.add(doorGlow);

      const bw = v.trailerW ? Math.min(v.trailerW, width - 0.16) : width - 0.16, bedY = 0.44, z0 = 0.14;
      const truck = new THREE.Group(); g.add(truck);
      part(floorMat, bw - 0.04, 0.02, L - 0.04, 0, bedY + 0.06, L / 2 + z0, box, truck);
      part(white, bw, 0.1, L, 0, bedY, L / 2 + z0, box, truck);
      for (const sx of [-1, 1]) {
        part(white, 0.05, 0.62, L, sx * bw / 2, bedY + 0.36, L / 2 + z0, box, truck);
        part(stripe, 0.055, 0.06, L * 0.92, sx * bw / 2, bedY + 0.2, L / 2 + z0, box, truck);
        part(white, 0.08, 0.66, 0.08, sx * (bw / 2), bedY + 0.37, z0 + 0.02, box, truck);           // rear corner posts
      }
      part(white, bw, 0.62, 0.05, 0, bedY + 0.36, L + z0, box, truck);
      part(dark, bw * 0.86, 0.12, L * 0.9, 0, bedY - 0.1, L / 2 + z0, box, truck);
      // rear doors swung open against the trailer sides
      const doors = [];
      for (const sx of [-1, 1]) {
        const hinge = new THREE.Group(); hinge.position.set(sx * bw / 2, bedY + 0.36, z0); truck.add(hinge);
        const leaf = part(white, bw / 2 - 0.02, 0.6, 0.03, -sx * (bw / 4), 0, 0, box, hinge);
        hinge.userData.sx = sx; doors.push(hinge); leaf.castShadow = true;
      }
      const axles = L > 4 ? [L * 0.18, L * 0.18 + 0.46, L * 0.18 + 0.92] : [0.62, L - 0.55];
      for (const z of axles) for (const sx of [-1, 1]) { part(rubber, 1, 1, 1, sx * (bw / 2 - 0.1), 0.2, z + z0, tyre, truck); part(steel, 1, 1, 1, sx * (bw / 2 - 0.1), 0.2, z + z0, rim, truck); }
      const cw = Math.min(bw, 2.1) * (v.trailerW ? 0.98 : 1), cz = L + z0 + 0.62;
      const cab = part(cabMat, cw, 1.06, 0.92, 0, 0.86, cz, box, truck);
      part(cabMat, cw, 0.3, 0.6, 0, 1.45, cz - 0.12, box, truck);                                   // roof fairing
      part(glass, cw * 0.86, 0.38, 0.04, 0, 1.08, cz + 0.465, box, truck);
      for (const sx of [-1, 1]) part(glass, 0.04, 0.3, 0.42, sx * (cw / 2 + 0.005), 1.08, cz + 0.12, box, truck);
      part(dark, cw * 0.98, 0.16, 0.12, 0, 0.36, cz + 0.46, box, truck);
      for (const sx of [-1, 1]) part(this.mat({ color: "#f4f5f6", emissive: new THREE.Color("#f4f5f6"), emissiveIntensity: 0.5 }), 0.16, 0.07, 0.02, sx * (cw / 2 - 0.16), 0.5, cz + 0.47, box, truck);
      for (const z of [cz - 0.22, cz + 0.24]) for (const sx of [-1, 1]) { part(rubber, 1, 1, 1, sx * (cw / 2 - 0.08), 0.2, z, tyre, truck); part(steel, 1, 1, 1, sx * (cw / 2 - 0.08), 0.2, z, rim, truck); }
      // contact shadow under the whole rig
      const shadow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: blobTexture(), color: 0x000000, transparent: true, opacity: th.name === "dark" ? 0.55 : 0.32, depthWrite: false }));
      shadow.rotation.x = -Math.PI / 2; shadow.scale.set(bw * 1.5, L * 1.25 + 1.2, 1); shadow.position.set(0, 0.003, L / 2 + z0 + 0.4); shadow.layers.set(OVERLAY); shadow.renderOrder = -1; g.add(shadow);
      // pallets in the trailer: one instanced mesh, filled from the cab end, two abreast in a real-size trailer
      const gap = 0.06, s = bw < 1.3 ? (bw - 0.12 - gap) / 2 : 0.44, sz = 0.42;
      const per = Math.max(1, Math.floor((bw - 0.1) / (s + gap))), rows = Math.max(1, Math.floor((L - 0.2) / (sz + gap)));
      const cap = per * rows * 2;
      const pm = new THREE.InstancedMesh(v.tierCfg.pbr ? cargoGeometry() : box, this.mat({ color: "#ffffff", roughness: 0.8 }), cap);
      pm.count = 0; pm.castShadow = true; pm.receiveShadow = true; truck.add(pm);
      const slots = [], col = new THREE.Color();
      const startX = -((per - 1) * (s + gap)) / 2;
      for (let i = 0; i < cap; i++) {
        const layer = Math.floor(i / (per * rows)), j = i % (per * rows);
        slots.push(new THREE.Vector3(startX + (j % per) * (s + gap), bedY + 0.07 + 0.19 + layer * 0.4, z0 + L - 0.3 - Math.floor(j / per) * (sz + gap)));
        pm.setColorAt(i, col.set(CARTONS[Math.floor(hash(i, d.dock.charCodeAt(0)) * CARTONS.length)]));
      }
      // over the middle of the trailer, clear of the door where route ends and ETA chips sit
      const label = v.labels.make("fm3d-truck idle", "", { center: [0.5, 0.5] });
      label.position.set(0, 2.1, L * 0.55 + 0.4); g.add(label);
      v.labels.pickable(label, "truck", d.id);
      this.gTrucks.add(g);
      this.trucks.push({ d, g, truck, doors, shutter: sh, leveller, glowStrip, doorGlow, pm, slots, s, sz, bw, bedY, z0, label, key: "", shown: 0, open: 0, risk: "ok", truckIn: 1 });
    }
  }

  updateTrucks(list, alerts) {
    for (const T of this.trucks) {
      const t = list.find((t) => t.id === T.d.id) || {};
      const active = t.needed > 0, done = active && t.loaded >= t.needed;
      const risk = !active ? "idle" : done ? "done" : t.risk || (t.late ? "late" : t.at_risk ? "at_risk" : "ok");
      const alert = alerts.find((a) => a.entity && a.entity.kind === "truck" && a.entity.id === T.d.id && a.state !== "resolved");
      T.risk = alert && risk !== "done" ? (alert.severity === "critical" ? "late" : "at_risk") : risk;
      T.active = active;
      const sub = done ? "Loaded" : t.margin_min != null ? (t.margin_min >= 0 ? `${mins(t.margin_min)} spare` : `${mins(t.margin_min)} late`)
        : t.late ? "Late" : t.at_risk ? "At risk" : t.departs ? `Departs ${t.departs}` : "";
      const pct = active ? Math.round(100 * Math.min(1, (t.loaded || 0) / t.needed)) : 0;
      const key = [T.risk, t.loaded, t.needed, sub].join("|");
      if (key !== T.key) {
        T.key = key;
        T.label.element.className = `fm3d fm3d-truck ${T.risk}`;
        T.label.element.innerHTML = !active ? esc(T.d.id) : `<div class="hd"><span>${esc(T.d.id)}</span><span class="ct">${t.loaded}/${t.needed}</span></div>`
          + `<div class="mt"><i style="width:${pct}%"></i></div><div class="nt">${esc(sub)}</div>`;
      }
      const n = Math.min(T.slots.length, t.loaded || 0);
      if (n !== T.shown) {
        const o = new THREE.Object3D();
        for (let i = 0; i < n; i++) { o.position.copy(T.slots[i]); o.scale.set(T.s, 0.38, T.sz); o.rotation.y = (hash(i, 3) - 0.5) * 0.04; o.updateMatrix(); T.pm.setMatrixAt(i, o.matrix); }
        T.pm.count = n; T.pm.instanceMatrix.needsUpdate = true; if (T.pm.instanceColor) T.pm.instanceColor.needsUpdate = true;
        T.shown = n;
      }
    }
  }

  // Per frame: doors and shutters ease open while a truck is being served; at-risk doors pulse orange.
  animateTrucks(dt, now) {
    let busy = false;
    const th = this.v.theme;
    for (const T of this.trucks) {
      const want = T.active ? 1 : 0;
      T.open += (want - T.open) * damp(dt, 0.35);
      if (Math.abs(T.open - want) > 0.002) busy = true; else T.open = want;
      for (const h of T.doors) h.rotation.y = -h.userData.sx * T.open * (Math.PI * 0.5 + 0.05) * -1;
      T.shutter.position.y = 1.04 + T.open * 0.5; T.shutter.scale.y = 1 - T.open * 0.86;
      T.leveller.rotation.x = T.open * 0.05;
      const alert = (T.risk === "at_risk" || T.risk === "late") && T.d.id !== this.v.announced;      // the briefing rings it already
      const pulse = 0.5 + 0.5 * Math.sin(now / 220);
      const c = T.risk === "late" ? th.red : th.orange;
      T.glowStrip.material.emissive.set(alert ? c : T.active ? th.turquoise : "#000000");
      T.glowStrip.material.color.set(alert ? c : T.active ? th.turquoise : "#59616b");
      T.glowStrip.material.emissiveIntensity = alert ? 0.8 + 1.2 * pulse : T.active ? 0.8 : 0;
      T.doorGlow.visible = alert;
      if (alert) { T.doorGlow.material.color.set(c); T.doorGlow.material.opacity = 0.45 + 0.55 * pulse; busy = true; }
    }
    return busy;
  }

  setTheme() { /* rebuilt by the view */ }
}

function esc(s) { return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
// A flat rectangle outline: the mark inside the door of a truck that is running late.
function frameGeometry(w, h, t) {
  const box = (a, b) => [[-a, -b], [a, -b], [a, b], [-a, b]].map(([x, y]) => new THREE.Vector2(x, y));
  const s = new THREE.Shape(box(w / 2, h / 2)); s.holes.push(new THREE.Path(box(w / 2 - t, h / 2 - t)));
  return new THREE.ShapeGeometry(s);
}
// Same wording as the truck rail: "8 min", "1 h 11 min".
function mins(m) { const a = Math.round(Math.abs(m)), h = Math.floor(a / 60); return !a ? "under a minute" : h ? `${h} h${a % 60 ? ` ${a % 60} min` : ""}` : `${a} min`; }
function bx(sx, sy, sz, x, y, z) { const g = new THREE.BoxGeometry(sx, sy, sz); g.translate(x, y, z); return g; }

// Real pick rate -> colour of the bar on top of a rack: grey (never picked), then blue to orange to red.
function heat(k) {
  if (k <= 0) return "#8a929c";
  const c = k < 0.5 ? new THREE.Color("#4f86cf").lerp(new THREE.Color("#e8770e"), k * 2) : new THREE.Color("#e8770e").lerp(new THREE.Color("#d63a2f"), k * 2 - 1);
  return "#" + c.getHexString();
}

// Unit-size pallet: deck boards on stringers and blocks (scaled per rack slot).
function palletGeometry() {
  const p = [], add = (sx, sy, sz, x, y, z) => p.push(bx(sx, sy, sz, x, y, z));
  for (let k = 0; k < 5; k++) add(1, 0.22, 0.15, 0, 0.39, -0.42 + k * 0.21);
  for (const x of [-0.42, 0, 0.42]) { add(0.14, 0.2, 1, x, 0.18, 0); for (const z of [-0.42, 0, 0.42]) add(0.16, 0.3, 0.14, x, -0.1, z); }
  for (const z of [-0.42, 0, 0.42]) add(1, 0.18, 0.13, 0, -0.41, z);
  const g = merge(p); g.userData.shared = false; return g;
}
// Unit-size load: a 2 x 2 x 2 stack of cartons with small gaps and tape, so each carton reads on its own.
function cartonGeometry() {
  const p = [], gp = 0.03;
  for (const x of [-0.25, 0.25]) for (const z of [-0.25, 0.25]) for (const y of [-0.25, 0.25]) {
    p.push(bx(0.5 - gp, 0.5 - gp * 0.6, 0.5 - gp, x, y, z));
    p.push(bx(0.12, 0.006, 0.5 - gp + 0.006, x, y + 0.25 - gp * 0.3, z));
  }
  return merge(p);
}
// Shrink-wrapped load: one block with soft rounded edges (glossy material gives the film).
function wrapGeometry() {
  const g = new THREE.BoxGeometry(1, 1, 1, 1, 6, 1), pos = g.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i), k = 1 - 0.035 * Math.cos(y * Math.PI);           // waist the film slightly
    pos.setX(i, pos.getX(i) * k); pos.setZ(i, pos.getZ(i) * k);
  }
  g.computeVertexNormals();
  const top = bx(1.002, 0.04, 1.002, 0, 0.48, 0);
  return merge([g, top]);
}
// Plastic totes stacked three high with ribs.
function toteGeometry() {
  const p = [];
  for (let k = 0; k < 3; k++) { const y = -0.5 + (k + 0.5) / 3; p.push(bx(0.96, 1 / 3 - 0.03, 0.96, 0, y, 0)); p.push(bx(1.0, 0.04, 1.0, 0, y + 1 / 6 - 0.04, 0)); }
  return merge(p);
}
// Cargo in a trailer: a pallet with cartons, unit size.
function cargoGeometry() {
  const p = [bx(1, 0.14, 1, 0, -0.43, 0)];
  for (const x of [-0.25, 0.25]) for (const z of [-0.25, 0.25]) p.push(bx(0.48, 0.82, 0.48, x, 0.06, z));
  return merge(p);
}
