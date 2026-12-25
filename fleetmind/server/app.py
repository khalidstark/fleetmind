"""Web server: runs the simulation in real time and streams it to the control-room page.

The page is a pure viewer plus a remote control: it draws what the World says, shows what
FleetMind thinks, and forwards the supervisor's chat and the demo "surprise" buttons.
"""
from __future__ import annotations

import asyncio
import json
import math
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from ..agents import settings
from ..agents.handover import Handover
from ..layout import list_layouts
from ..simulation import Simulation
from .solves_api import solves_router

WEB = Path(__file__).resolve().parent.parent.parent / "web"
FASTEST = 60.0    # 1x is real time: a step takes as long as a real forklift needs for one square (physics.tick_s)
MAX_COMMAND = 1000   # characters in one message to FleetMind; a longer one is refused, never cut
STALL_S = 20.0    # a page that has not taken a message for this long is dropped (it reconnects by itself)
ADVISOR_LOG = os.environ.get("FLEETMIND_ADVISOR_LOG") == "1"   # print the advisor's timing every 50 steps


class Runtime:
    def __init__(self):
        self.sim: Simulation | None = None
        self.clients: dict[WebSocket, dict] = {}
        self.running = True
        self.speed = 1.0
        self.generation = 0
        self._dirty = True
        self._behind = False       # a page still busy with its last message has something waiting
        self._next = time.monotonic()
        self._tasks: set[asyncio.Task] = set()
        self._advised = -1
        self._errors: dict[str, float] = {}      # error text -> last time it was written to the timeline
        self.start(os.environ.get("FLEETMIND_LAYOUT", "crossdock"))

    def start(self, layout_id: str) -> None:
        if layout_id not in {l["id"] for l in list_layouts()}:
            raise ValueError("unknown warehouse")
        if self.sim:
            self.sim.close()
        self.generation += 1
        self.sim = Simulation(layout_id, prefer_mqtt=os.environ.get("FLEETMIND_BUS", "auto") != "memory",
                              seed=7 + self.generation)
        self.sim.fleet.use_settings(settings.default_path())   # autonomy survives a switch and a restart
        self.sim.fleet.planner.warm_up()
        self.handover = Handover(self.sim)
        self.running = True
        self._next = time.monotonic() + 0.5
        for cur in self.clients.values():
            cur.update(timeline=0, chat=0, msg=0, init=False)
        s = self.sim.fleet.s
        s.log("orchestrator", "FleetMind online", f"{self.sim.layout['name']}: {len(s.robots)} forklifts, "
              f"{len(s.trucks)} trucks. Bus: {self.sim.bus_label}. Language: {self.sim.fleet.command.label}", "good")

    def step_s(self) -> float:
        """Seconds on the wall between two simulation steps at the chosen speed."""
        return self.sim.fleet.s.phys.tick_s / self.speed

    async def loop(self) -> None:
        last_send = 0.0
        while True:
            try:
                now = time.monotonic()
                if self.running and now >= self._next:
                    self.sim.world.step()
                    self._next = max(self._next + self.step_s(), now)
                    self._dirty = True
                n = self.sim.pump()
                n += await self.sim.fleet.drain()
                if n:
                    self.sim.pump()
                    self._dirty = True
                # the Advisor looks ahead once per simulation step, after the drain (never inside it)
                tick, stage = self.sim.fleet.s.tick, self.sim.fleet.s.stage
                if self.sim.fleet.advise():
                    await self.sim.fleet.drain()
                    self.sim.pump()
                    self._dirty = True
                if self.sim.fleet.s.stage != stage:
                    self._dirty = True
                if tick != self._advised:
                    self._advised, self._dirty = tick, True
                    if ADVISOR_LOG and tick % 50 == 0:
                        print("advisor", tick, self.sim.fleet.advisor.stats(), flush=True)
                if (self._dirty or self._behind) and (now - last_send) > 0.03:
                    self.broadcast()
                    last_send = now
            except Exception as e:  # keep the demo alive whatever happens
                print("runtime error:", repr(e))
                self.log_error("Runtime error in the main loop", e)
            await asyncio.sleep(0.012)

    def payload_for(self, cur: dict) -> dict:
        sim = self.sim
        s = sim.fleet.s
        out = {"type": "state", "running": self.running, "speed": self.speed, "tick_ms": self.step_s() * 1000,
               **sim.snapshot()}
        if not cur.get("init"):
            out["init"] = {**sim.static_view(), "layouts": list_layouts(), "generation": self.generation}
            cur["init"] = True
        if cur.get("grid_version") != sim.world.grid.version:
            out["grid"] = sim.world.grid.grid_strings()
            cur["grid_version"] = sim.world.grid.version
        # the page gets what it has not seen yet, by id: the timeline and chat are ring buffers
        out["timeline"] = s.timeline.since(cur["timeline"])
        out["chat"] = s.chat.since(cur["chat"])
        cur["timeline"], cur["chat"] = s.timeline.last_id, s.chat.last_id
        msgs = [m for m in sim.messages if m["id"] > cur["msg"]]
        if msgs:
            cur["msg"] = msgs[-1]["id"]
        out["messages"] = msgs[-60:]
        out["bus_count"] = sim._msg_seq
        return out

    def broadcast(self) -> None:
        """Send every page what it has not seen. Each page has its own send in flight, so one that
        stops reading (a sleeping phone) misses frames by itself instead of freezing the warehouse
        for everyone; it catches up from its cursors, or is dropped after STALL_S."""
        now, dirty, self._dirty, self._behind = time.monotonic(), self._dirty, False, False
        for ws, cur in list(self.clients.items()):
            cur["due"] = cur.get("due", True) or dirty
            sending = cur.get("sending")
            if sending is not None and not sending.done():
                if now - cur["since"] > STALL_S:
                    self.clients.pop(ws, None)
                    sending.cancel()
                    self.spawn(self._drop(ws))
                elif cur["due"]:
                    self._behind = True
                continue
            if cur["due"]:
                cur["due"], cur["since"] = False, now
                cur["sending"] = self.spawn(self._send(ws, json.dumps(self.payload_for(cur))))

    async def _send(self, ws: WebSocket, text: str) -> None:
        try:
            await ws.send_text(text)
        except Exception:
            self.clients.pop(ws, None)

    async def _drop(self, ws: WebSocket) -> None:
        try:
            await asyncio.wait_for(ws.close(code=1013), timeout=2)
        except Exception:
            pass

    def spawn(self, coro) -> asyncio.Task:
        """Run a coroutine in the background and log it if it fails (instead of losing the error)."""
        task = asyncio.get_running_loop().create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._task_done)
        return task

    def _task_done(self, task: asyncio.Task) -> None:
        self._tasks.discard(task)
        if task.cancelled():
            return
        e = task.exception()
        if e is not None:
            print("background task failed:", repr(e))
            self.log_error("A background task failed", e)

    def log_error(self, title: str, e: BaseException) -> None:
        """Put a failure on the timeline (the Logs window), at most once every 5 s per error."""
        text = f"{type(e).__name__}: {e}"[:300]
        now = time.monotonic()
        if now - self._errors.get(text, -1e9) < 5.0:
            return
        self._errors[text] = now
        try:
            self.sim.fleet.s.log("orchestrator", title, text, "warn")
            self._dirty = True
        except Exception:
            pass

    def act(self, msg: dict) -> dict:
        """One entry point for everything the page (or curl) can ask for."""
        kind = msg.get("type")
        # these two are kept and sent to every page: short plain words only
        for key, most in (("req", 64), ("by", 60)):
            if key in msg and not (isinstance(msg[key], str) and len(msg[key]) <= most):
                msg = {k: v for k, v in msg.items() if k != key}
        sim = self.sim
        self._dirty = True
        if kind == "command":
            text = msg.get("text")
            text = text.strip() if isinstance(text, str) else ""
            if len(text) > MAX_COMMAND:                    # never act on half a message
                return {"ok": False, "limit": MAX_COMMAND,
                        "error": f"That message has {len(text):,} characters and I can read {MAX_COMMAND:,} at a time. "
                                 "I did nothing with it. Please send it in shorter parts."}
            if text:
                run = msg.get("run")
                self.spawn(sim.fleet.handle_command(text, req=msg.get("req"),
                                                    about_run=int(run) if str(run or "").isdigit() else None))
            return {"ok": bool(text)} if text else {"ok": False, "error": "empty message"}
        fleet = sim.fleet
        if kind == "alert":
            aid, action = str(msg.get("id", "")), msg.get("action")
            if action not in ("ack", "resolve"):
                return {"ok": False, "error": "action must be ack or resolve"}
            a = fleet.s.alerts.alerts.get(aid)
            if a is None:
                return {"ok": False, "error": f"there is no alert {aid}"}
            done = (fleet.s.alerts.ack(aid, msg.get("by") or "supervisor") if action == "ack"
                    else fleet.s.alerts.resolve(aid, msg.get("by") or "supervisor"))
            if not done:
                return {"ok": False, "error": f"{aid} is already {a.state}", "alert": fleet.s.alerts.view(a)}
            return {"ok": True, "alert": fleet.s.alerts.view(a)}
        if kind == "suggestion":
            sid = str(msg.get("id", ""))
            accept = msg.get("accept", True) not in (False, "false", 0, "0", "no")
            sg = fleet.s.alerts.take(sid, accept)
            if sg is None:
                known = fleet.s.alerts.suggestions.get(sid)
                return {"ok": False, "error": (f"that suggestion was already {known.state}" if known
                                               else f"there is no suggestion {sid}")}
            if accept:   # pre-parsed intents, straight to the graph: no language model
                fleet.enqueue({"kind": "suggestion", "intents": [dict(i, _pre=True) for i in sg.intents],
                               "suggestion": sg.id, "alert": sg.alert, "req": msg.get("req")})
            return {"ok": True, "suggestion": sg.view()}
        if kind == "autonomy":
            try:
                rules = fleet.set_autonomy(str(msg.get("rule") or "all"), str(msg.get("level") or ""))
            except ValueError as e:
                return {"ok": False, "error": str(e)}
            return {"ok": True, "autonomy": dict(fleet.s.autonomy), "rules": rules}
        if kind == "digest":
            try:
                since = int(msg.get("since_tick") or 0)
            except (TypeError, ValueError):
                return {"ok": False, "error": "since_tick must be a number"}
            return fleet.advisor.digest(since)
        if kind == "event" and msg.get("kind") == "urgent_order":
            s = sim.fleet.s
            trucks = sorted(s.trucks.values(), key=lambda t: (t.needed, t.id))
            shelves = s.grid.shelf_names()
            shelf = shelves[(s.tick * 7 + 3) % len(shelves)]
            demand = {k: v for k, v in s.layout.get("demand", {}).items() if v > 0 and k in shelves}
            if demand:                      # a real site: urgent orders come from racks as often as they really did
                mark, acc = (s.tick * 37 + 11) % 1000 / 1000 * sum(demand.values()), 0.0
                for shelf, share in demand.items():
                    acc += share
                    if acc >= mark:
                        break
            text = f"Urgent: move 3 pallets from shelf {shelf} to {trucks[0].id} right now"
            self.spawn(sim.fleet.handle_command(text, req=msg.get("req")))
            return {"ok": True, "text": text}
        if kind == "event":
            args = {k: v for k, v in msg.items() if k not in ("type", "kind")}
            return sim.event(msg.get("kind", ""), **args)
        if kind == "edit":
            return sim.edit(msg["cell"], msg.get("kind", "shelf"))
        if kind == "control":
            a = msg.get("action")
            if a == "pause":
                self.running = False
            elif a == "resume":
                self.running, self._next = True, time.monotonic()
            elif a == "speed":
                value = float(msg.get("value", 1))
                if not math.isfinite(value):
                    return {"ok": False, "error": "speed must be a number"}
                self.speed = min(FASTEST, max(0.25, value))
                self._next = time.monotonic()
            elif a == "step":
                sim.world.step()
            elif a in ("layout", "reset"):
                self.start(msg.get("value") if a == "layout" else sim.layout_id)
            else:
                return {"ok": False}
            return {"ok": True}
        return {"ok": False, "error": "unknown action"}


