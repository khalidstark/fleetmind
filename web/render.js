// The 2D plan: a top view of the warehouse, drawn as a clean sheet. It makes no decisions: positions come from
// the World, routes and known obstacles come from FleetMind.
// Everything normal is neutral (racks, walls, waiting trucks). Colour is kept for a forklift's identity and its
// route, and for trouble. Drawn as vectors at the screen's own pixel ratio, so it is sharp at any size and zoom,
// and only redrawn when something changed.

export const ROBOT_COLOURS = ["#F2B705", "#1FA3A3", "#E0589A", "#8B6CF6", "#F2762E", "#6DB33F", "#4E8FE0", "#B8860B", "#9C5B3B", "#5A6B7D"];

const THEMES = {
  light: { ground: "#e7e7e4", floor: "#ffffff", aisle: "#f5f5f3", wall: "#a9a9a5", wallLine: "#1b1b1b", rack: "#dcdcd8", rackLine: "#b9b9b4", rackText: "#4a4a48",
    ink: "#000000", ink2: "#4a4a4a", paper: "#ffffff", line: "rgba(0,0,0,.09)", red: "#a81810", onRed: "#ffffff", redLine: "#a81810", orange: "#f08019", onOrange: "#000000",
    ok: "#0f8a8a", okText: "#0a6f6f", trailer: "#ffffff", trailerLine: "#8d8d89", fill: "#3a3a3a", casing: "#ffffff", fork: "#3f4652", off: "#9b9b98", wood: "#c9a26b" },
  dark: { ground: "#0c0d0e", floor: "#1f2123", aisle: "#1a1b1d", wall: "#3a3c3f", wallLine: "#8b8d91", rack: "#34373a", rackLine: "#4a4d51", rackText: "#c4c6c9",
    ink: "#f1f1f1", ink2: "#b4b6ba", paper: "#111213", line: "rgba(255,255,255,.06)", red: "#a81810", onRed: "#ffffff", redLine: "#ff4b3a", orange: "#ff962e", onOrange: "#000000",
    ok: "#26b3b3", okText: "#4fd1d1", trailer: "#1a1b1d", trailerLine: "#6a6d71", fill: "#d5d6d8", casing: "#111213", fork: "#a9aeb6", off: "#6b6e72", wood: "#b48e5a" },
};
const FONT = '"Helvetica Neue", Helvetica, Arial, "Liberation Sans", sans-serif';
const STATUS = { offline: "No signal", error: "Broken down", blocked: "Blocked", charging: "Charging", paused: "Paused" };
const TRAILER = 3.1;             // trailer length outside the wall, in squares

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

// Which edges carry the length and width labels: the ones without truck doors.
export function dimSides(docks) {
  const used = new Set(docks.map((d) => d.side));
  return { length: used.has("t") ? "b" : "t", width: used.has("l") ? "r" : "l" };
}

