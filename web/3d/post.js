// Post-processing chain per quality tier:
//   RenderPass (MSAA on high/low) -> GTAO (full or half resolution, faded in after the camera stops)
//   -> bloom (high threshold: only beacons, alert lights and dark-mode markings glow)
//   -> selection outline -> OutputPass (tone mapping, sRGB) -> SMAA (medium).
import * as THREE from "three";
import { EffectComposer } from "../vendor/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "../vendor/jsm/postprocessing/RenderPass.js";
import { OutputPass } from "../vendor/jsm/postprocessing/OutputPass.js";
import { Pass, FullScreenQuad } from "../vendor/jsm/postprocessing/Pass.js";
import { OVERLAY, SELECT } from "./util.js";

// Outline of the selected forklift: draw it flat white into a half-size mask, then ring the mask's edge
// with a crisp line and a soft glow. It shows through racks, so a selected forklift is never lost.
class OutlineFX extends Pass {
  constructor(scene, camera) {
    super();
    this.scene = scene; this.camera = camera; this.needsSwap = false; this.enabled = false;
    this.mask = new THREE.WebGLRenderTarget(8, 8);
    this.white = new THREE.MeshBasicMaterial({ color: 0xffffff });
    this.color = new THREE.Color("#13b5b5");
    this.quad = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: { tMask: { value: this.mask.texture }, texel: { value: new THREE.Vector2(1, 1) }, color: { value: this.color }, strength: { value: 1 } },
      vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
      fragmentShader: `uniform sampler2D tMask; uniform vec2 texel; uniform vec3 color; uniform float strength; varying vec2 vUv;
        void main(){
          float c = texture2D(tMask, vUv).r, m = 0.0, g = 0.0;
          for (int i = 0; i < 12; i++) {
            float a = float(i) * 0.5235988; vec2 d = vec2(cos(a), sin(a)) * texel;
            m = max(m, texture2D(tMask, vUv + d * 1.6).r);
            g += texture2D(tMask, vUv + d * 4.5).r;
          }
          float a = max(m * (1.0 - c), g / 12.0 * (1.0 - c) * 0.45) * strength;
          gl_FragColor = vec4(color * 1.6, a);
        }`,
      transparent: true, depthTest: false, depthWrite: false,
    }));
  }
  setSize(w, h) { const mw = Math.max(2, Math.round(w / 2)), mh = Math.max(2, Math.round(h / 2)); this.mask.setSize(mw, mh); this.quad.material.uniforms.texel.value.set(1 / mw, 1 / mh); }
  render(renderer, writeBuffer, readBuffer) {
    const s = this.scene, cam = this.camera, mask = cam.layers.mask, bg = s.background, fog = s.fog, cc = renderer.getClearColor(new THREE.Color()), ca = renderer.getClearAlpha();
    cam.layers.set(SELECT); s.overrideMaterial = this.white; s.background = null; s.fog = null;
    renderer.setRenderTarget(this.mask); renderer.setClearColor(0x000000, 0); renderer.clear();
    renderer.render(s, cam);
    cam.layers.mask = mask; s.overrideMaterial = null; s.background = bg; s.fog = fog; renderer.setClearColor(cc, ca);
    renderer.setRenderTarget(this.renderToScreen ? null : readBuffer);
    const ac = renderer.autoClear; renderer.autoClear = false;
    this.quad.render(renderer);
    renderer.autoClear = ac;
  }
  dispose() { this.mask.dispose(); this.white.dispose(); this.quad.material.dispose(); this.quad.dispose(); }
}

// Fullscreen colour grade at the end of the HDR chain: a gentle vignette.
class GradeFX extends Pass {
  constructor() {
    super();
    this.quad = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, vignette: { value: 0.22 } },
      vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
      fragmentShader: `uniform sampler2D tDiffuse; uniform float vignette; varying vec2 vUv;
        void main(){ vec4 c = texture2D(tDiffuse, vUv); vec2 d = vUv - 0.5; float v = 1.0 - vignette * smoothstep(0.25, 0.95, dot(d, d) * 2.2);
          gl_FragColor = vec4(c.rgb * v, c.a); }`,
      depthTest: false, depthWrite: false,
    }));
  }
  render(renderer, writeBuffer, readBuffer) {
    this.quad.material.uniforms.tDiffuse.value = readBuffer.texture;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.quad.render(renderer);
  }
  dispose() { this.quad.material.dispose(); this.quad.dispose(); }
}

export class Pipeline {
  constructor(renderer, scene, camera) {
    this.renderer = renderer; this.scene = scene; this.camera = camera;
    this.composer = null; this.tier = null; this.aoK = 1; this.size = [16, 16, 1];
  }

  // Loads the optional passes once; returns quickly afterwards.
  async load() {
    if (this.mods) return;
    const [{ GTAOPass }, { UnrealBloomPass }, { SMAAPass }] = await Promise.all([
      import("../vendor/jsm/postprocessing/GTAOPass.js"), import("../vendor/jsm/postprocessing/UnrealBloomPass.js"),
      import("../vendor/jsm/postprocessing/SMAAPass.js")]);
    this.mods = { GTAOPass, UnrealBloomPass, SMAAPass };
  }