runtime: Runtime | None = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    global runtime
    runtime = Runtime()
    task = asyncio.create_task(runtime.loop())
    yield
    task.cancel()
    runtime.sim.close()


app = FastAPI(title="FleetMind", lifespan=lifespan)


@app.get("/")
async def index():
    return FileResponse(WEB / "index.html", headers={"Cache-Control": "no-store"})


@app.get("/api/state")
async def api_state():
    return JSONResponse({**runtime.sim.static_view(), **runtime.sim.snapshot(),
                         "chat": runtime.sim.fleet.s.chat[-30:], "timeline": runtime.sim.fleet.s.timeline[-60:]})


@app.get("/api/log")
async def api_log():
    """Every decision, for audit: the agent timeline, the conversation and the last robot messages."""
    s = runtime.sim.fleet.s
    body = {"site": runtime.sim.layout["name"], "exported_at": s.now(), "kpi": s.snapshot()["kpi"],
            "conversation": s.history["chat"], "decisions": s.history["timeline"],
            "alerts": s.alerts.history(), "suggestions": [sg.view() | {"intents": sg.intents, "by": sg.by}
                                                          for sg in s.alerts.suggestions.values()],
            "autonomy": s.autonomy, "advisor": runtime.sim.fleet.advisor.stats(),
            "last_messages": list(runtime.sim.messages)[-200:]}
    return JSONResponse(body, headers={"Content-Disposition": 'attachment; filename="fleetmind-decision-log.json"'})


