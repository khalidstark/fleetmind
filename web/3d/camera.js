// Camera moves on top of OrbitControls: eased flights (presets, fly-to, double-click), follow mode,
// and a slow auto-orbit after 30 s without input.
import * as THREE from "three";
import { easeInOut, damp } from "./util.js";

const _s = new THREE.Spherical(), _v = new THREE.Vector3();

export class CameraRig {
  constructor(camera, controls, canvas) {
    this.camera = camera; this.controls = controls; this.canvas = canvas;
    this.flight = null; this.followId = null; this.lastInput = performance.now(); this.orbiting = false;
    this.idleMs = 30000;
    const input = () => { this.lastInput = performance.now(); if (this.orbiting) this.stopOrbit(); };
    for (const ev of ["pointerdown", "wheel", "keydown", "touchstart"]) canvas.addEventListener(ev, input, { passive: true });
    controls.addEventListener("start", () => { this.flight = null; input(); });
  }

  // Ease the camera to look at target from distance d, polar angle phi and azimuth theta (radians).
  // track: optional function returning the live target (a moving forklift) while flying.
  fly(target, { d, phi, theta, ms = 650, track = null } = {}) {
    const c = this.controls, cam = this.camera;
    _s.setFromVector3(_v.copy(cam.position).sub(c.target));
    const from = { t: c.target.clone(), d: _s.radius, phi: _s.phi, theta: _s.theta };
    let to = { t: target.clone(), d: d ?? from.d, phi: phi ?? from.phi, theta: theta ?? from.theta };
    let dth = to.theta - from.theta; dth = Math.atan2(Math.sin(dth), Math.cos(dth)); to.theta = from.theta + dth;
    to.d = Math.min(Math.max(to.d, c.minDistance), c.maxDistance);
    to.phi = Math.min(Math.max(to.phi, 0.0001), c.maxPolarAngle);
    this.flight = { from, to, t0: performance.now(), ms, track };
  }

  follow(id) { this.followId = id; }

  stopOrbit() { this.orbiting = false; this.controls.autoRotate = false; }

  // followPos: root-space position of the followed forklift (already in world space), or null.
  // Returns true while the camera is moving by itself.
  update(dt, now, followPos, allowOrbit) {
    const c = this.controls, cam = this.camera;
    let moving = false;
    if (this.flight) {
      const F = this.flight, k = Math.min(1, (now - F.t0) / F.ms), e = easeInOut(k);
      const live = F.track ? F.track() : null;
      const tgt = F.from.t.clone().lerp(live || (followPos && this.followId ? followPos : F.to.t), e);
      const d = F.from.d + (F.to.d - F.from.d) * e, phi = F.from.phi + (F.to.phi - F.from.phi) * e, th = F.from.theta + (F.to.theta - F.from.theta) * e;
      c.target.copy(tgt);
      cam.position.copy(tgt).add(_v.setFromSphericalCoords(d, phi, th));
      cam.lookAt(tgt);
      if (k >= 1) this.flight = null;
      moving = true;
    } else if (followPos && this.followId) {
      // the forklift pose is already smoothed, so a short time constant keeps it centred without jitter
      const delta = _v.copy(followPos).sub(c.target).multiplyScalar(damp(dt, 0.05));
      if (delta.lengthSq() > 1e-8) { c.target.add(delta); cam.position.add(delta); moving = true; }
    }
    const idle = now - this.lastInput > this.idleMs;
    if (allowOrbit && idle && !this.flight && !this.orbiting) { this.orbiting = true; c.autoRotate = true; c.autoRotateSpeed = 0.35; }
    if (!allowOrbit && this.orbiting) this.stopOrbit();
    if (this.orbiting) moving = true;
    return moving;
  }
}
