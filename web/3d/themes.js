// Palettes for the 3D view. The page sets document.documentElement.dataset.theme; the view follows it.
// Colour rules: no yellow, pink or green fills. Turquoise, blue, orange and ink carry the meaning.
export const THEMES = {
  light: {
    name: "light",
    bgTop: "#f4f4f2", bgBottom: "#f4f4f2", fog: "#f4f4f2", fogDensity: 0.006,
    yard: "#e8e9e9", yardFlat: "#f4f4f4", bay: "#c9c9c6", dim: "#5a5b5d",
    floor: "#a9abaa", floorRough: 0.55, speckLight: "rgba(255,255,255,.07)", speckDark: "rgba(40,44,50,.05)",
    joint: "rgba(28,36,48,.11)", rackShade: "rgba(28,36,48,.13)",
    wall: "#f0f0ee", wallCap: "#b2b4b6", plinth: "#a3a5a7",
    precast: "#c9cac9", clad: "#e4e5e6", cladOut: "#d5d8db", cut: "#9a9ea3", column: "#5b6168", steelDark: "#34383d",
    door: "#7a8088", seal: "#1d1f22", extinguisher: "#b3342c", plate: "#a7abb0",
    apron: "#b9bbbb", asphalt: "#7f8285", drain: "#5d6166",
    rack: "#24508f", rackTie: "#3c6aa8", beam: "#e8770e",
    laneLine: "rgba(255,255,255,.96)", laneEdge: "rgba(28,36,48,.22)",
    hazard: "#e8770e", hazardBase: "#26282b", keyline: "rgba(23,24,26,.85)",
    mark: "rgba(28,36,48,.34)", markStrong: "rgba(28,36,48,.55)",
    staging: "rgba(23,24,26,.025)", stagingLine: "rgba(36,80,143,.8)",
    charger: "#0f8a8a", chargerFloor: "rgba(15,138,138,.07)", chargerPad: "#0f8a8a", chargerBolt: "#ffffff", hazardKey: "rgba(255,255,255,.9)",
    body: "#e9e7e2", weight: "#2c2e31",
    truck: "#f4f3ef", truckDark: "#2a2c30", cab: "#2f6fb5", trailerStripe: "#24508f",
    ink: "#17181a", orange: "#e8770e", red: "#d63a2f", turquoise: "#0f8a8a", blue: "#2f6fd6", grey: "#8a929c",
    hemiSky: "#ffffff", hemiGround: "#b4b4b1", hemi: 0.45, hemiFlat: 2.1,
    sun: 2.1, sunColor: "#fffdfa", env: 0.5, exposure: 0.92,
    markEmissive: 0, bloom: { strength: 0.2, radius: 0.35, threshold: 1.8 },
    routeAlpha: 0.95, routeBand: "#ffffff", routeBandA: 0.88,
  },
  dark: {
    name: "dark",
    bgTop: "#17181a", bgBottom: "#17181a", fog: "#17181a", fogDensity: 0.008,
    yard: "#1c1d1f", yardFlat: "#242424", bay: "#3a3c3f", dim: "#8b8d91",
    floor: "#45484c", floorRough: 0.85, speckLight: "rgba(255,255,255,.035)", speckDark: "rgba(0,0,0,.08)",
    joint: "rgba(0,0,0,.22)", rackShade: "rgba(0,0,0,.22)",
    wall: "#4a4c50", wallCap: "#6a6c70", plinth: "#2c2e31",
    precast: "#4b4d51", clad: "#55585c", cladOut: "#4a4d51", cut: "#80848a", column: "#33373c", steelDark: "#1f2226",
    door: "#3d4146", seal: "#101113", extinguisher: "#b8392f", plate: "#5c6066",
    apron: "#2e3033", asphalt: "#1f2023", drain: "#101113",
    rack: "#3b74c4", rackTie: "#4f86cf", beam: "#f08a2c",
    laneLine: "rgba(235,236,238,.42)", laneEdge: "rgba(0,0,0,.3)",
    hazard: "#f08a2c", hazardBase: "#17181a", keyline: "rgba(8,9,10,.85)",
    mark: "rgba(235,236,238,.26)", markStrong: "rgba(235,236,238,.46)",
    staging: "rgba(255,255,255,.03)", stagingLine: "rgba(110,170,255,.65)",
    charger: "#26b3b3", chargerFloor: "rgba(38,179,179,.08)",
    body: "#c9ccd1", weight: "#1f2023",
    truck: "#c9ccd0", truckDark: "#1c1d20", cab: "#2c5f9c", trailerStripe: "#3b74c4",
    ink: "#ececec", orange: "#f08a2c", red: "#ff5a4c", turquoise: "#26b3b3", blue: "#5b9bff", grey: "#6b7480",
    hemiSky: "#d9dce0", hemiGround: "#26272a", hemi: 0.4, hemiFlat: 4.2,
    sun: 1.35, sunColor: "#f3f5f8", env: 0.38, exposure: 1.05,
    markEmissive: 0.45, bloom: { strength: 0.25, radius: 0.35, threshold: 1.3 },
    routeAlpha: 1,
  },
};

export function pageTheme() {
  const t = typeof document !== "undefined" && document.documentElement.dataset.theme;
  if (t === "dark" || t === "light") return t;
  return typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