@app.get("/handover")
async def handover_page():
    return FileResponse(WEB / "handover.html", headers={"Cache-Control": "no-store"})


@app.get("/api/handover")
async def api_handover():
    """The shift handover as it stands now (agents/handover.py)."""
    return JSONResponse(runtime.handover.view(runtime.running), headers={"Cache-Control": "no-store"})


@app.get("/api/handover/{copy_id}")
async def api_handover_copy(copy_id: str):
    rec = runtime.handover.store.copy(copy_id)
    return JSONResponse(rec or {"ok": False, "error": "There is no handover with that number."}, status_code=200 if rec else 404)


@app.post("/api/handover")
async def api_handover_act(request: Request):
    raw = b""
    async for part in request.stream():
        raw += part
        if len(raw) > 32_768:
            return JSONResponse({"ok": False, "error": "That is too long to save."}, status_code=413)
    try:
        msg = json.loads(raw)
    except (ValueError, RecursionError):
        msg = None
    return JSONResponse(runtime.handover.act(msg, runtime.running))


def act_safely(msg) -> dict:
    """Runtime.act for input from outside: whatever arrives, the answer is an ok or a plain error."""
    if not isinstance(msg, dict):
        return {"ok": False, "error": "a message must be a JSON object with a type"}
    try:
        # what is kept must be fit to send on: half an emoji would break every later /api/state and log
        # download, and a number like 1e999 is not JSON (ValueError)
        msg = json.loads(json.dumps(msg, ensure_ascii=False, allow_nan=False).encode("utf-8", "replace"))
        return runtime.act(msg)
    except (ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError,
            RecursionError) as e:
        print("action refused:", str(msg.get("type"))[:40], repr(e)[:200])
        return {"ok": False, "error": "unknown warehouse" if str(e) == "unknown warehouse" else
                "that message is missing something or has a value I cannot use"}
    except Exception as e:
        print("action error:", repr(e))
        return {"ok": False, "error": "that did not work"}


@app.post("/api/action")
async def api_action(msg: dict):
    return JSONResponse(act_safely(msg))


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    runtime.clients[ws] = {"timeline": 0, "chat": 0, "msg": 0, "init": False}
    runtime._dirty = True
    try:
        while True:
            frame = await ws.receive()
            if frame["type"] == "websocket.disconnect":
                break
            try:
                msg = json.loads(frame.get("text") or "")
            except (ValueError, RecursionError):
                msg = None                        # not JSON, or a binary frame: answer it, keep the socket
            res = act_safely(msg)
            msg = msg if isinstance(msg, dict) else {}
            await ws.send_text(json.dumps({"type": "ack", "for": msg.get("type"), "kind": msg.get("kind"),
                                           "id": msg.get("id"), "req": msg.get("req"), **res}))
    except WebSocketDisconnect:
        pass
    finally:
        runtime.clients.pop(ws, None)


app.include_router(solves_router(lambda: runtime.sim))
app.mount("/", StaticFiles(directory=WEB), name="web")
