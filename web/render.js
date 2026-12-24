// Draws the warehouse. It makes no decisions: positions come from the World,
// routes and known obstacles come from FleetMind.

export const ROBOT_COLOURS = ["#F2B705", "#1FA3A3", "#E0589A", "#8B6CF6", "#F2762E", "#6DB33F", "#4E8FE0", "#B8860B", "#9C5B3B", "#5A6B7D"];
// Two palettes, picked by setTheme(). Chargers are turquoise in both (they are lights, and the brand's "fine" colour).
const THEMES = {
  light: { INK: "#1c2430", RACK: "#24508f", RACK_BEAM: "#e9792b", WOOD: "#c9a26b", WOOD_D: "#9a7848", FLOOR: "#d3d0c8", FLOOR_AISLE: "#c8c5bc",
    WALL: "#3a4350", ORANGE: "#e4572e", TURQ: "#0f8a8a", RED: "#c42b1c", BLUE: "#2f6fd6", DOCK: "#f4f2ec", TRAILER: "#fbfaf7",
    CHARGER: "rgba(15,138,138,.22)", BOLT: "#0a5f5f", GRID: "rgba(28,36,48,.07)", LABEL: "rgba(255,255,255,.95)", STENCIL: "rgba(28,36,48,.42)",
    DIMBG: "#f6f5f1", DIMTEXT: "rgba(28,36,48,.9)", TRUCKTEXT: "#1c2430", OBST: "#fff", FORK: "#4b5563", OFF: "#9aa1ab", SLOT_FREE: "#fff" },
  dark: { INK: "#0d0f12", RACK: "#2d5ea6", RACK_BEAM: "#e9792b", WOOD: "#b48e5a", WOOD_D: "#7e6239", FLOOR: "#2a2d33", FLOOR_AISLE: "#25282d",
    WALL: "#0b0c0e", ORANGE: "#ff7a45", TURQ: "#26b3b3", RED: "#ff5d4f", BLUE: "#5a9bff", DOCK: "#33373e", TRAILER: "#3a3f47",
    CHARGER: "rgba(38,179,179,.22)", BOLT: "#5fd6d6", GRID: "rgba(255,255,255,.05)", LABEL: "rgba(255,255,255,.95)", STENCIL: "rgba(255,255,255,.35)",
    DIMBG: "#1a1c20", DIMTEXT: "rgba(240,240,240,.9)", TRUCKTEXT: "#eceae5", OBST: "#e8e6e1", FORK: "#9aa3af", OFF: "#5d636b", SLOT_FREE: "#e8e6e1" },
};
let P = THEMES.light;

export function shelfBlocks(grid) {
  const at = (x, y) => (grid[y] || "")[x] || "#", seen = new Set(), out = [];
  grid.forEach((row, y) => [...row].forEach((ch, x) => {
    if (ch < "A" || ch > "Z" || seen.has(x + "," + y)) return;
    const b = { ch, x0: x, x1: x, y0: y, y1: y }, todo = [[x, y]];
    seen.add(x + "," + y);
    while (todo.length) {
      const [cx, cy] = todo.pop();
      b.x0 = Math.min(b.x0, cx); b.x1 = Math.max(b.x1, cx); b.y0 = Math.min(b.y0, cy); b.y1 = Math.max(b.y1, cy);
      for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]]) {
        if (at(nx, ny) === ch && !seen.has(nx + "," + ny)) { seen.add(nx + "," + ny); todo.push([nx, ny]); }
      }
    }
    out.push(b);
  }));
  return out;
}

