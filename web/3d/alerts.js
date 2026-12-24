// Alert visuals driven by snap.fleet.alerts (forklift beacons and halos are drawn by the forklifts):
// a coloured column over a blocked aisle or cell, and the obstacle crates the World reports.
import * as THREE from "three";
import { OVERLAY, dispose } from "./util.js";

const COL_VERT = "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }";
const COL_FRAG = `uniform vec3 color; uniform float time, opacity; varying vec2 vUv;
  // painted, not lit: bands of flat colour rising through a translucent tube, so it reads on paper and on ink alike
  void main(){ float h = vUv.y, band = smoothstep(0.42, 0.5, fract(h * 4.0 - time * 0.45)) * (1.0 - smoothstep(0.92, 1.0, fract(h * 4.0 - time * 0.45)));
    float a = (0.1 + 0.6 * band) * (1.0 - smoothstep(0.7, 1.0, h));
    gl_FragColor = vec4(color, a * opacity); }`;

export class AlertFX {
  constructor(view) {
    this.v = view; this.g = new THREE.Group(); view.root.add(this.g);
    this.columns = new Map(); this.obst = new Map();
    this.colGeo = new THREE.CylinderGeometry(0.42, 0.48, 2.6, 32, 1, true); this.colGeo.translate(0, 1.3, 0);
    this.discGeo = new THREE.RingGeometry(0.64, 0.69, 48); this.discGeo.rotateX(-Math.PI / 2);
  }

  clear() {
    for (const C of this.columns.values()) this.dropColumn(C);
    this.columns.clear();
    dispose(this.g); this.obst.clear();
  }

  // cells the alert points at, in grid coordinates
  cellsFor(a, fleet) {
    const e = a.entity || {};
    if (e.cell) return [e.cell];
    if (e.kind === "aisle" || e.kind === "cell") {
      const aisle = (this.v.layout.aisles || []).find((x) => x.name === e.id || x.name === `Aisle ${e.id}`);
      if (!aisle) return [];
      const known = new Set((fleet.known_obstacles || []).map((p) => p.join(",")));
      const hit = aisle.cells.filter((c) => known.has(c.join(",")));
      return hit.length ? hit : [aisle.cells[Math.floor(aisle.cells.length / 2)]];
    }
    return [];
  }

  update(snap) {
    const th = this.v.theme, alerts = (snap.fleet && snap.fleet.alerts) || [], want = new Map();
    for (const a of alerts) {
      if (a.state === "resolved") continue;
      const e = a.entity || {};
      if (!(e.kind === "aisle" || e.kind === "cell" || /block|aisle|obstacle/.test(a.rule || ""))) continue;
      if (e.kind === "robot" || e.kind === "truck") continue;
      for (const c of this.cellsFor(a, snap.fleet)) want.set(c.join(","), { cell: c, a });
    }
    for (const [k, C] of this.columns) if (!want.has(k)) { this.dropColumn(C); this.columns.delete(k); }
    for (const [k, { cell, a }] of want) {
      let C = this.columns.get(k);
      if (!C) {
        const mat = new THREE.ShaderMaterial({ uniforms: { color: { value: new THREE.Color(th.orange) }, time: { value: 0 }, opacity: { value: 0 } },
          vertexShader: COL_VERT, fragmentShader: COL_FRAG, transparent: true, depthWrite: false, side: THREE.DoubleSide });
        const col = new THREE.Mesh(this.colGeo, mat); col.layers.set(OVERLAY); col.renderOrder = 6;
        const disc = new THREE.Mesh(this.discGeo, new THREE.MeshBasicMaterial({ color: th.orange, transparent: true, depthWrite: false }));
        disc.position.y = 0.02; disc.layers.set(OVERLAY);
        const g = new THREE.Group(); g.add(col, disc); g.position.set(cell[0] + 0.5, 0, cell[1] + 0.5);
        const label = this.v.labels.make("fm3d-alert", "", { center: [0.5, 1] }); label.position.set(0, 2.75, 0); g.add(label);
        this.g.add(g); C = { g, col, disc, label, t0: performance.now() }; this.columns.set(k, C);
      }
      const c = a.severity === "critical" ? th.red : th.orange;
      C.col.material.uniforms.color.value.set(c); C.disc.material.color.set(c);
      C.label.element.className = `fm3d fm3d-alert ${a.severity}`;
      const text = (a.title || "Blocked").replace(/</g, "&lt;");
      if (C.label.element.innerHTML !== text) C.label.element.innerHTML = text;
      // one voice per spot: while the briefing rings this square, the floor's own label and ring stay quiet
      C.label.visible = a.state !== "acked" && a.id !== this.v.announcedAlert; C.disc.visible = a.id !== this.v.announcedAlert;
    }
    this.updateObstacles(snap);
  }