  build(tier, theme) {
    this.dispose();
    this.tier = tier;
    const r = this.renderer, [w, h, pr] = this.size, M = this.mods;
    const rt = new THREE.WebGLRenderTarget(w * pr, h * pr, { type: tier.bloom || tier.ao ? THREE.HalfFloatType : THREE.UnsignedByteType, samples: tier.msaa || 0 });
    const c = this.composer = new EffectComposer(r, rt);
    c.setPixelRatio(pr); c.setSize(w, h);
    c.addPass(new RenderPass(this.scene, this.camera));
    this.gtao = null; this.bloom = null; this.smaa = null;
    if (tier.ao && M) {
      const g = this.gtao = new M.GTAOPass(this.scene, this.camera, 16, 16);
      const k = tier.ao, setSize = g.setSize.bind(g);
      g.setSize = (W, H) => setSize(Math.max(2, Math.round(W * k)), Math.max(2, Math.round(H * k)));
      g.updateGtaoMaterial({ radius: 0.5, distanceExponent: 1.4, thickness: 1.4, scale: 1.0, samples: tier.aoSamples, distanceFallOff: 1.0 });
      g.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: tier.ao < 1 ? 5 : 7, rings: 2, samples: tier.pdSamples });
      g.baseIntensity = 0.95;
      // overlays (routes, rings, glows) stay out of the AO normal/depth pass, so they get no halos
      const render = g.render.bind(g), cam = this.camera;
      // and the gradient background stays out too: drawn into the half-float normal buffer it leaves NaN normals,
      // which the AO shader turns into black patches on the floor
      const scene = this.scene;
      g.render = (...a) => {
        const bg = scene.background; cam.layers.disable(OVERLAY); scene.background = null;
        try { render(...a); } finally { cam.layers.enable(OVERLAY); scene.background = bg; }
      };
      c.addPass(g);
    }
    if (tier.bloom && M) {
      const b = theme.bloom;
      // bloom only needs a blurry source: run it at half (high) or quarter (medium) resolution
      const bl = this.bloom = new M.UnrealBloomPass(new THREE.Vector2(w * pr, h * pr), b.strength, b.radius, b.threshold), k = tier.bloomScale || 0.5;
      const setSize = bl.setSize.bind(bl); bl.setSize = (W, H) => setSize(Math.max(4, Math.round(W * k)), Math.max(4, Math.round(H * k)));
      // one NaN or infinite pixel (a degenerate specular highlight) would be blurred across the whole
      // bloom mip chain and blacken the screen: drop such pixels and cap the rest before blurring
      const hp = bl.materialHighPassFilter;
      hp.fragmentShader = hp.fragmentShader.replace("vec4 texel = texture2D( tDiffuse, vUv );",
        "vec4 texel = texture2D( tDiffuse, vUv ); uvec4 fb = floatBitsToUint( texel ) & 0x7f800000u;"
        + " if ( any( equal( fb, uvec4( 0x7f800000u ) ) ) ) texel = vec4( 0.0 ); texel.rgb = min( texel.rgb, vec3( 32.0 ) );");
      hp.needsUpdate = true;
      c.addPass(bl);
    }
    this.outline = new OutlineFX(this.scene, this.camera);
    c.addPass(this.outline);
    c.addPass(new OutputPass());
    this.grade = new GradeFX(); c.addPass(this.grade);
    if (tier.smaa && M) { this.smaa = new M.SMAAPass(w * pr, h * pr); c.addPass(this.smaa); }
    if (!tier.grade) this.grade.enabled = false;
    c.setSize(w, h);
  }

  setTheme(theme) {
    if (this.bloom) Object.assign(this.bloom, { strength: theme.bloom.strength, radius: theme.bloom.radius, threshold: theme.bloom.threshold });
    if (this.grade) this.grade.quad.material.uniforms.vignette.value = theme.name === "dark" ? 0.32 : 0.16;
  }

  setSize(w, h, pr) {
    this.size = [w, h, pr];
    if (!this.composer) return;
    this.composer.setPixelRatio(pr); this.composer.setSize(w, h);
  }

  // moving: the camera is in motion (AO may be skipped). aoK: 0..1 fade of the AO after it comes back.
  render({ moving = false, aoK = 1, outline = null } = {}) {
    if (!this.composer) { this.renderer.render(this.scene, this.camera); return; }
    if (this.gtao) {
      this.gtao.enabled = !(moving && !this.tier.aoMoving) && aoK > 0.01;
      this.gtao.blendIntensity = this.gtao.baseIntensity * aoK;
    }
    this.outline.enabled = !!outline;
    if (outline) { this.outline.color.set(outline.color); this.outline.quad.material.uniforms.strength.value = outline.strength ?? 1; }
    this.composer.render();
  }

  dispose() {
    if (!this.composer) return;
    for (const p of this.composer.passes) p.dispose?.();
    this.composer.renderTarget1.dispose(); this.composer.renderTarget2.dispose();
    this.composer = null;
  }
}
