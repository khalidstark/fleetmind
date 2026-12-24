// The shared app context: state, views, the socket's send, a tiny event bus,
// and one requestAnimationFrame that repaints everything that changed since the last frame.
export const app = {
  st: {
    init: null, snap: null, generation: 0, connected: false, everConnected: false, demo: null, tab: "chat",
    timeline: [], bus: [], focusTruck: null, lastCommand: [],
  },
  views: {},
  view: null,
  _send: null,
  send(msg) { return this._send ? this._send(msg) : false; },
  _ev: {},
  on(name, fn) { (this._ev[name] ||= []).push(fn); },
  emit(name, ...a) { for (const fn of this._ev[name] || []) { try { fn(...a); } catch (err) { console.error(name, err); } } },
  eachView(fn) { for (const v of Object.values(this.views)) fn(v); },
};

// ------------------------------------------------------------------ one repaint per frame
const renderers = new Map();   // name -> fn
const dirty = new Set();
let queued = false;
export function renderer(name, fn) { renderers.set(name, fn); }
export function schedule(...names) {
  for (const n of names) dirty.add(n);
  if (!queued) { queued = true; requestAnimationFrame(frame); }
}
const tickers = new Set();     // run every frame while registered (cheap checks only)
export function everyFrame(fn) { tickers.add(fn); if (!queued) { queued = true; requestAnimationFrame(frame); } return () => tickers.delete(fn); }
function frame(now) {
  queued = false;
  const todo = [...dirty]; dirty.clear();
  for (const n of todo) { const fn = renderers.get(n); if (fn) { try { fn(); } catch (err) { console.error("render", n, err); } } }
  for (const fn of tickers) { try { if (fn(now) === false) tickers.delete(fn); } catch (err) { console.error(err); tickers.delete(fn); } }
  if (tickers.size && !queued) { queued = true; requestAnimationFrame(frame); }
}
