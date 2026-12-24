// Quality tiers. The view starts from ?hq / ?lq, then a remembered choice, then a guess from the GPU
// name, and a 2 s frame-rate probe steps down a tier when the machine cannot keep up. The probe's answer
// is kept per warehouse: a big site can need a lighter tier than a small one on the same machine.
export const TIERS = {
  // 16-sample AO at half resolution, 2x MSAA, bloom, forklift shadows, pixel ratio up to 2 (1.5 while moving)
  high: { name: "high", pr: 2, prMoving: 1.5, msaa: 2, ao: 0.5, aoSamples: 16, pdSamples: 8, smaa: false, bloom: true, bloomScale: 0.5,
    shadow: 2048, pbr: true, model: "glb", outline: true, grade: true, robotShadows: true, shadowHz: 30, aoMoving: true, motionFps: 60 },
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
  if (/swiftshader|llvmpipe|softpipe|basic render|software|mesa offscreen/.test(g)) return { tier: "low", forced: false, source: "software" };
  // Integrated graphics usually manage medium; the probe can still promote nothing, only step down.
  if (/intel|uhd|iris|hd graphics|mali|adreno|powervr|apple gpu/.test(g) && !/arc/.test(g)) return { tier: "high", forced: false, source: "gpu", integrated: true };
  return { tier: "high", forced: false, source: "gpu" };
}

const AUTO_KEY = "fleetmind.quality.auto";
// remember(tier): the user's own choice. rememberAuto: what the frame-time probe settled on.
export function remember(tier) { try { localStorage.setItem(KEY, tier); } catch {} }
export function forget() { try { localStorage.removeItem(KEY); localStorage.removeItem(AUTO_KEY); } catch {} }
export function rememberAuto(tier, gpu, site) {
  try { localStorage.setItem(AUTO_KEY, JSON.stringify({ gpu, sites: { ...autoSites(gpu), [site]: { tier, t: Date.now() } } })); } catch {}
}
// a probe result is kept for three days on the same GPU, then measured again
export function autoTier(gpu, site) {
  const a = autoSites(gpu)[site];
  return a && TIERS[a.tier] && Date.now() - a.t < 3 * 864e5 ? a.tier : null;
}
function autoSites(gpu) {
  try { const a = JSON.parse(localStorage.getItem(AUTO_KEY) || "null"); return a && a.gpu === gpu && a.sites || {}; } catch { return {}; }
}
export function lower(tier) { const i = ORDER.indexOf(tier); return ORDER[Math.min(ORDER.length - 1, i + 1)]; }
