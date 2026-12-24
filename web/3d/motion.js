// Smooth motion: server snapshots are buffered by simulation tick and the view renders a little more
// than one tick behind, interpolating between the two ticks around that moment. A late or bunched
// message no longer makes the forklifts stop and start.
export class TickClock {
  constructor() { this.t0 = null; this.tickMs = 220; this.lastTick = -1; }
  reset() { this.t0 = null; this.lastTick = -1; }
  // a snapshot for simulation tick k arrived at local time now
  observe(k, now, tickMs) {
    if (tickMs !== this.tickMs) { this.tickMs = tickMs; this.t0 = null; }
    if (k < this.lastTick) this.t0 = null;                               // a new layout or a reset
    if (k === this.lastTick && this.t0 !== null) return;
    this.lastTick = k;
    const want = now - k * this.tickMs;
    if (this.t0 === null) { this.t0 = want; return; }
    const err = want - this.t0;                                          // >0: this tick arrived late
    if (err < 0) this.t0 = want;                                         // early: anchor to the earliest arrival
    else if (err > this.tickMs * 1.5) this.t0 = want;                    // paused, resumed or stalled: re-anchor
    else this.t0 += err * 0.06;                                          // drift slowly with the network
  }
  // the (fractional) tick to draw at local time now
  at(now, delay = 1.15) { return this.t0 === null ? this.lastTick : Math.min(this.lastTick, (now - this.t0) / this.tickMs - delay); }
}

// Recent positions and headings of one forklift, keyed by tick.
export class Track {
  constructor() { this.s = []; }
  push(k, pos, heading) {
    const last = this.s[this.s.length - 1];
    if (last && last.k === k) { last.x = pos[0]; last.y = pos[1]; last.hx = heading[0]; last.hy = heading[1]; return; }
    if (last && k < last.k) this.s.length = 0;
    this.s.push({ k, x: pos[0], y: pos[1], hx: heading[0], hy: heading[1] });
    if (this.s.length > 12) this.s.shift();
  }
  // { x, y, yaw, moving } at fractional tick t
  sample(t) {
    const s = this.s, n = s.length;
    if (!n) return null;
    if (t <= s[0].k || n === 1) return pose(s[0], s[0], 0);
    if (t >= s[n - 1].k) return pose(s[n - 1], s[n - 1], 0);
    let i = n - 2; while (i > 0 && s[i].k > t) i--;
    const a = s[i], b = s[i + 1], f = (t - a.k) / Math.max(1, b.k - a.k);
    return pose(a, b, f);
  }
}

function pose(a, b, f) {
  const dx = b.x - a.x, dy = b.y - a.y, moving = Math.abs(dx) + Math.abs(dy) > 0;
  // the heading the simulation reports for where the truck is going (it turns on the spot between moves)
  const h = moving || f >= 0.5 ? b : a, none = !h.hx && !h.hy;
  const hx = none ? (moving ? dx : 1) : h.hx, hy = none ? (moving ? dy : 0) : h.hy;
  return { x: a.x + dx * f, y: a.y + dy * f, yaw: Math.atan2(-hy, hx), moving };
}
