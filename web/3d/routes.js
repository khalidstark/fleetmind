// Planned routes as flowing ribbons: chevrons stream toward the goal, the part already driven fades
// out behind the forklift, an ETA chip sits at the goal, and when FleetMind re-plans, the old route stays
// for ~3 s as a grey dashed ghost so the change is visible.
import * as THREE from "three";
import { OVERLAY, damp } from "./util.js";

const VERT = `attribute vec2 rib; varying vec2 vRib; void main(){ vRib = rib; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const FRAG = `uniform vec3 color; uniform vec3 ink; uniform vec3 bandCol; uniform float time, travelled, opacity, ghost, total, speed, bandA, edgeK;
  varying vec2 vRib;
  void main(){
    float d = vRib.x, across = abs(vRib.y - 0.5) * 2.0;
    float fw = fwidth(across);
    float body = 1.0 - smoothstep(1.0 - max(0.18, fw * 1.2), 1.0, across);
    float t = fract((d + across * 0.13 - time * speed) / 0.9);
    float chev = smoothstep(0.0, 0.04, t) * (1.0 - smoothstep(0.2, 0.24, t));
    float a; vec3 c;
    if (ghost > 0.5) {
      float dash = step(0.5, fract(d / 0.36));
      a = body * dash * 0.6; c = vec3(0.55);
    } else {
      // a neutral lane; only the small chevrons streaming along it carry the forklift's colour
      // a continuous band (white with an ink edge in the light theme) carrying chevrons whose
      // coloured core has an ink rim, so the route reads as a line on any floor tone
      float core = smoothstep(0.035, 0.07, t) * (1.0 - smoothstep(0.17, 0.205, t)) * (1.0 - smoothstep(0.55, 0.7, across));
      // a thin ink edge; when the band is only a few pixels wide it softens, so the band stays white
      float edge = smoothstep(0.74 - fw * 0.5, 0.76, across) * edgeK * mix(1.0, 0.4, smoothstep(0.18, 0.45, fw)), rim = chev * (1.0 - core);
      a = body * mix(bandA, 1.0, max(chev, edge));
      c = mix(mix(bandCol, ink, max(edge, rim)), color, core);
      float behind = smoothstep(travelled + 0.15, travelled - 1.2, d);
      a *= 1.0 - behind;
      a *= smoothstep(total + 0.05, total - 0.35, d) * 0.6 + 0.4;
    }
    gl_FragColor = vec4(c, a * opacity);
  }`;

// Cell list -> smooth polyline (corners rounded) in root space at height y.
function polyline(cells, y) {
  const P = cells.map(([x, z]) => new THREE.Vector3(x + 0.5, y, z + 0.5));
  const simp = [];
  for (const p of P) { if (simp.length && simp[simp.length - 1].distanceTo(p) < 1e-6) continue; simp.push(p); }
  const keep = [simp[0]];
  for (let i = 1; i < simp.length - 1; i++) {
    const a = simp[i - 1], b = simp[i], c = simp[i + 1];
    const d1 = b.clone().sub(a).normalize(), d2 = c.clone().sub(b).normalize();
    if (d1.dot(d2) < 0.999) keep.push(b);
  }
  if (simp.length > 1) keep.push(simp[simp.length - 1]);
  const out = [keep[0]];
  for (let i = 1; i < keep.length - 1; i++) {
    const a = keep[i - 1], b = keep[i], c = keep[i + 1];
    const r = Math.min(0.38, a.distanceTo(b) / 2, b.distanceTo(c) / 2);
    const p0 = b.clone().add(a.clone().sub(b).normalize().multiplyScalar(r)), p2 = b.clone().add(c.clone().sub(b).normalize().multiplyScalar(r));
    for (let k = 0; k <= 6; k++) {
      const t = k / 6, u = 1 - t;
      out.push(new THREE.Vector3(u * u * p0.x + 2 * u * t * b.x + t * t * p2.x, y, u * u * p0.z + 2 * u * t * b.z + t * t * p2.z));
    }
  }
  if (keep.length > 1) out.push(keep[keep.length - 1]);
  return out;
}

function ribbon(pts, width) {
  const n = pts.length, pos = new Float32Array(n * 6), rib = new Float32Array(n * 4), idx = [];
  let d = 0;
  const cum = [0];
  for (let i = 0; i < n; i++) {
    if (i > 0) { d += pts[i].distanceTo(pts[i - 1]); cum.push(d); }
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    const tx = b.x - a.x, tz = b.z - a.z, l = Math.hypot(tx, tz) || 1, nx = -tz / l, nz = tx / l;
    pos.set([pts[i].x + nx * width / 2, pts[i].y, pts[i].z + nz * width / 2, pts[i].x - nx * width / 2, pts[i].y, pts[i].z - nz * width / 2], i * 6);
    rib.set([d, 0, d, 1], i * 4);
    if (i < n - 1) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("rib", new THREE.BufferAttribute(rib, 2));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return { g, total: d, cum };
}

export class Routes {
  constructor(view) {
    this.v = view; this.g = new THREE.Group(); view.root.add(this.g);
    this.byId = new Map(); this.ghosts = [];
    this.endGeo = new THREE.RingGeometry(0.17, 0.205, 40); this.endGeo.rotateX(-Math.PI / 2);
    this.endGeo.userData.shared = true;
    this.dotGeo = new THREE.CircleGeometry(0.1, 24); this.dotGeo.rotateX(-Math.PI / 2);
  }

  material(colour, ghost) {
    return new THREE.ShaderMaterial({
      uniforms: { color: { value: new THREE.Color(colour) }, ink: { value: new THREE.Color(this.v.theme.ink) }, time: { value: 0 }, travelled: { value: 0 },
        opacity: { value: 1 }, ghost: { value: ghost ? 1 : 0 }, total: { value: 1 }, speed: { value: 0.9 },
        bandCol: { value: new THREE.Color(this.v.theme.routeBand || this.v.theme.ink) }, bandA: { value: this.v.theme.routeBandA ?? 0.26 }, edgeK: { value: this.v.theme.routeBand ? 1 : 0 } },
      vertexShader: VERT, fragmentShader: FRAG, transparent: true, depthWrite: false, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
    });
  }

  clear() {
    for (const R of this.byId.values()) this.drop(R);
    for (const G of this.ghosts) { G.mesh.geometry.dispose(); G.mesh.material.dispose(); this.g.remove(G.mesh); }
    this.byId.clear(); this.ghosts = [];
  }
  drop(R) {
    R.mesh.geometry.dispose(); R.mesh.material.dispose(); this.g.remove(R.mesh, R.end, R.dot);
    R.end.material.dispose(); R.dot.material.dispose();
    if (R.eta) { this.v.labels.forget(R.eta); R.eta.removeFromParent(); }
  }

  // Called on every snapshot. robots: fleet robots with .route (cells), colour per id.
  update(fleetRobots, colours, fleetTime, letters = {}) {
    this.letters = letters;
    const seen = new Set();
    fleetRobots.forEach((r, i) => {
      if (!r.route || r.route.length < 2 || r.online === false) return;
      seen.add(r.id);
      let R = this.byId.get(r.id);
      const route = r.route;
      if (R) {
        // still the same plan if the new route is the tail of the stored one
        const k = findSuffix(R.cells, route);
        if (k >= 0) { R.last = route; this.updateEta(R, r, fleetTime); return; }
        this.ghost(R);
        this.drop(R); this.byId.delete(r.id);
      }
      const y = 0.012 + (i % 8) * 0.0015;
      const pts = polyline(route, y);
      if (pts.length < 2) return;
      const { g, total, cum } = ribbon(pts, 0.22);
      const mat = this.material(colours[r.id] || "#2f6fd6", false);
      mat.uniforms.total.value = total;
      const mesh = new THREE.Mesh(g, mat); mesh.layers.set(OVERLAY); mesh.renderOrder = 2; mesh.frustumCulled = false;
      const endMat = new THREE.MeshBasicMaterial({ color: this.v.theme.ink, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -5, side: THREE.DoubleSide });
      const end = new THREE.Mesh(this.endGeo, endMat); end.position.copy(pts[pts.length - 1]); end.position.y += 0.002; end.layers.set(OVERLAY); end.renderOrder = 3;
      const dot = new THREE.Mesh(this.dotGeo, new THREE.MeshBasicMaterial({ color: colours[r.id], transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -5, side: THREE.DoubleSide }));
      dot.position.copy(end.position); dot.layers.set(OVERLAY); dot.renderOrder = 3;
      this.g.add(mesh, end, dot);
      R = { id: r.id, cells: route.map((c) => c.slice()), last: route, pts, cum, total, mesh, end, dot, prog: 0, width: 0.22, colour: colours[r.id] };
      R.eta = this.v.labels.make("fm3d-eta", "", { fade: [1.3, 2.1], center: [0.5, 1.4] });
      R.eta.element.style.setProperty("--c", colours[r.id]);
      R.eta.position.copy(end.position).add(new THREE.Vector3(0, 0.05, 0)); this.g.add(R.eta);
      this.updateEta(R, r, fleetTime);
      this.byId.set(r.id, R);
    });
    for (const [id, R] of this.byId) if (!seen.has(id)) { this.drop(R); this.byId.delete(id); }
  }

  updateEta(R, r, fleetTime) {
    R.truck = r.load?.truck || /Truck \d+/.exec(r.job || "")?.[0] || null;
    let text = r.eta_drop || null;
    if (!text && fleetTime && R.last) {
      const [hh, mm] = fleetTime.split(":").map(Number), mins = hh * 60 + mm + Math.ceil(((R.last.length - 1) * 10) / 60);
      text = `${String(Math.floor(mins / 60) % 24).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
    }
    const html = `<b>${String(this.letters[r.id] || "").replace(/</g, "&lt;")}</b>${text || ""}`;
    if (R.eta.element.innerHTML !== html) R.eta.element.innerHTML = html;
  }

  ghost(R) {
    const mat = this.material("#8a929c", true);
    const mesh = new THREE.Mesh(R.mesh.geometry.clone(), mat); mesh.layers.set(OVERLAY); mesh.renderOrder = 1; mesh.frustumCulled = false;
    mesh.position.y = -0.001;
    this.g.add(mesh); this.ghosts.push({ mesh, t: 0 });
  }

  // Per frame: flow, fade the driven part, dim the unselected routes, fade ghosts.
  animate(dt, now, positions, selected, truck) {
    for (const R of this.byId.values()) {
      const u = R.mesh.material.uniforms;
      u.time.value = now / 1000;
      const p = positions.get(R.id);
      if (p) R.prog = progress(R, p[0] + 0.5, p[1] + 0.5);
      u.travelled.value += (R.prog - u.travelled.value) * damp(dt, 0.08);
      const want = !selected || selected === R.id ? 1 : 0.28;
      u.opacity.value += (want - u.opacity.value) * damp(dt, 0.15);
      const wide = selected === R.id ? 1.4 : 1;
      R.mesh.scale.set(1, 1, 1);
      const pulse = 1 + 0.12 * Math.sin(now / 300);
      R.end.scale.setScalar(pulse * wide); R.end.material.opacity = u.opacity.value; R.dot.material.opacity = u.opacity.value;
      if (R.eta) { R.eta.element.classList.toggle("sel", selected === R.id); R.eta.visible = selected ? selected === R.id : !!truck && R.truck === truck; }      // a drop-off time only for the one asked about
    }
    for (let i = this.ghosts.length - 1; i >= 0; i--) {
      const G = this.ghosts[i]; G.t += dt;
      G.mesh.material.uniforms.opacity.value = Math.max(0, 1 - G.t / 3);
      if (G.t > 3) { G.mesh.geometry.dispose(); G.mesh.material.dispose(); this.g.remove(G.mesh); this.ghosts.splice(i, 1); }
    }
    return this.byId.size > 0 || this.ghosts.length > 0;
  }
}