const lum = (hex) => { const v = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const inkOn = (hex) => (lum(hex) > 0.2 ? "#000000" : "#ffffff");
const sameCell = (a, b) => a === b || (!!a && !!b && a[0] === b[0] && a[1] === b[1]);

export class MapView {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.sheet = document.createElement("canvas");      // the parts that do not move, redrawn only when the view changes
    this.layout = null; this.grid = []; this.snap = null;
    this.anim = new Map();      // robot id -> {from, to, t0, head}
    this.yaw = new Map();       // robot id -> {ang, t}
    this.tickMs = 220;
    this._hover = null; this._selected = null; this._tool = "select"; this._focusTruck = null;
    this.colours = {};
    this.flash = [];            // [{cell, t0}]
    this.zoom = 1; this.pan = [0, 0]; this.moved = false;
    this.P = THEMES[document.documentElement.dataset.theme] || THEMES.light;
    this.still = matchMedia("(prefers-reduced-motion: reduce)");
    this.active = true; this.dirty = true; this.sheetDirty = true; this.busyUntil = 0; this.lastDraw = 0;
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    this.input();
    const loop = (now) => {
      requestAnimationFrame(loop);
      if (!this.active) return;
      const moving = now < this.busyUntil || this.flash.length || this.flight, pulse = this.pulsing && !this.still.matches && now - this.lastDraw > 32;
      if (this.dirty || moving || pulse) { this.dirty = false; this.lastDraw = now; this.draw(now); }
    };
    requestAnimationFrame(loop);
  }

  get hover() { return this._hover; }
  set hover(c) { if (!sameCell(c, this._hover)) { this._hover = c; this.dirty = true; } }
  get selected() { return this._selected; }
  set selected(id) { if (id !== this._selected) { this._selected = id; this.dirty = true; } }
  get tool() { return this._tool; }
  set tool(t) { this._tool = t; this.dirty = true; }

  setLayout(init) {
    this.layout = init; this.grid = init.grid;
    this.anim.clear(); this.yaw.clear(); this.colours = {}; this._selected = null; this.snap = null; this.flash = [];
    this.pad = { l: 0.6, r: 0.6, t: 0.6, b: 0.6 };
    this.docks = this.findDocks();
    for (const d of this.docks) this.pad[d.side] = TRAILER + 0.35;
    this.dims = dimSides(this.docks);
    if (init.size_m) for (const side of Object.values(this.dims)) this.pad[side] = Math.max(this.pad[side], 1.5);
    this.blocks = shelfBlocks(this.grid);
    this.aisleOf = new Map();
    for (const a of init.aisles) for (const c of a.cells) this.aisleOf.set(c.join(","), a);
    this.fit();
    this.resize();
  }
  setGrid(grid) { this.grid = grid; this.blocks = shelfBlocks(grid); this.sheetDirty = this.dirty = true; }
  activate(on) { this.active = on; if (on) this.resize(); }
  setTheme(t) { this.P = THEMES[t] || THEMES.light; this.sheetDirty = this.dirty = true; }
  setConnected(on) { this.connected = on; this.canvas.style.filter = on ? "" : "grayscale(1) opacity(.55)"; this.dirty = true; }
  setFocusTruck(id) { this._focusTruck = id; this.dirty = true; }
  setDims(on) { if (this.showDims !== on) { this.showDims = on; this.sheetDirty = this.dirty = true; } }      // the measure lines come with "About this site"
  setTruckWords(on) { if (this.truckWords !== on) { this.truckWords = on; this.dirty = true; } }      // the Trucks panel is out of sight: the plan carries its figures

  update(snap, tickMs) {
    this.tickMs = tickMs;
    const now = performance.now();
    snap.world.robots.forEach((r, i) => {
      if (!this.colours[r.id]) this.colours[r.id] = ROBOT_COLOURS[i % ROBOT_COLOURS.length];
      const a = this.anim.get(r.id), cur = a ? this.lerp(a, now) : r.pos;
      const moved = !a || a.to[0] !== r.pos[0] || a.to[1] !== r.pos[1], turned = a && (a.head[0] !== r.heading[0] || a.head[1] !== r.heading[1]);
      if (moved) this.anim.set(r.id, { from: cur, to: r.pos, t0: now, head: r.heading }); else a.head = r.heading;
      if (moved || turned) this.busyUntil = Math.max(this.busyUntil, now + Math.max(60, tickMs) * 1.6);
    });
    this.snap = snap;
    this.pulsing = (snap.fleet.alerts || []).some((a) => a.state === "raised" && a.severity !== "info");
    this.dirty = true;
  }
  lerp(a, now) {
    const k = Math.min(1, (now - a.t0) / Math.max(60, this.tickMs));
    return [a.from[0] + (a.to[0] - a.from[0]) * k, a.from[1] + (a.to[1] - a.from[1]) * k];
  }

  // ------------------------------------------------------------ geometry, pan and zoom
  resize() {
    const el = this.canvas.parentElement, w = el.clientWidth, h = el.clientHeight, dpr = window.devicePixelRatio || 1;
    if (w < 2 || h < 2) return;
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) { this.canvas.width = pw; this.canvas.height = ph; }
    this.dpr = dpr; this.W = w; this.H = h;
    this.place();
    if (this.layout) { this.dirty = false; this.lastDraw = performance.now(); this.draw(this.lastDraw); }   // same frame: no blank flash while a divider moves
  }
  place() {
    if (!this.layout || !this.W) return;
    const { l, r, t, b } = this.pad, cols = this.layout.w + l + r, rows = this.layout.h + t + b, m = Math.min(16, this.W * 0.03);
    this.fitCs = Math.max(2, Math.min((this.W - 2 * m) / cols, (this.H - 2 * m) / rows));
    this.cs = this.fitCs * this.zoom;
    this.ox = (this.W - cols * this.cs) / 2 + l * this.cs + this.pan[0] * this.cs;
    this.oy = (this.H - rows * this.cs) / 2 + t * this.cs + this.pan[1] * this.cs;
    this.sheetDirty = this.dirty = true;
  }
  fit() { this.zoom = 1; this.pan = [0, 0]; this.moved = false; this.flight = null; this.place(); }
  zoomAt(f, px = this.W / 2, py = this.H / 2) {
    if (!this.layout) return;
    const z = Math.max(0.6, Math.min(Math.max(8, 130 / this.fitCs), this.zoom * f)), cs = this.fitCs * z;
    const gx = (px - this.ox) / this.cs, gy = (py - this.oy) / this.cs;      // this floor point stays under the pointer
    this.zoom = z; this.pan = this.panFor(px - gx * cs, py - gy * cs, cs); this.moved = z !== 1 || this.pan[0] !== 0; this.flight = null;
    this.clamp(); this.place();
  }
  panFor(ox, oy, cs) {
    const { l, r, t, b } = this.pad, cols = this.layout.w + l + r, rows = this.layout.h + t + b;
    return [(ox - (this.W - cols * cs) / 2) / cs - l, (oy - (this.H - rows * cs) / 2) / cs - t];
  }
  panBy(dx, dy) { this.pan = [this.pan[0] + dx / this.cs, this.pan[1] + dy / this.cs]; this.moved = true; this.flight = null; this.clamp(); this.place(); }
  clamp() { const { w, h } = this.layout; this.pan = [Math.max(-w * 0.6, Math.min(w * 0.6, this.pan[0])), Math.max(-h * 0.6, Math.min(h * 0.6, this.pan[1]))]; }

  input() {
    const cv = this.canvas, touch = new Map();
    let last = null, pinch = null;
    cv.addEventListener("wheel", (e) => { e.preventDefault(); const b = cv.getBoundingClientRect(); this.zoomAt(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0016)), e.clientX - b.left, e.clientY - b.top); }, { passive: false });
    cv.addEventListener("pointerdown", (e) => {
      touch.set(e.pointerId, [e.clientX, e.clientY]);
      if (this._tool === "select" || e.button === 1) { last = [e.clientX, e.clientY]; cv.setPointerCapture(e.pointerId); }
    });
    cv.addEventListener("pointermove", (e) => {
      if (touch.has(e.pointerId)) touch.set(e.pointerId, [e.clientX, e.clientY]);
      if (touch.size === 2) {
        const [a, b] = [...touch.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]), r = cv.getBoundingClientRect(), mid = [(a[0] + b[0]) / 2 - r.left, (a[1] + b[1]) / 2 - r.top];
        if (pinch) { this.zoomAt(d / pinch.d, ...mid); this.panBy(mid[0] - pinch.mid[0], mid[1] - pinch.mid[1]); }
        pinch = { d, mid }; last = null; return;
      }
      if (last && touch.has(e.pointerId)) { this.panBy(e.clientX - last[0], e.clientY - last[1]); last = [e.clientX, e.clientY]; }
    });
    const up = (e) => { touch.delete(e.pointerId); if (touch.size < 2) pinch = null; if (!touch.size) last = null; };
    cv.addEventListener("pointerup", up); cv.addEventListener("pointercancel", up);
    cv.addEventListener("dblclick", (e) => { const b = cv.getBoundingClientRect(); this.zoomAt(1.8, e.clientX - b.left, e.clientY - b.top); });
    cv.addEventListener("keydown", (e) => {
      const s = 48, k = e.key;
      if (k === "ArrowLeft") this.panBy(s, 0); else if (k === "ArrowRight") this.panBy(-s, 0); else if (k === "ArrowUp") this.panBy(0, s); else if (k === "ArrowDown") this.panBy(0, -s);
      else if (k === "+" || k === "=") this.zoomAt(1.25); else if (k === "-") this.zoomAt(0.8); else if (k === "0") this.fit(); else return;
      e.preventDefault();
    });
  }

  toScreen(x, y) { return [this.ox + x * this.cs, this.oy + y * this.cs]; }
  cellAt(px, py) {
    if (!this.layout) return null;
    const x = Math.floor((px - this.ox) / this.cs), y = Math.floor((py - this.oy) / this.cs);
    return x >= 0 && y >= 0 && x < this.layout.w && y < this.layout.h ? [x, y] : null;
  }
  robotAt(cell) {
    if (!this.snap || !cell) return null;
    return this.snap.world.robots.find((r) => r.pos[0] === cell[0] && r.pos[1] === cell[1]) || null;
  }
  // The forklift under the pointer, with the same generous size it is drawn at.
  robotNear(px, py) {
    if (!this.snap) return null;
    let best = null, bd = Math.max(16, this.cs * 0.7);
    const now = performance.now();
    for (const r of this.snap.world.robots) {
      const a = this.anim.get(r.id); if (!a) continue;
      const p = this.lerp(a, now), [x, y] = this.toScreen(p[0] + 0.5, p[1] + 0.5), d = Math.hypot(px - x, py - y);
      if (d < bd) { bd = d; best = r; }
    }
    return best;
  }
  dockAt(px, py) { return this.docks?.find((d) => { const [x, y, w, h] = this.trailer(d); return px >= this.ox + x && px <= this.ox + x + w && py >= this.oy + y && py <= this.oy + y + h; }) || null; }

  // Where something is on the canvas, and how big a circle holds it. Used to tie an alert to its spot.
  spotOf(e) {
    if (!e || !this.layout || !this.cs) return null;
    const cs = this.cs;
    if (e.kind === "robot") { const a = this.anim.get(e.id); if (a) { const p = this.lerp(a, performance.now()), [x, y] = this.toScreen(p[0] + 0.5, p[1] + 0.5); return { x, y, r: Math.max(24, cs * 1.15) }; } }
    if (e.kind === "truck") { const d = this.docks.find((k) => k.id === e.id); if (d) { const [x, y, w, h] = this.trailer(d); return { x: this.ox + x + w / 2, y: this.oy + y + h / 2, r: Math.max(26, Math.hypot(w, h) / 2 + 4) }; } }
    let c = e.cell;
    if (!c && e.kind === "aisle") { const a = this.aisle(e.id); if (a) c = a.cells[a.cells.length >> 1]; }
    if (!c) return null;
    const [x, y] = this.toScreen(c[0] + 0.5, c[1] + 0.5);
    return { x, y, r: Math.max(24, cs * 1.15) };
  }
  announce(entity, alert, cell) { this.announced = entity; this.announcedAlert = alert; this.announcedCell = cell ? cell.join(",") : null; this.dirty = true; }
  aisle(id) { return this.layout.aisles.find((a) => a.name === id || a.id === id || a.name === `Aisle ${id}`); }
  flyTo(e) {
    if (!e || !this.layout) return;
    if (e.kind === "robot") this.selected = e.id;
    const s = this.spotOf(e); if (!s) return;
    // bring it into the middle, zoomed in enough to see what is going on
    const gx = (s.x - this.ox) / this.cs, gy = (s.y - this.oy) / this.cs, z = Math.max(this.zoom, Math.min(2, 60 / this.fitCs)), cs = this.fitCs * z;
    const to = { zoom: z, pan: this.panFor(this.W / 2 - gx * cs, this.H / 2 - gy * cs, cs) };
    this.moved = true;
    if (this.still.matches) { this.zoom = to.zoom; this.pan = to.pan; this.clamp(); this.place(); }
    else this.flight = { from: { zoom: this.zoom, pan: [...this.pan] }, to, t0: performance.now() };
    this.flash.push({ cell: [gx - 0.5, gy - 0.5], t0: performance.now() });
  }

  ch(x, y) { return (this.grid[y] || "")[x] || "#"; }
  findDocks() {
    const out = {}, { w, h } = this.layout;
    this.grid.forEach((row, y) => [...row].forEach((c, x) => {
      if (c >= "1" && c <= "9") { const side = y === h - 1 ? "b" : y === 0 ? "t" : x === 0 ? "l" : "r"; (out[c] ||= { dock: c, side, cells: [] }).cells.push([x, y]); }
    }));
    return Object.values(out).map((d) => {
      const xs = d.cells.map((p) => p[0]), ys = d.cells.map((p) => p[1]), t = this.layout.trucks.find((k) => k.dock === d.dock);
      return { ...d, id: t ? t.id : `Truck ${d.dock}`, x0: Math.min(...xs), x1: Math.max(...xs) + 1, y0: Math.min(...ys), y1: Math.max(...ys) + 1 };
    });
  }
  // The trailer outside a door, wide enough for its words when there is room, in canvas pixels from the origin.
  trailer(d) {
    const cs = this.cs, tall = d.side === "b" || d.side === "t";
    const gaps = this.docks.filter((o) => o !== d && o.side === d.side).map((o) => Math.abs(tall ? (o.x0 + o.x1 - d.x0 - d.x1) / 2 : (o.y0 + o.y1 - d.y0 - d.y1) / 2));
    const span = tall ? d.x1 - d.x0 : d.y1 - d.y0, room = Math.min(...gaps, 6) - 0.4;
    const across = Math.max(span, Math.min(room, tall ? Math.max(span + 1, 118 / cs) : span + 0.6)) * cs, L = TRAILER * cs;
    const cx = (d.x0 + d.x1) / 2 * cs, cy = (d.y0 + d.y1) / 2 * cs;
    if (d.side === "b") return [cx - across / 2, d.y1 * cs + 3, across, L];
    if (d.side === "t") return [cx - across / 2, d.y0 * cs - 3 - L, across, L];
    if (d.side === "l") return [d.x0 * cs - 3 - L, cy - across / 2, L, across];
    return [d.x1 * cs + 3, cy - across / 2, L, across];
  }

  // ------------------------------------------------------------ drawing
  draw(now = performance.now()) {
    if (!this.layout || !this.cs) return;
    if (this.flight) {
      const F = this.flight, k = Math.min(1, (now - F.t0) / 420), e = k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2;
      this.zoom = F.from.zoom + (F.to.zoom - F.from.zoom) * e;
      this.pan = [0, 1].map((i) => F.from.pan[i] + (F.to.pan[i] - F.from.pan[i]) * e);
      if (k >= 1) this.flight = null;
      this.place();
    }
    const c = this.ctx, cs = this.cs;
    if (this.sheetDirty) { this.sheetDirty = false; this.drawSheet(); }
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.drawImage(this.sheet, 0, 0);
    c.setTransform(this.dpr, 0, 0, this.dpr, this.ox * this.dpr, this.oy * this.dpr);
    this.tags = [];
    this.drawTrucks(c, cs);
    if (this.snap) {
      this.drawBlocked(c, cs, now);
      this.drawSlots(c, cs);
      this.drawRoutes(c, cs, now);
      this.drawRobots(c, cs, now);
      this.drawMarks(c, cs, now);
    }
    this.drawFlash(c, cs, now);
    this.drawHover(c, cs);
    this.drawTags(c);
  }

  drawSheet() {
    const s = this.sheet, P = this.P, cs = this.cs, { w, h } = this.layout;
    s.width = this.canvas.width; s.height = this.canvas.height;
    const c = s.getContext("2d");
    c.fillStyle = P.ground; c.fillRect(0, 0, s.width, s.height);
    c.setTransform(this.dpr, 0, 0, this.dpr, this.ox * this.dpr, this.oy * this.dpr);
    const snapPx = (v) => Math.round(v * this.dpr) / this.dpr;       // cell edges on whole device pixels: crisp lines at any zoom
    const X = [], Y = []; for (let i = 0; i <= w; i++) X.push(snapPx(i * cs)); for (let i = 0; i <= h; i++) Y.push(snapPx(i * cs));
    c.fillStyle = P.floor; c.fillRect(0, 0, X[w], Y[h]);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const ch = this.ch(x, y), W = X[x + 1] - X[x], H = Y[y + 1] - Y[y];
      if (ch === "#") c.fillStyle = P.wall; else if (ch >= "A" && ch <= "Z") c.fillStyle = P.rack; else if (this.aisleOf.has(x + "," + y)) c.fillStyle = P.aisle; else continue;
      c.fillRect(X[x], Y[y], W, H);
    }
    if (cs > 13) {                                                    // floor squares, only when they are big enough to help
      c.strokeStyle = P.line; c.lineWidth = 1; c.beginPath();
      for (let x = 1; x < w; x++) { c.moveTo(X[x], Y[1]); c.lineTo(X[x], Y[h - 1]); }
      for (let y = 1; y < h; y++) { c.moveTo(X[1], Y[y]); c.lineTo(X[w - 1], Y[y]); }
      c.stroke();
    }
    // racks: a neutral block, a line per bay, one letter
    c.strokeStyle = P.rackLine; c.lineWidth = 1;
    c.textAlign = "center"; c.textBaseline = "middle";
    for (const b of this.blocks) {
      c.beginPath();
      for (let y = b.y0; y <= b.y1; y++) for (let x = b.x0; x <= b.x1; x++) if (this.ch(x, y) === b.ch) c.rect(X[x] + 0.5, Y[y] + 0.5, X[x + 1] - X[x] - 1, Y[y + 1] - Y[y] - 1);
      c.stroke();
      const bw = (b.x1 - b.x0 + 1) * cs, bh = (b.y1 - b.y0 + 1) * cs, size = Math.min(34, bw * 0.62, bh * 0.62, Math.max(12, cs * 1.05));
      if (size >= 7) { c.fillStyle = P.rackText; c.font = `700 ${size}px ${FONT}`; c.fillText(b.ch, (b.x0 + b.x1 + 1) / 2 * cs, (b.y0 + b.y1 + 1) / 2 * cs + size * 0.04); }
    }
    // one ink line where the wall meets the floor
    c.strokeStyle = P.wallLine; c.lineWidth = Math.max(1, Math.min(2, cs * 0.06)); c.beginPath();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (this.ch(x, y) !== "#") continue;
      const open = (dx, dy) => { const a = x + dx, b = y + dy; return a >= 0 && b >= 0 && a < w && b < h && this.ch(a, b) !== "#"; };
      if (open(0, 1)) { c.moveTo(X[x], Y[y + 1]); c.lineTo(X[x + 1], Y[y + 1]); }
      if (open(0, -1)) { c.moveTo(X[x], Y[y]); c.lineTo(X[x + 1], Y[y]); }
      if (open(1, 0)) { c.moveTo(X[x + 1], Y[y]); c.lineTo(X[x + 1], Y[y + 1]); }
      if (open(-1, 0)) { c.moveTo(X[x], Y[y]); c.lineTo(X[x], Y[y + 1]); }
    }
    c.stroke();
    // chargers
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (this.ch(x, y) === "c") {
      const m = cs * 0.14, u = cs / 10, a = X[x] + cs / 2, b = Y[y] + cs / 2;
      c.strokeStyle = P.ok; c.lineWidth = Math.max(1.2, cs * 0.05); c.strokeRect(X[x] + m, Y[y] + m, cs - 2 * m, cs - 2 * m);
      c.fillStyle = P.ok; c.beginPath(); c.moveTo(a + u, b - 3 * u); c.lineTo(a - 2 * u, b + 0.5 * u); c.lineTo(a - 0.2 * u, b + 0.5 * u); c.lineTo(a - u, b + 3 * u); c.lineTo(a + 2 * u, b - 0.5 * u); c.lineTo(a + 0.2 * u, b - 0.5 * u); c.closePath(); c.fill();
    }
    // aisle numbers, once they can be read
    const af = Math.min(15, cs * 0.46);
    if (af >= 9) { c.fillStyle = P.ink2; c.font = `400 ${af}px ${FONT}`; for (const a of this.layout.aisles) { const [x, y] = a.cells[0]; c.fillText(a.name.replace("Aisle ", ""), (x + 0.5) * cs, (y + 0.5) * cs); } }
    if (this.showDims) this.drawDims(c, cs, P);
  }

  drawDims(c, cs, P) {
    const m = this.layout.size_m; if (!m || cs < 9) return;
    const { w, h } = this.layout, off = 0.75 * cs, f = Math.max(13, Math.min(15, cs * 0.45));
    c.strokeStyle = P.ink2; c.fillStyle = P.ink2; c.lineWidth = 1; c.font = `400 ${f}px ${FONT}`; c.textAlign = "center"; c.textBaseline = "middle";
    const line = (x0, y0, x1, y1, text, turn) => {
      const mx = (x0 + x1) / 2, my = (y0 + y1) / 2, half = c.measureText(text).width / 2 + 8, t = 4;
      c.beginPath();
      if (turn) { c.moveTo(x0, y0); c.lineTo(x0, my - half); c.moveTo(x0, my + half); c.lineTo(x0, y1); c.moveTo(x0 - t, y0); c.lineTo(x0 + t, y0); c.moveTo(x0 - t, y1); c.lineTo(x0 + t, y1); }
      else { c.moveTo(x0, y0); c.lineTo(mx - half, y0); c.moveTo(mx + half, y0); c.lineTo(x1, y0); c.moveTo(x0, y0 - t); c.lineTo(x0, y0 + t); c.moveTo(x1, y0 - t); c.lineTo(x1, y0 + t); }
      c.stroke(); c.save(); c.translate(mx, my); if (turn) c.rotate(-Math.PI / 2); c.fillText(text, 0, 1); c.restore();
    };
    const tag = (v) => `${m.assumed ? "about " : ""}${v} m`;
    const y = this.dims.length === "t" ? -off : h * cs + off, x = this.dims.width === "l" ? -off : w * cs + off;
    line(cs, y, (w - 1) * cs, y, tag(m.x), false); line(x, cs, x, (h - 1) * cs, tag(m.y), true);
  }

  // A truck at its door: who, how full, and how much time is left. Late is a solid block; the rest stay quiet.
  drawTrucks(c, cs) {
    const P = this.P, trucks = this.snap ? this.snap.fleet.trucks : [];
    c.textBaseline = "alphabetic";
    for (const d of this.docks) {
      const t = trucks.find((k) => k.id === d.id) || {}, [x, y, w, h] = this.trailer(d), need = t.needed > 0, done = need && t.loaded >= t.needed;
      const late = need && !done && t.risk === "late", risk = need && !done && t.risk === "at_risk", full = this.truckWords, words = full || this._focusTruck === d.id || ((late || risk) && this.announced !== d.id);
      const bg = late ? P.red : risk ? P.orange : P.trailer, fg = late ? P.onRed : risk ? P.onOrange : need ? P.ink : P.ink2;
      // the door
      const door = d.side === "b" || d.side === "t" ? [d.x0 * cs, d.y0 * cs, (d.x1 - d.x0) * cs, cs] : [d.x0 * cs, d.y0 * cs, cs, (d.y1 - d.y0) * cs];
      c.fillStyle = late ? P.red : risk ? P.orange : P.floor; c.fillRect(...door);
      c.fillStyle = bg; c.strokeStyle = late ? P.redLine : risk ? P.orange : this._focusTruck === d.id ? P.ink : P.trailerLine; c.lineWidth = this._focusTruck === d.id ? 3 : 1.25;
      this.rr(c, x, y, w, h, Math.min(7, cs * 0.2)); c.fill(); c.stroke();
      if (w < 40 || h < 26) continue;
      // words: name and count on the first line, the time below in larger type
      const pad = Math.min(9, w * 0.09), fs = Math.max(13, Math.min(15, cs * 0.44)), roomy = w > 96 && h > 58;
      let ty = y + pad + fs * 0.82;
      c.save(); c.beginPath(); c.rect(x, y, w, h); c.clip();
      c.fillStyle = fg; c.textAlign = "left"; c.font = `700 ${fs}px ${FONT}`; c.fillText(d.id, x + pad, ty);
      if (need && words) {
        c.textAlign = "right"; c.font = `400 ${fs}px ${FONT}`; const cnt = `${t.loaded}/${t.needed}`;
        if (full && w > c.measureText(cnt).width + fs * 5) c.fillText(cnt, x + w - pad, ty);
        const by = ty + fs * 0.55, bh = Math.max(3, Math.min(6, cs * 0.14)), bw = w - 2 * pad;
        if (full) { c.fillStyle = fg; c.globalAlpha = 0.24; c.fillRect(x + pad, by, bw, bh); c.globalAlpha = 1; }
        c.fillStyle = late || risk ? fg : done ? P.ok : P.fill; if (full) c.fillRect(x + pad, by, bw * Math.min(1, t.loaded / t.needed), bh);
        const m = t.margin_min, txt = done ? "Loaded" : t.hold ? "On hold" : typeof m === "number" ? `${this.mins(m)} ${m < 0 ? "late" : "spare"}` : "";
        if (txt && h > fs * 3.4) {
          const big = Math.min(late || risk ? 24 : 19, h - (by + bh - y) - pad - 2, (w - 2 * pad) / (txt.length * 0.5));
          if (big >= 10) { c.textAlign = "left"; c.fillStyle = done ? P.okText : fg; c.font = `${late || risk ? 700 : 400} ${big}px ${FONT}`; c.fillText(txt, x + pad, by + bh + big * 1.02 + 3); }
        }
      } else if (!need && full && roomy && t.departs) { c.font = `400 13px ${FONT}`; c.fillText(`departs ${t.departs}`, x + pad, ty + fs * 1.25); }
      c.restore();
    }
  }
  mins(m) { const a = Math.abs(m); return a < 1 ? "under 1 min" : a < 60 ? `${Math.round(a)} min` : `${Math.floor(a / 60)} h ${Math.round(a % 60)} min`; }

  drawSlots(c, cs) {
    const seen = new Set();
    for (const t of this.snap.fleet.tasks) {
      if (t.status === "picked") continue;
      const k = t.slot.join(","); if (seen.has(k)) continue; seen.add(k);
      c.strokeStyle = t.robot ? this.colours[t.robot] : this.P.ink2; c.lineWidth = Math.max(2, cs * 0.1);
      const m = c.lineWidth / 2 + 1; c.strokeRect(t.slot[0] * cs + m, t.slot[1] * cs + m, cs - 2 * m, cs - 2 * m);
    }
  }

  // A route is a solid line in the forklift's colour with a paper edge, ending in an arrowhead. It does not crawl:
  // on this plan, movement is kept for forklifts and for trouble.
  drawRoutes(c, cs, now) {
    c.lineCap = "round"; c.lineJoin = "round";
    const robots = [...this.snap.fleet.robots].sort((a, b) => (a.id === this._selected) - (b.id === this._selected));
    for (const r of robots) {
      if (!r.route || r.route.length < 2 || !r.online) continue;
      const a = this.anim.get(r.id); if (!a) continue;
      const p = this.lerp(a, now), sel = this._selected === r.id, dim = this._selected && !sel;
      let start = 0;
      for (let i = 0; i < Math.min(3, r.route.length); i++) if (r.route[i][0] === a.to[0] && r.route[i][1] === a.to[1]) start = i;
      const pts = [[(p[0] + 0.5) * cs, (p[1] + 0.5) * cs], ...r.route.slice(start).map(([x, y]) => [(x + 0.5) * cs, (y + 0.5) * cs])];
      if (pts.length < 2) continue;
      const lw = Math.max(2.5, Math.min(7, cs * (sel ? 0.17 : 0.12)));
      c.globalAlpha = dim ? 0.25 : 1;
      c.beginPath(); pts.forEach((q, i) => (i ? c.lineTo(...q) : c.moveTo(...q)));
      c.strokeStyle = this.P.casing; c.lineWidth = lw + Math.max(2, lw * 0.7); c.stroke();
      c.strokeStyle = this.colours[r.id]; c.lineWidth = lw; c.stroke();
      const e = pts[pts.length - 1]; let q = pts[pts.length - 2]; for (let i = pts.length - 2; i >= 0 && Math.hypot(e[0] - q[0], e[1] - q[1]) < 1; i--) q = pts[i];
      const ang = Math.atan2(e[1] - q[1], e[0] - q[0]), s = Math.max(7, cs * 0.3);
      c.save(); c.translate(...e); c.rotate(ang); c.beginPath(); c.moveTo(s * 0.7, 0); c.lineTo(-s * 0.5, -s * 0.62); c.lineTo(-s * 0.5, s * 0.62); c.closePath();
      c.strokeStyle = this.P.casing; c.lineWidth = 2; c.stroke(); c.fillStyle = this.colours[r.id]; c.fill(); c.restore();
      c.globalAlpha = 1;
    }
  }

  // A blocked aisle is hatched end to end; the square itself is a solid block with a cross.
  drawBlocked(c, cs, now) {
    const P = this.P, known = new Set(this.snap.fleet.known_obstacles.map((p) => p.join(","))), real = new Set(this.snap.world.obstacles.map((p) => p.join(",")));
    const crit = new Set((this.snap.fleet.alerts || []).filter((a) => a.state !== "resolved" && a.severity === "critical" && a.entity?.cell).map((a) => a.entity.cell.join(",")));
    for (const k of new Set([...known, ...real])) {
      const [x, y] = k.split(",").map(Number), told = known.has(k), hot = crit.has(k), col = hot ? P.red : P.orange, on = hot ? P.onRed : P.onOrange, a = this.aisleOf.get(k);
      if (a && told) {
        // the run of this aisle that the obstacle closes
        const run = a.cells.filter(([ax, ay]) => !this.gap(a, [ax, ay], [x, y]));
        c.save(); c.beginPath(); for (const [ax, ay] of run) c.rect(ax * cs, ay * cs, cs + 0.5, cs + 0.5); c.clip();
        c.strokeStyle = col; c.globalAlpha = 0.5; c.lineWidth = Math.max(1.2, cs * 0.05); c.beginPath();
        const xs = run.map((q) => q[0]), ys = run.map((q) => q[1]), X0 = Math.min(...xs) * cs, X1 = (Math.max(...xs) + 1) * cs, Y0 = Math.min(...ys) * cs, Y1 = (Math.max(...ys) + 1) * cs, st = Math.max(7, cs * 0.3);
        for (let i = X0 - (Y1 - Y0); i < X1; i += st) { c.moveTo(i, Y1); c.lineTo(i + (Y1 - Y0), Y0); }
        c.stroke(); c.restore();
      }
      const m = cs * 0.06, px = x * cs + m, py = y * cs + m, s = cs - 2 * m;
      if (real.has(k) && told) { c.fillStyle = col; c.fillRect(px, py, s, s); } else { c.fillStyle = P.floor; c.fillRect(px, py, s, s); c.strokeStyle = col; c.lineWidth = Math.max(2, cs * 0.08); c.setLineDash([cs * 0.18, cs * 0.12]); c.strokeRect(px + 1, py + 1, s - 2, s - 2); c.setLineDash([]); }
      c.strokeStyle = real.has(k) && told ? on : col; c.lineWidth = Math.max(2, cs * 0.1); c.lineCap = "round"; c.beginPath();
      const q = s * 0.27; c.moveTo(px + q, py + q); c.lineTo(px + s - q, py + s - q); c.moveTo(px + s - q, py + q); c.lineTo(px + q, py + s - q); c.stroke();
      if (k !== this.announcedCell) this.tags.push({ x: (x + 0.5) * cs, y: y * cs, text: told ? `${a ? a.name : "Square"} blocked` : "Obstacle, not reported yet", bg: told ? col : P.paper, fg: told ? on : P.ink, edge: col, rank: 2 });
    }
  }
  gap(a, p, q) {      // is there a break in the aisle between two of its squares?
    const has = new Set(a.cells.map((c) => c.join(","))), dx = Math.sign(q[0] - p[0]), dy = Math.sign(q[1] - p[1]);
    let [x, y] = p; for (let i = 0; i < 200 && (x !== q[0] || y !== q[1]); i++) { if (x !== q[0]) x += dx; else y += dy; if (!has.has(`${x},${y}`)) return true; }
    return false;
  }

  drawRobots(c, cs, now) {
    const P = this.P, fleet = Object.fromEntries(this.snap.fleet.robots.map((r) => [r.id, r]));
    const b = Math.max(7, cs * 0.3);                                      // half a body, never too small to read
    for (const r of this.snap.world.robots) {
      const a = this.anim.get(r.id); if (!a) continue;
      const p = this.lerp(a, now), cx = (p[0] + 0.5) * cs, cy = (p[1] + 0.5) * cs, col = this.colours[r.id], f = fleet[r.id] || {}, sel = this._selected === r.id;
      const want = Math.atan2(a.head[1], a.head[0]), last = this.yaw.get(r.id) ?? { ang: want, t: now }, turn = Math.atan2(Math.sin(want - last.ang), Math.cos(want - last.ang));
      const ang = last.ang + turn * (1 - Math.exp(-Math.min(200, now - last.t) / Math.max(20, this.tickMs * 0.28)));
      this.yaw.set(r.id, { ang, t: now });
      const off = r.offline || r.status === "offline", broken = r.broken || r.status === "error", body = off ? P.off : col;
      c.save(); c.translate(cx, cy);
      if (sel) { c.strokeStyle = P.ink; c.lineWidth = 3; c.beginPath(); c.arc(0, 0, b * 1.95, 0, 7); c.stroke(); }
      c.rotate(ang); c.translate(-b * 0.3, 0);
      c.fillStyle = P.fork; c.fillRect(b * 0.7, -b * 0.62, b * 1.15, b * 0.24); c.fillRect(b * 0.7, b * 0.38, b * 1.15, b * 0.24);
      if (r.load) { c.fillStyle = P.wood; c.strokeStyle = P.ink; c.lineWidth = 1.2; c.fillRect(b * 0.95, -b * 0.85, b * 1.05, b * 1.7); c.strokeRect(b * 0.95, -b * 0.85, b * 1.05, b * 1.7); }
      this.rr(c, -b * 1.05, -b, b * 1.95, b * 2, b * 0.34);
      c.strokeStyle = P.casing; c.lineWidth = Math.max(4, b * 0.4); c.stroke();
      c.fillStyle = body; c.fill(); c.strokeStyle = "#000"; c.lineWidth = Math.max(1.5, b * 0.13); c.stroke();
      c.restore();
      c.fillStyle = off ? "#000" : inkOn(col); c.textAlign = "center"; c.textBaseline = "middle"; c.font = `700 ${Math.max(13, b * 1.35)}px ${FONT}`;
      c.fillText(r.name.split(" ").pop(), cx - Math.cos(ang) * b * 0.36, cy - Math.sin(ang) * b * 0.36 + 1);
      // words beside a forklift only when they matter, or when it is picked
      const st = broken ? "error" : off ? "offline" : r.status, top = cy - b * 1.5;
      if (this.announced === r.id) {}                       // the briefing is saying it, with a ring round this forklift
      else if (broken || off) this.tags.push({ x: cx, y: top, text: STATUS[st], bg: P.red, fg: P.onRed, rank: 3 });
      else if (r.battery < 15) this.tags.push({ x: cx, y: top, text: `Battery ${Math.round(r.battery)}%`, bg: P.red, fg: P.onRed, rank: 3 });
      else if (r.battery < 25) this.tags.push({ x: cx, y: top, text: `Battery ${Math.round(r.battery)}%`, bg: P.orange, fg: P.onOrange, rank: 2 });
      else if (st === "blocked") this.tags.push({ x: cx, y: top, text: "Waiting", bg: P.orange, fg: P.onOrange, rank: 1 });
      else if (sel) this.tags.push({ x: cx, y: top, text: f.job || STATUS[st] || r.name, bg: P.ink, fg: P.paper, rank: 1 });
    }
  }

  // Open problems pulse slowly at their spot until someone acknowledges them; after that the ring stays, still.
  drawMarks(c, cs, now) {
    this.rings = [];
    const alerts = this.snap.fleet.alerts; if (!Array.isArray(alerts)) return;
    for (const al of alerts) {
      if (al.state === "resolved" || al.severity === "info" || !al.entity || al.entity.kind === "truck" || al.id === this.announcedAlert) continue;
      const s = this.spotOf(al.entity); if (!s) continue;
      const live = al.state === "raised", x = s.x - this.ox, y = s.y - this.oy; this.rings.push({ x, y, r: s.r * 0.86 + 2 });
      const k = this.still.matches ? 0 : (now % 1800) / 1800;
      c.strokeStyle = al.severity === "critical" ? this.P.redLine : this.P.orange; c.lineWidth = live ? 3 : 2;
      c.beginPath(); c.arc(x, y, s.r * 0.86, 0, 7); c.stroke();
      if (live && !this.still.matches) { c.globalAlpha = 1 - k; c.beginPath(); c.arc(x, y, s.r * (0.86 + k * 0.5), 0, 7); c.stroke(); c.globalAlpha = 1; }
    }
  }
  drawFlash(c, cs, now) {
    this.flash = this.flash.filter((f) => now - f.t0 < 1400);
    for (const f of this.flash) {
      const k = (now - f.t0) / 1400; c.strokeStyle = this.P.ink; c.lineWidth = 3; c.globalAlpha = 1 - k;
      c.beginPath(); c.arc((f.cell[0] + 0.5) * cs, (f.cell[1] + 0.5) * cs, cs * (0.8 + k * 1.2), 0, 7); c.stroke(); c.globalAlpha = 1;
    }
  }
  drawHover(c, cs) {
    if (!this._hover) return;
    const [x, y] = this._hover, col = { obstacle: this.P.orange, shelf: this.P.ink, aisle: this.P.red, select: this.P.ink2 }[this._tool];
    c.strokeStyle = col; c.lineWidth = this._tool === "select" ? 1.25 : 3; c.strokeRect(x * cs + 1.5, y * cs + 1.5, cs - 3, cs - 3);
  }
  // Tags are drawn last, at a fixed readable size, the most important on top, nudged up so they do not cover each other.
  drawTags(c) {
    const placed = []; c.textAlign = "left"; c.textBaseline = "middle"; c.font = `700 13px ${FONT}`;
    for (const t of this.tags.sort((a, b) => b.rank - a.rank)) {
      const w = c.measureText(t.text).width + 14, h = 21; let x = t.x - w / 2, y = t.y - h - 5;
      x = Math.max(-this.ox + 4, Math.min(this.W - this.ox - w - 4, x)); if (y < -this.oy + 4) y = t.y + this.cs + 5;
      const ring = this.rings?.find((q) => Math.hypot(q.x - Math.max(x, Math.min(x + w, q.x)), q.y - Math.max(y, Math.min(y + h, q.y))) < q.r);      // clear of a ring, not across it
      if (ring) { y = ring.y - ring.r - h - 2; if (y < -this.oy + 4) y = ring.y + ring.r + 2; }
      for (let i = 0; i < 6; i++) { const hit = placed.find((q) => x < q.x + q.w && x + w > q.x && y < q.y + h + 2 && y + h + 2 > q.y); if (!hit) break; y = hit.y - h - 3; }
      placed.push({ x, y, w });
      this.rr(c, x, y, w, h, 5); c.strokeStyle = t.edge && t.bg === this.P.paper ? t.edge : this.P.casing; c.lineWidth = 2; c.stroke(); c.fillStyle = t.bg; c.fill();
      c.fillStyle = t.fg; c.fillText(t.text, x + 7, y + h / 2 + 0.5);
    }
  }
  rr(c, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
  }
}