export class MapView {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.layout = null;
    this.grid = [];
    this.snap = null;
    this.anim = new Map();      // robot id -> {from, to, t0}
    this.yaw = new Map();       // robot id -> {ang, t}: the direction it is drawn facing
    this.tickMs = 220;
    this.hover = null;
    this.selected = null;
    this.tool = "select";
    this.colours = {};
    this.inset = { l: 12, r: 12, t: 50, b: 52 };
    this.flash = [];            // [{cell, t0, colour}]
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    this.active = true;
    const loop = () => { if (this.active) this.draw(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  setLayout(init) {
    this.layout = init;
    this.grid = init.grid;
    this.anim.clear();
    this.colours = {};
    this.selected = null;
    this.pad = { l: 0.7, r: 0.7, t: 0.7, b: 0.7 };
    this.docks = this.findDocks();
    for (const d of this.docks) this.pad[d.side] = 3.3;
    this.dims = dimSides(this.docks);
    if (init.size_m) for (const side of Object.values(this.dims)) this.pad[side] = Math.max(this.pad[side], 2.1);
    this.shelfLabels = this.findShelfLabels();
    this.resize();
  }

  activate(on) { this.active = on; if (on) this.resize(); }

  // ------------------------------------------------------------ the shared view API (see CONTRACT.md)
  setTheme(t) { P = THEMES[t] || THEMES.light; }
  setConnected(on) { this.connected = on; }
  setFocusTruck(id) { this.focusTruck = id; }
  // 2D has no camera: "fly to" selects a forklift and flashes the place.
  flyTo(entity) {
    if (!entity || !this.layout) return;
    let cells = [];
    if (entity.kind === "robot") {
      this.selected = entity.id;
      const r = this.snap && this.snap.world.robots.find(x => x.id === entity.id);
      if (r) cells = [r.pos];
    } else if (entity.kind === "truck") {
      const d = this.docks.find(d => d.id === entity.id);
      if (d) cells = d.cells;
    } else if (entity.kind === "aisle") {
      const a = this.layout.aisles.find(a => a.name === entity.id || a.id === entity.id);
      if (a) cells = a.cells;
    }
    if (entity.cell && !cells.length) cells = [entity.cell];
    const now = performance.now();
    for (const cell of cells) this.flash.push({ cell, t0: now });
  }

  setGrid(grid) { this.grid = grid; this.shelfLabels = this.findShelfLabels(); }

  update(snap, tickMs) {
    this.tickMs = tickMs;
    const now = performance.now();
    snap.world.robots.forEach((r, i) => {
      if (!this.colours[r.id]) this.colours[r.id] = ROBOT_COLOURS[i % ROBOT_COLOURS.length];
      const a = this.anim.get(r.id);
      const cur = a ? this.lerp(a, now) : r.pos;
      const moved = !a || a.to[0] !== r.pos[0] || a.to[1] !== r.pos[1];
      if (moved) this.anim.set(r.id, { from: cur, to: r.pos, t0: now, head: r.heading });
      else a.head = r.heading;
    });
    this.snap = snap;
  }

  lerp(a, now) {
    const k = Math.min(1, (now - a.t0) / Math.max(60, this.tickMs));
    return [a.from[0] + (a.to[0] - a.from[0]) * k, a.from[1] + (a.to[1] - a.from[1]) * k];
  }

  // ------------------------------------------------------------ geometry
  resize() {
    const p = this.canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(10, p.width * dpr);
    this.canvas.height = Math.max(10, p.height * dpr);
    this.dpr = dpr; this.W = p.width; this.H = p.height;
    if (!this.layout) return;
    const cols = this.layout.w + this.pad.l + this.pad.r, rows = this.layout.h + this.pad.t + this.pad.b;
    const { l, r, t, b } = this.inset;           // room kept free for the controls that float over the map
    this.cs = Math.max(4, Math.min((this.W - l - r) / cols, (this.H - t - b) / rows));
    this.ox = l + (this.W - l - r - cols * this.cs) / 2 + this.pad.l * this.cs;
    this.oy = t + (this.H - t - b - rows * this.cs) / 2 + this.pad.t * this.cs;
  }

  cellAt(px, py) {
    if (!this.layout) return null;
    const x = Math.floor((px - this.ox) / this.cs), y = Math.floor((py - this.oy) / this.cs);
    return x >= 0 && y >= 0 && x < this.layout.w && y < this.layout.h ? [x, y] : null;
  }

  robotAt(cell) {
    if (!this.snap || !cell) return null;
    return this.snap.world.robots.find(r => r.pos[0] === cell[0] && r.pos[1] === cell[1]) || null;
  }

  ch(x, y) { return (this.grid[y] || "")[x] || "#"; }

  findDocks() {
    const out = {}, { w, h } = this.layout;
    this.grid.forEach((row, y) => [...row].forEach((c, x) => {
      if (c >= "1" && c <= "9") {
        const side = y === h - 1 ? "b" : y === 0 ? "t" : x === 0 ? "l" : "r";
        (out[c] ||= { dock: c, side, cells: [] }).cells.push([x, y]);
      }
    }));
    return Object.values(out).map(d => {
      const t = this.layout.trucks.find(t => t.dock === d.dock);
      return { ...d, id: t ? t.id : `Truck ${d.dock}` };
    });
  }

  // One label per connected block of the same letter, so a letter used in two places gets two labels.
  findShelfLabels() {
    return shelfBlocks(this.grid);
  }

  // ------------------------------------------------------------ drawing
  draw() {
    const c = this.ctx;
    c.setTransform(this.dpr || 1, 0, 0, this.dpr || 1, 0, 0);
    c.clearRect(0, 0, this.W, this.H);
    if (!this.layout || !this.cs) return;
    const cs = this.cs, now = performance.now();
    c.save();
    c.translate(this.ox, this.oy);
    this.drawFloor(c, cs);
    this.drawDims(c, cs);
    this.drawTrucks(c, cs);
    if (this.snap) {
      this.drawTaskSlots(c, cs);
      this.drawRoutes(c, cs, now);
      this.drawObstacles(c, cs, now);
      this.drawRobots(c, cs, now);
    }
    if (this.snap) this.drawAlerts(c, cs, now);
    this.drawFlash(c, cs, now);
    this.drawHover(c, cs);
    c.restore();
    if (this.connected === false) { c.fillStyle = "rgba(20,22,26,.28)"; c.fillRect(0, 0, this.W, this.H); }
  }

  drawFloor(c, cs) {
    const { w, h } = this.layout;
    const aisle = new Set();
    for (const a of this.layout.aisles) for (const [x, y] of a.cells) aisle.add(x + "," + y);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const ch = this.ch(x, y), px = x * cs, py = y * cs;
      if (ch === "#") { c.fillStyle = P.WALL; c.fillRect(px, py, cs + 0.5, cs + 0.5); continue; }
      c.fillStyle = aisle.has(x + "," + y) ? P.FLOOR_AISLE : P.FLOOR;
      c.fillRect(px, py, cs + 0.5, cs + 0.5);
      if (ch >= "A" && ch <= "Z") this.drawShelf(c, cs, x, y, ch);
      else if (ch >= "1" && ch <= "9") { c.fillStyle = P.DOCK; c.fillRect(px, py, cs + 0.5, cs + 0.5); }
      else if (ch === "c") this.drawCharger(c, cs, px, py);
    }
    // floor grid
    c.strokeStyle = P.GRID; c.lineWidth = 1; c.beginPath();
    for (let x = 1; x < w; x++) { c.moveTo(x * cs, cs); c.lineTo(x * cs, (h - 1) * cs); }
    for (let y = 1; y < h; y++) { c.moveTo(cs, y * cs); c.lineTo((w - 1) * cs, y * cs); }
    c.stroke();
    // shelf letters
    c.textAlign = "center"; c.textBaseline = "middle";
    for (const b of this.shelfLabels) {
      const ch = b.ch, cx = (b.x0 + b.x1 + 1) / 2 * cs, cy = (b.y0 + b.y1 + 1) / 2 * cs;
      const s = Math.min(cs * 1.25, 30);
      c.font = `700 ${s}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
      c.fillStyle = "rgba(255,255,255,.95)";
      c.strokeStyle = P.RACK; c.lineWidth = Math.max(3, s / 5); c.lineJoin = "round";
      c.strokeText(ch, cx, cy + 1); c.fillText(ch, cx, cy + 1);
    }
    // aisle numbers, stencilled on the floor at the aisle mouth
    c.font = `600 ${Math.max(9, cs * 0.5)}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
    c.fillStyle = P.STENCIL;
    for (const a of this.layout.aisles) {
      const [x, y] = a.cells[0];
      c.fillText(a.name.replace("Aisle ", ""), (x + 0.5) * cs, (y + 0.5) * cs);
    }
  }

  // Length and width of the building, drawn like dimension lines on a plan.
  drawDims(c, cs) {
    const m = this.layout.size_m;
    if (!m) return;
    const { w, h } = this.layout, off = 1.15 * cs, tick = 0.35 * cs;
    const font = Math.max(13, Math.min(17, cs * 0.9));
    c.save();
    c.strokeStyle = P.DIMTEXT; c.fillStyle = P.DIMTEXT; c.lineWidth = 1.2;
    c.font = `600 ${font}px "Helvetica Neue", Helvetica, Arial, sans-serif`; c.textAlign = "center"; c.textBaseline = "middle";
    const tag = (v) => `${m.assumed ? "about " : ""}${v} m`;
    const line = (x0, y0, x1, y1, text, vertical) => {
      c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1);
      if (vertical) { c.moveTo(x0 - tick, y0); c.lineTo(x0 + tick, y0); c.moveTo(x1 - tick, y1); c.lineTo(x1 + tick, y1); }
      else { c.moveTo(x0, y0 - tick); c.lineTo(x0, y0 + tick); c.moveTo(x1, y1 - tick); c.lineTo(x1, y1 + tick); }
      c.stroke();
      const mx = (x0 + x1) / 2, my = (y0 + y1) / 2, tw = c.measureText(text).width + 12;
      c.save(); c.translate(mx, my); if (vertical) c.rotate(-Math.PI / 2);
      c.fillStyle = P.DIMBG; c.fillRect(-tw / 2, -font * 0.7, tw, font * 1.4);
      c.fillStyle = P.DIMTEXT; c.fillText(text, 0, 1); c.restore();
    };
    const yLen = this.dims.length === "t" ? -off : h * cs + off;
    line(cs, yLen, (w - 1) * cs, yLen, tag(m.x), false);
    const xWid = this.dims.width === "l" ? -off : w * cs + off;
    line(xWid, cs, xWid, (h - 1) * cs, tag(m.y), true);
    c.restore();
  }

  drawShelf(c, cs, x, y, ch) {
    const px = x * cs, py = y * cs, same = (dx, dy) => this.ch(x + dx, y + dy) === ch;
    c.fillStyle = P.RACK; c.fillRect(px, py, cs + 0.5, cs + 0.5);
    const m = cs * 0.16;
    c.fillStyle = P.WOOD; c.fillRect(px + m, py + m, cs - 2 * m, cs - 2 * m);
    c.strokeStyle = P.WOOD_D; c.lineWidth = 1; c.strokeRect(px + m + 0.5, py + m + 0.5, cs - 2 * m - 1, cs - 2 * m - 1);
    c.fillStyle = P.RACK_BEAM;                       // orange beams on the open faces
    const t = Math.max(1.5, cs * 0.07);
    if (!same(0, -1)) c.fillRect(px, py, cs, t);
    if (!same(0, 1)) c.fillRect(px, py + cs - t, cs, t);
    if (!same(-1, 0)) c.fillRect(px, py, t, cs);
    if (!same(1, 0)) c.fillRect(px + cs - t, py, t, cs);
  }

  drawCharger(c, cs, px, py) {
    c.fillStyle = P.CHARGER; c.fillRect(px + 1, py + 1, cs - 2, cs - 2);
    c.strokeStyle = P.TURQ; c.lineWidth = 1.5; c.strokeRect(px + 1.5, py + 1.5, cs - 3, cs - 3);
    c.fillStyle = P.BOLT; c.beginPath();
    const u = cs / 10, x = px + cs / 2, y = py + cs / 2;
    c.moveTo(x + u, y - 3 * u); c.lineTo(x - 2 * u, y + 0.5 * u); c.lineTo(x - 0.2 * u, y + 0.5 * u);
    c.lineTo(x - u, y + 3 * u); c.lineTo(x + 2 * u, y - 0.5 * u); c.lineTo(x + 0.2 * u, y - 0.5 * u);
    c.closePath(); c.fill();
  }

  drawTrucks(c, cs) {
    const trucks = this.snap ? this.snap.fleet.trucks : [];
    for (const d of this.docks) {
      const xs = d.cells.map(p => p[0]), ys = d.cells.map(p => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs) + 1, y0 = Math.min(...ys), y1 = Math.max(...ys) + 1;
      const L = 2.75;
      let r;
      if (d.side === "b") r = [x0, y1, x1 - x0, L];
      else if (d.side === "t") r = [x0, y0 - L, x1 - x0, L];
      else if (d.side === "l") r = [x0 - L, y0, L, y1 - y0];
      else r = [x1, y0, L, y1 - y0];
      const [rx, ry, rw, rh] = r.map(v => v * cs);
      const t = trucks.find(t => t.id === d.id) || {};
      const active = t.needed > 0, done = active && t.loaded >= t.needed;
      c.fillStyle = P.TRAILER; c.strokeStyle = P.INK; c.lineWidth = 2;
      this.rr(c, rx + 2, ry + 2, rw - 4, rh - 4, 4); c.fill(); c.stroke();
      if (t.hold || t.late) { c.fillStyle = "rgba(228,87,46,.13)"; this.rr(c, rx + 2, ry + 2, rw - 4, rh - 4, 4); c.fill(); }
      if (done) { c.fillStyle = "rgba(15,138,138,.2)"; this.rr(c, rx + 2, ry + 2, rw - 4, rh - 4, 4); c.fill(); }
      // pallets inside the trailer
      const vertical = d.side === "b" || d.side === "t";
      const n = t.needed || 0, per = vertical ? Math.max(2, Math.round(rw / cs) * 2) : Math.max(2, Math.round(rh / cs) * 2);
      const ps = Math.min(cs * 0.36, (vertical ? rw : rh) / per - 2);
      const labelH = Math.min(17, cs * 0.75);
      for (let i = 0; i < Math.min(n, per * 4); i++) {
        const a = i % per, b = Math.floor(i / per);
        let px, py;
        if (vertical) {
          px = rx + 6 + a * (ps + 2);
          py = d.side === "b" ? ry + 6 + b * (ps + 2) : ry + rh - 6 - ps - b * (ps + 2);
        } else {
          py = ry + 6 + a * (ps + 2);
          px = d.side === "r" ? rx + 6 + b * (ps + 2) : rx + rw - 6 - ps - b * (ps + 2);
        }
        c.fillStyle = i < t.loaded ? P.WOOD : P.SLOT_FREE;
        c.strokeStyle = i < t.loaded ? P.WOOD_D : "rgba(28,36,48,.3)"; c.lineWidth = 1;
        c.fillRect(px, py, ps, ps); c.strokeRect(px + 0.5, py + 0.5, ps - 1, ps - 1);
      }
      // label
      c.fillStyle = P.TRUCKTEXT; c.textAlign = "center"; c.textBaseline = "middle";
      c.font = `700 ${Math.min(17, cs * 0.72)}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
      const label = active ? `${d.id}  ${t.loaded}/${t.needed}` : d.id;
      let lx = rx + rw / 2, ly;
      if (vertical) ly = d.side === "b" ? ry + rh - labelH / 2 - 5 : ry + labelH / 2 + 5;
      else ly = ry + rh - labelH / 2 - 4;
      if (!vertical) { c.font = `700 ${Math.min(15, cs * 0.6)}px "Helvetica Neue", Helvetica, Arial, sans-serif`; }
      c.fillText(label, lx, ly, rw - 8);
    }
  }

  drawTaskSlots(c, cs) {
    const seen = new Set();
    for (const t of this.snap.fleet.tasks) {
      if (t.status === "picked") continue;
      const k = t.slot.join(","); if (seen.has(k)) continue; seen.add(k);
      const col = t.robot ? this.colours[t.robot] : P.SLOT_FREE;
      c.strokeStyle = col; c.lineWidth = Math.max(2, cs * 0.11);
      c.strokeRect(t.slot[0] * cs + 2, t.slot[1] * cs + 2, cs - 4, cs - 4);
    }
  }

  drawRoutes(c, cs, now) {
    c.lineCap = "round"; c.lineJoin = "round";
    for (const r of this.snap.fleet.robots) {
      if (!r.route || r.route.length < 2 || !r.online) continue;
      const a = this.anim.get(r.id); if (!a) continue;
      const p = this.lerp(a, now), col = this.colours[r.id];
      const sel = this.selected === r.id, dim = this.selected && !sel;
      // skip route cells the robot has already passed
      let start = 0;
      for (let i = 0; i < Math.min(3, r.route.length); i++)
        if (r.route[i][0] === a.to[0] && r.route[i][1] === a.to[1]) start = i;
      c.beginPath(); c.moveTo((p[0] + 0.5) * cs, (p[1] + 0.5) * cs);
      for (let i = start; i < r.route.length; i++) c.lineTo((r.route[i][0] + 0.5) * cs, (r.route[i][1] + 0.5) * cs);
      c.globalAlpha = dim ? 0.18 : 1;
      c.strokeStyle = P.INK; c.lineWidth = Math.max(3, cs * 0.2) + 2; c.setLineDash([]); c.globalAlpha *= 0.28; c.stroke();
      c.globalAlpha = dim ? 0.2 : 0.95;
      c.strokeStyle = col; c.lineWidth = Math.max(2.5, cs * (sel ? 0.22 : 0.16));
      c.setLineDash([cs * 0.32, cs * 0.3]); c.lineDashOffset = -(now / 55) % (cs * 0.62); c.stroke();
      c.setLineDash([]);
      const end = r.route[r.route.length - 1];
      c.fillStyle = col; c.strokeStyle = P.INK; c.lineWidth = 1.5;
      c.beginPath(); c.arc((end[0] + 0.5) * cs, (end[1] + 0.5) * cs, cs * 0.17, 0, 7); c.fill(); c.stroke();
      c.globalAlpha = 1;
    }
  }

  drawObstacles(c, cs, now) {
    const known = new Set(this.snap.fleet.known_obstacles.map(p => p.join(",")));
    const real = new Set(this.snap.world.obstacles.map(p => p.join(",")));
    const all = new Set([...known, ...real]);
    for (const k of all) {
      const [x, y] = k.split(",").map(Number), px = x * cs, py = y * cs;
      const isReal = real.has(k), isKnown = known.has(k);
      c.save();
      c.beginPath(); c.rect(px + 1.5, py + 1.5, cs - 3, cs - 3); c.clip();
      c.fillStyle = isReal ? P.OBST : "rgba(255,255,255,.4)"; c.fillRect(px, py, cs, cs);
      c.strokeStyle = isReal ? P.ORANGE : "rgba(228,87,46,.55)"; c.lineWidth = cs * 0.17;
      for (let i = -cs; i < cs * 2; i += cs * 0.4) { c.beginPath(); c.moveTo(px + i, py + cs); c.lineTo(px + i + cs, py); c.stroke(); }
      c.restore();
      c.lineWidth = 2;
      if (isKnown) { c.strokeStyle = P.INK; c.setLineDash([]); }
      else { c.strokeStyle = P.ORANGE; c.setLineDash([4, 3]); c.lineDashOffset = now / 60; }
      c.strokeRect(px + 1.5, py + 1.5, cs - 3, cs - 3); c.setLineDash([]);
      if (isReal && !isKnown) {       // pulse: nobody has told FleetMind yet
        const k2 = (now % 1400) / 1400;
        c.strokeStyle = `rgba(228,87,46,${0.7 * (1 - k2)})`; c.lineWidth = 2;
        c.beginPath(); c.arc(px + cs / 2, py + cs / 2, cs * (0.5 + k2 * 0.9), 0, 7); c.stroke();
      }
    }
  }

  drawRobots(c, cs, now) {
    const fleet = Object.fromEntries(this.snap.fleet.robots.map(r => [r.id, r]));
    for (const r of this.snap.world.robots) {
      const a = this.anim.get(r.id); if (!a) continue;
      const p = this.lerp(a, now), cx = (p[0] + 0.5) * cs, cy = (p[1] + 0.5) * cs;
      const col = this.colours[r.id], f = fleet[r.id] || {};
      // turn smoothly on the spot instead of snapping to the new direction
      const want = Math.atan2(a.head[1], a.head[0]), last = this.yaw.get(r.id) ?? { ang: want, t: now };
      const turn = Math.atan2(Math.sin(want - last.ang), Math.cos(want - last.ang));
      const ang = last.ang + turn * (1 - Math.exp(-Math.min(200, now - last.t) / Math.max(20, this.tickMs * 0.28)));
      this.yaw.set(r.id, { ang, t: now });
      const sel = this.selected === r.id;
      c.save(); c.translate(cx, cy);
      if (sel) { c.strokeStyle = P.INK; c.lineWidth = 2; c.setLineDash([5, 4]); c.lineDashOffset = -now / 50;
        c.beginPath(); c.arc(0, 0, cs * 0.78, 0, 7); c.stroke(); c.setLineDash([]); }
      c.rotate(ang);
      // sized and centred so the whole truck, forks and load included, turns inside its own square
      const b = cs * 0.28; c.translate(-b * 0.26, 0);
      // forks and carried pallet
      c.fillStyle = P.FORK; c.fillRect(b * 0.5, -b * 0.62, b * 1.05, b * 0.22); c.fillRect(b * 0.5, b * 0.4, b * 1.05, b * 0.22);
      if (r.load) {
        c.fillStyle = P.WOOD; c.strokeStyle = P.WOOD_D; c.lineWidth = 1.2;
        c.fillRect(b * 0.72, -b * 0.82, b * 0.95, b * 1.64); c.strokeRect(b * 0.72, -b * 0.82, b * 0.95, b * 1.64);
        c.beginPath(); c.moveTo(b * 0.72, 0); c.lineTo(b * 1.67, 0); c.stroke();
      }
      // body
      const off = r.offline, bad = r.broken;
      c.fillStyle = off ? P.OFF : col; c.strokeStyle = P.INK; c.lineWidth = Math.max(1.6, cs * 0.07);
      this.rr(c, -b * 1.15, -b * 0.9, b * 1.85, b * 1.8, b * 0.32); c.fill(); c.stroke();
      c.fillStyle = P.INK; c.fillRect(b * 0.46, -b * 0.72, b * 0.2, b * 1.44); // mast
      c.restore();
      // letter
      c.fillStyle = P.INK; c.textAlign = "center"; c.textBaseline = "middle";
      c.font = `700 ${Math.max(9, cs * 0.42)}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
      const lx = cx - Math.cos(ang) * b * 0.48, ly = cy - Math.sin(ang) * b * 0.48;
      c.fillText(r.name.split(" ").pop(), lx, ly + 1);
      // status marks
      if (bad) this.mark(c, cx, cy, cs, P.ORANGE, "!", now, true);
      else if (off) this.mark(c, cx, cy, cs, "#6b7280", "?", now, true);
      else if (r.status === "charging") this.mark(c, cx, cy, cs, P.TURQ, "+", now, false);
      else if (r.status === "blocked") this.mark(c, cx, cy, cs, P.ORANGE, "", now, true);
      else if (r.paused) this.mark(c, cx, cy, cs, "#6b7280", "II", now, false);
      if (r.battery < 25 && !bad && !off) {
        c.fillStyle = P.ORANGE; c.fillRect(cx - cs * 0.3, cy + cs * 0.44, cs * 0.6 * Math.max(0.08, r.battery / 100), cs * 0.09);
        c.strokeStyle = P.INK; c.lineWidth = 1; c.strokeRect(cx - cs * 0.3, cy + cs * 0.44, cs * 0.6, cs * 0.09);
      }
    }
  }

  mark(c, cx, cy, cs, col, text, now, pulse) {
    if (pulse) {
      const k = (now % 1100) / 1100;
      c.strokeStyle = col; c.globalAlpha = 1 - k; c.lineWidth = 2.5;
      c.beginPath(); c.arc(cx, cy, cs * (0.5 + k * 0.5), 0, 7); c.stroke(); c.globalAlpha = 1;
    }
    if (!text) return;
    const r = Math.max(6, cs * 0.26), x = cx + cs * 0.36, y = cy - cs * 0.36;
    c.fillStyle = col; c.strokeStyle = "#fff"; c.lineWidth = 1.5;
    c.beginPath(); c.arc(x, y, r, 0, 7); c.fill(); c.stroke();
    c.fillStyle = "#fff"; c.font = `700 ${r * 1.45}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
    c.textAlign = "center"; c.textBaseline = "middle"; c.fillText(text, x, y + 1);
  }

  // Open alerts on the map: a pulsing ring in the alert's colour (red critical, orange warning) on its forklift,
  // truck door or square. Acknowledged alerts keep a quiet, steady ring.
  drawAlerts(c, cs, now) {
    const alerts = this.snap.fleet.alerts;
    if (!Array.isArray(alerts)) return;
    const pos = Object.fromEntries(this.snap.world.robots.map(r => {
      const a = this.anim.get(r.id); return [r.id, a ? this.lerp(a, now) : r.pos];
    }));
    for (const al of alerts) {
      if (al.state === "resolved" || al.severity === "info" || !al.entity) continue;
      const col = al.severity === "critical" ? P.RED : P.ORANGE, e = al.entity, live = al.state === "raised";
      let pts = [];
      if (e.kind === "robot" && pos[e.id]) pts = [pos[e.id]];
      else if (e.kind === "truck") { const d = this.docks.find(d => d.id === e.id); if (d) pts = d.cells; }
      else if (e.cell) pts = [e.cell];
      const k = (now % 1500) / 1500;
      for (const [x, y] of pts) {
        const cx = (x + 0.5) * cs, cy = (y + 0.5) * cs;
        c.strokeStyle = col; c.lineWidth = 2.5; c.globalAlpha = live ? 0.9 : 0.45;
        c.beginPath(); c.arc(cx, cy, cs * 0.72, 0, 7); c.stroke();
        if (live) { c.globalAlpha = 0.6 * (1 - k); c.beginPath(); c.arc(cx, cy, cs * (0.72 + k * 0.7), 0, 7); c.stroke(); }
        c.globalAlpha = 1;
      }
    }
    if (this.focusTruck) {
      const d = this.docks.find(d => d.id === this.focusTruck);
      if (d) {
        const xs = d.cells.map(p => p[0]), ys = d.cells.map(p => p[1]);
        c.strokeStyle = P.BLUE; c.lineWidth = 3; c.setLineDash([6, 4]); c.lineDashOffset = -now / 40;
        c.strokeRect(Math.min(...xs) * cs - 3, Math.min(...ys) * cs - 3, (Math.max(...xs) - Math.min(...xs) + 1) * cs + 6, (Math.max(...ys) - Math.min(...ys) + 1) * cs + 6);
        c.setLineDash([]);
      }
    }
  }

  drawFlash(c, cs, now) {
    this.flash = this.flash.filter(f => now - f.t0 < 1800);
    for (const f of this.flash) {
      const k = (now - f.t0) / 1800, [x, y] = f.cell;
      c.strokeStyle = P.BLUE; c.lineWidth = 3; c.globalAlpha = 1 - k;
      for (const off of [0, 0.5]) {
        const kk = (k * 2 + off) % 1;
        c.beginPath(); c.arc((x + 0.5) * cs, (y + 0.5) * cs, cs * (0.5 + kk * 1.6), 0, 7); c.stroke();
      }
      c.globalAlpha = 1;
    }
  }

  drawHover(c, cs) {
    if (!this.hover) return;
    const [x, y] = this.hover;
    const colour = { obstacle: P.ORANGE, shelf: P.RACK, aisle: "#fff", select: P.INK }[this.tool];
    c.strokeStyle = colour; c.lineWidth = 2.5; c.strokeRect(x * cs + 1.5, y * cs + 1.5, cs - 3, cs - 3);
  }

  rr(c, x, y, w, h, r) {
    c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
  }
}

// Which edges carry the length and width labels: the ones without truck doors.
export function dimSides(docks) {
  const used = new Set(docks.map((d) => d.side));
  return { length: used.has("t") ? "b" : "t", width: used.has("l") ? "r" : "l" };
}
