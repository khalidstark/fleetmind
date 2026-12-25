// Static shadows drawn once, forklift shadows drawn on top of them.
//
// The sun's shadow map is the costliest pass on a large site: thousands of rack parts and loads. They
// do not move, so the map is drawn with the forklifts hidden and a copy is kept ("bake"). While
// forklifts drive, each shadow update restores that copy, colour and depth, and draws only the
// forklifts on top ("overlay"), which costs a few hundred triangles instead of the whole site.
import * as THREE from "three";

const quadGeo = new THREE.PlaneGeometry(2, 2);
const vert = "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }";

export class ShadowCache {
  constructor(renderer, light) {
    this.r = renderer; this.light = light; this.copy = null; this.valid = false;
    this.cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.copyMat = new THREE.ShaderMaterial({
      uniforms: { tMap: { value: null } }, vertexShader: vert, depthTest: false, depthWrite: false, blending: THREE.NoBlending,
      fragmentShader: "uniform sampler2D tMap; varying vec2 vUv; void main() { gl_FragColor = texture2D(tMap, vUv); }",
    });
    // writes the packed depth back as colour, and as depth so the forklifts are depth-tested against it
    this.restoreMat = new THREE.ShaderMaterial({
      uniforms: { tMap: { value: null } }, vertexShader: vert, depthTest: true, depthFunc: THREE.AlwaysDepth, depthWrite: true, blending: THREE.NoBlending,
      fragmentShader: "#include <packing>\nuniform sampler2D tMap; varying vec2 vUv; void main() { vec4 c = texture2D(tMap, vUv); gl_FragColor = c; gl_FragDepth = unpackRGBAToDepth(c); }",
    });
    this.quad = new THREE.Mesh(quadGeo, this.copyMat); this.quad.frustumCulled = false;
    this.qs = new THREE.Scene(); this.qs.add(this.quad);
    // The renderer draws the shadow map from inside render(), where its light state is set up; the
    // work is done there, in the mode the view asked for (request()).
    const sm = renderer.shadowMap, draw = sm.render.bind(sm);
    this.draw = draw; this.mode = null; this.dynamic = [];
    sm.render = (lights, scene, camera) => {
      if (!sm.enabled || !sm.needsUpdate || !lights.length) return;
      const mode = this.mode; this.mode = null;
      if (mode === "bake") this.bake(lights, scene, camera);
      else if (mode === "overlay" && this.valid) this.overlay(lights, scene, camera);
      else draw(lights, scene, camera);
    };
  }

  // Ask for the next shadow update: "bake" (the site changed) or "overlay" (only forklifts moved).
  request(mode, dynamic) {
    this.mode = mode === "overlay" && !this.valid ? "bake" : mode; this.dynamic = dynamic;
    this.r.shadowMap.needsUpdate = true;
  }

  blit(mat, tex, target) {
    const r = this.r, prevTarget = r.getRenderTarget(), ac = r.autoClear, sm = r.shadowMap.needsUpdate;
    mat.uniforms.tMap.value = tex; this.quad.material = mat;
    r.autoClear = false; r.shadowMap.needsUpdate = false;
    r.setRenderTarget(target); r.render(this.qs, this.cam);
    r.setRenderTarget(prevTarget); r.autoClear = ac; r.shadowMap.needsUpdate = sm;
  }

  // Everything but the dynamic groups into the shadow map, then keep a copy.
  bake(lights, scene, camera) {
    const dynamic = this.dynamic, vis = dynamic.map((o) => o.visible);
    dynamic.forEach((o) => { o.visible = false; });
    this.draw(lights, scene, camera);
    dynamic.forEach((o, i) => { o.visible = vis[i]; });
    const map = this.light.shadow.map;
    if (!map) { this.valid = false; return; }
    if (!this.copy || this.copy.width !== map.width || this.copy.height !== map.height) {
      this.copy?.dispose();
      this.copy = new THREE.WebGLRenderTarget(map.width, map.height, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false });
    }
    this.blit(this.copyMat, map.texture, this.copy);
    this.valid = true;
    this.overlay(lights, scene, camera);               // the forklifts on top straight away
  }

  // The kept static map, then only the dynamic groups drawn into it.
  overlay(lights, scene, camera) {
    const map = this.light.shadow.map, dynamic = this.dynamic;
    if (!map || !this.valid) return;
    this.blit(this.restoreMat, this.copy.texture, map);
    const r = this.r, hidden = [], keep = (o) => dynamic.includes(o) || dynamic.some((d) => isAncestor(o, d));
    for (const o of scene.children) if (o.visible && !keep(o)) { o.visible = false; hidden.push(o); }
    for (const d of dynamic) for (const sib of d.parent.children) if (sib.visible && !keep(sib)) { sib.visible = false; hidden.push(sib); }
    const clear = r.clear; r.clear = () => {};
    r.shadowMap.needsUpdate = true;
    try { this.draw(lights, scene, camera); } finally { r.clear = clear; hidden.forEach((o) => { o.visible = true; }); }
  }

  invalidate() { this.valid = false; }
  dispose() { this.copy?.dispose(); this.copyMat.dispose(); this.restoreMat.dispose(); }
}

function isAncestor(a, b) { for (let p = b.parent; p; p = p.parent) if (p === a) return true; return false; }
