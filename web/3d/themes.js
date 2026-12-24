// Palettes for the 3D view. The page sets document.documentElement.dataset.theme; the view follows it.
// Colour rules: no yellow, pink or green fills. Turquoise, blue, orange and ink carry the meaning.
export const THEMES = {
  light: {
    name: "light",
    bgTop: "#f3f5f7", bgBottom: "#d3d9df", fog: "#dfe4e8", fogDensity: 0.006,
    yard: "#c3c8cc", yardLine: "rgba(255,255,255,.55)",
    floor: "#cfcfca", floorRough: 0.55, speckLight: "rgba(255,255,255,.07)", speckDark: "rgba(40,44,50,.05)",
    joint: "rgba(28,36,48,.085)", rackShade: "rgba(28,36,48,.13)",
    wall: "#eef0f2", wallCap: "#aab2bb", plinth: "#8f98a3",
    rack: "#24508f", rackTie: "#3c6aa8", beam: "#e8770e",
    laneLine: "rgba(255,255,255,.96)", laneEdge: "rgba(28,36,48,.22)",
    hazard: "#e8770e", hazardBase: "#2a313b",
    mark: "rgba(28,36,48,.34)", markStrong: "rgba(28,36,48,.55)",
    staging: "rgba(36,80,143,.07)", stagingLine: "rgba(36,80,143,.55)",
    charger: "#13b5b5", chargerFloor: "rgba(19,181,181,.16)",
    body: "#e9e7e2", weight: "#2f343c",
    truck: "#f4f3ef", truckDark: "#2a323d", cab: "#2f6fb5", trailerStripe: "#24508f",
    ink: "#1c2430", orange: "#e8770e", red: "#d63a2f", turquoise: "#13b5b5", blue: "#2f6fd6", grey: "#8a929c",
    hemiSky: "#ffffff", hemiGround: "#9a9890", hemi: 0.32,
    sun: 2.1, sunColor: "#fff1dc", env: 0.5, exposure: 0.92,
    markEmissive: 0, bloom: { strength: 0.6, radius: 0.5, threshold: 1.6 },
    routeAlpha: 0.95,
  },
  dark: {
    name: "dark",
    bgTop: "#18202a", bgBottom: "#090c11", fog: "#0e1319", fogDensity: 0.008,
    yard: "#141a21", yardLine: "rgba(140,170,190,.12)",
    floor: "#2b323c", floorRough: 0.42, speckLight: "rgba(255,255,255,.035)", speckDark: "rgba(0,0,0,.08)",
    joint: "rgba(0,0,0,.22)", rackShade: "rgba(0,0,0,.22)",
    wall: "#3a434f", wallCap: "#56616e", plinth: "#262d36",
    rack: "#3b74c4", rackTie: "#4f86cf", beam: "#f08a2c",
    laneLine: "rgba(150,230,230,.85)", laneEdge: "rgba(0,0,0,.3)",
    hazard: "#f08a2c", hazardBase: "#161b22",
    mark: "rgba(190,215,230,.30)", markStrong: "rgba(190,215,230,.5)",
    staging: "rgba(80,140,230,.10)", stagingLine: "rgba(110,170,255,.65)",
    charger: "#22d3d3", chargerFloor: "rgba(34,211,211,.18)",
    body: "#c9ccd1", weight: "#1d2128",
    truck: "#c9ccd0", truckDark: "#1a2028", cab: "#2c5f9c", trailerStripe: "#3b74c4",
    ink: "#e6edf3", orange: "#f08a2c", red: "#ff5a4c", turquoise: "#22d3d3", blue: "#5b9bff", grey: "#6b7480",
    hemiSky: "#b8c8dc", hemiGround: "#20262e", hemi: 0.4,
    sun: 1.35, sunColor: "#dce8ff", env: 0.38, exposure: 1.05,
    markEmissive: 0.9, bloom: { strength: 0.75, radius: 0.55, threshold: 0.95 },
    routeAlpha: 1,
  },
};

export function pageTheme() {
  const t = typeof document !== "undefined" && document.documentElement.dataset.theme;
  if (t === "dark" || t === "light") return t;
  return typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
