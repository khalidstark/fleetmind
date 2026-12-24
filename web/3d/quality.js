// Quality tiers. The view starts from ?hq / ?lq, then a remembered choice, then a guess from the GPU
// name, and a 2 s frame-rate probe steps down a tier when the machine cannot keep up.
export const TIERS = {
  // full ambient occlusion and MSAA, bloom, crisp shadows, pixel ratio up to 2 (1.5 while the camera moves)
  high: { name: "high", pr: 2, prMoving: 1.5, msaa: 4, ao: 1, aoSamples: 16, pdSamples: 8, smaa: false, bloom: true, bloomScale: 0.5,
    shadow: 2048, pbr: true, model: "glb", outline: true, grade: true, robotShadows: true, shadowHz: 30, aoMoving: false, motionFps: 60 },
  // half-resolution AO with 8 samples, SMAA instead of MSAA, pixel ratio 1.25, AO skipped while moving
  medium: { name: "medium", pr: 1.25, prMoving: 1, msaa: 0, ao: 0.5, aoSamples: 8, pdSamples: 6, smaa: true, bloom: true, bloomScale: 0.25,
    shadow: 2048, pbr: true, model: "glb", outline: true, grade: true, robotShadows: false, aoMoving: false, motionFps: 60 },
  // the light view: simple materials and forklifts, no post effects except MSAA
  low: { name: "low", pr: 1, prMoving: 1, msaa: 4, ao: 0, smaa: false, bloom: false,
    shadow: 2048, pbr: false, model: "simple", outline: true, grade: false, robotShadows: false, aoMoving: false, motionFps: 30 },
};
export const ORDER = ["high", "medium", "low"];
const KEY = "fleetmind.quality";

export function gpuName(renderer) {
  try {
    const gl = renderer.getContext(), ext = gl.getExtension("WEBGL_debug_renderer_info");
    return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  } catch { return ""; }
}

// Where to start. forced: never probe (URL override). stored: a choice made before (by the user or a probe).
export function initialTier(gpu) {
  const q = typeof location !== "undefined" ? new URLSearchParams(location.search) : new URLSearchParams();
  if (q.has("lq")) return { tier: "low", forced: true, source: "url" };
  if (q.has("hq")) return { tier: "high", forced: true, source: "url" };
  if (q.has("mq")) return { tier: "medium", forced: true, source: "url" };
  let saved = null; try { saved = localStorage.getItem(KEY); } catch {}
  if (saved && TIERS[saved]) return { tier: saved, forced: false, source: "stored" };
  const g = gpu.toLowerCase();
  if (/swiftshader|llvmpipe|softpipe|basic render|software|mesa offscreen/.test(g)) return { tier: "low", forced: false, source: "gpu" };
  // Integrated graphics usually manage medium; the probe can still promote nothing, only step down.
  if (/intel|uhd|iris|hd graphics|mali|adreno|powervr|apple gpu/.test(g) && !/arc/.test(g)) return { tier: "high", forced: false, source: "gpu", integrated: true };
  return { tier: "high", forced: false, source: "gpu" };
}

export function remember(tier) { try { localStorage.setItem(KEY, tier); } catch {} }
export function lower(tier) { const i = ORDER.indexOf(tier); return ORDER[Math.min(ORDER.length - 1, i + 1)]; }