  dropColumn(C) { C.col.material.dispose(); C.disc.material.dispose(); this.v.labels.forget(C.label); C.g.removeFromParent(); }

  // Obstacles: a striped pallet of debris, solid when it is really there, faint when FleetMind only
  // believes it; the ring pulses while FleetMind has not been told.
  updateObstacles(snap) {
    const th = this.v.theme;
    const known = new Set(snap.fleet.known_obstacles.map((p) => p.join(",")));
    const real = new Set(snap.world.obstacles.map((p) => p.join(",")));
    const all = new Set([...known, ...real]);
    for (const [k, O] of this.obst) if (!all.has(k)) { dispose(O.g); O.g.removeFromParent(); this.obst.delete(k); }
    for (const k of all) {
      let O = this.obst.get(k);
      if (!O) {
        const [x, y] = k.split(",").map(Number), g = new THREE.Group();
        if (!this.stripes) {
          const cv = document.createElement("canvas"); cv.width = cv.height = 64; const c = cv.getContext("2d");
          c.fillStyle = "#f4f4f2"; c.fillRect(0, 0, 64, 64); c.strokeStyle = "#e8770e"; c.lineWidth = 11;
          for (let i = -64; i < 128; i += 26) { c.beginPath(); c.moveTo(i, 64); c.lineTo(i + 64, 0); c.stroke(); }
          this.stripes = new THREE.CanvasTexture(cv); this.stripes.colorSpace = THREE.SRGBColorSpace; this.stripes.userData.shared = true;
        }
        const M = this.v.tierCfg.pbr ? THREE.MeshStandardMaterial : THREE.MeshLambertMaterial;
        const crate = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.42, 0.62), new M({ map: this.stripes, transparent: true, ...(this.v.tierCfg.pbr ? { roughness: 0.6 } : {}) }));
        crate.position.y = 0.21; crate.rotation.y = 0.35; crate.castShadow = true;
        const cone = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.3, 16), new M({ color: th.orange }));
        cone.position.set(0.34, 0.15, -0.3); cone.castShadow = true;
        const ring = new THREE.Mesh(new THREE.RingGeometry(0.5, 0.58, 40), new THREE.MeshBasicMaterial({ color: th.orange, transparent: true, depthWrite: false }));
        ring.rotation.x = -Math.PI / 2; ring.position.y = 0.02; ring.layers.set(OVERLAY);
        g.add(crate, cone, ring); g.position.set(x + 0.5, 0, y + 0.5);
        this.g.add(g); O = { g, crate, ring }; this.obst.set(k, O);
      }
      O.real = real.has(k); O.known = known.has(k);
      O.crate.material.opacity = O.real ? 1 : 0.35;
      O.ring.material.color.set(O.known ? th.ink : th.orange);
    }
  }

  animate(dt, now) {
    let busy = false;
    for (const C of this.columns.values()) {
      const u = C.col.material.uniforms; u.time.value = now / 1000;
      u.opacity.value = Math.min(1, (now - C.t0) / 500);
      C.disc.material.opacity = 0.7 + 0.3 * Math.sin(now / 240);
      busy = true;
    }
    for (const O of this.obst.values()) {
      const k = O.real && !O.known ? (now % 1400) / 1400 : 0;
      O.ring.scale.setScalar(1 + k * 1.3); O.ring.material.opacity = O.real && !O.known ? 1 - k : 0.9;
      if (O.real && !O.known) busy = true;
    }
    return busy;
  }
}