// index k such that route equals stored.slice(k) (the forklift has driven k cells of its plan), else -1
function findSuffix(stored, route) {
  if (route.length > stored.length) return -1;
  const k = stored.length - route.length;
  for (let i = 0; i < route.length; i++) if (stored[k + i][0] !== route[i][0] || stored[k + i][1] !== route[i][1]) return -1;
  return k;
}

// distance along the ribbon of the point nearest to (x, z), searching forward from the last progress
function progress(R, x, z) {
  let best = R.prog, bd = Infinity;
  const pts = R.pts;
  for (let i = 0; i < pts.length - 1; i++) {
    if (R.cum[i + 1] < R.prog - 1.5) continue;
    if (R.cum[i] > R.prog + 3) break;
    const a = pts[i], b = pts[i + 1], abx = b.x - a.x, abz = b.z - a.z, l2 = abx * abx + abz * abz || 1;
    const t = Math.max(0, Math.min(1, ((x - a.x) * abx + (z - a.z) * abz) / l2));
    const px = a.x + abx * t, pz = a.z + abz * t, d = (px - x) ** 2 + (pz - z) ** 2;
    if (d < bd) { bd = d; best = R.cum[i] + Math.sqrt(l2) * t; }
  }
  return bd < 1 ? best : R.prog;
}
