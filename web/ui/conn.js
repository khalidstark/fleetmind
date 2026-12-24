// The WebSocket to the warehouse server: exponential backoff with jitter, an honest status,
// and a way to retry at once. Messages are only sent while the socket is open; callers decide what to do otherwise.
import { app } from "./core.js";

export function startConnection({ onMessage, onOpen, onClose, onRetryIn }) {
  let ws = null, attempt = 0, timer = null, retryAt = 0, countdown = null, downSince = null;
  const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;

  function open() {
    clearTimeout(timer); timer = null; clearInterval(countdown); countdown = null;
    try { ws = new WebSocket(url); } catch { return later(); }
    ws.onopen = () => {
      attempt = 0;
      const away = downSince ? Date.now() - downSince : 0; downSince = null;
      app.st.connected = true; app.st.everConnected = true;
      onOpen?.({ away });
    };
    ws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      onMessage(m);
    };
    ws.onclose = () => {
      const was = app.st.connected;
      app.st.connected = false; ws = null;
      if (!downSince) downSince = Date.now();
      onClose?.({ was });
      later();
    };
    ws.onerror = () => {};   // onclose follows and handles it
  }

  function later() {
    if (timer) return;
    const base = Math.min(10000, 500 * 2 ** attempt), wait = Math.round(base * (0.75 + Math.random() * 0.5));
    attempt = Math.min(attempt + 1, 6);
    retryAt = Date.now() + wait;
    timer = setTimeout(open, wait);
    clearInterval(countdown);
    const tick = () => onRetryIn?.(Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)));
    tick(); countdown = setInterval(tick, 500);
  }

  app._send = (msg) => {
    const fake = app.mock?.intercept?.(msg);
    if (fake) { setTimeout(() => onMessage({ type: "ack", for: msg.type, kind: msg.kind, req: msg.req, ...fake }), 60); return true; }
    if (ws && ws.readyState === 1) { ws.send(JSON.stringify(msg)); return true; }
    return false;
  };
  open();
  return { retryNow() { if (ws && ws.readyState <= 1) return; clearTimeout(timer); timer = null; attempt = 0; open(); } };
}
