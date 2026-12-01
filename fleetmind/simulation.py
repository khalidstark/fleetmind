"""Glue: one simulated warehouse + one FleetMind, joined only by the message bus.

Used by the web server (real time) and by the tests (as fast as possible).
"""
from __future__ import annotations

from collections import deque

from .agents.orchestrator import Orchestrator
from .bus.base import MessageBus, create_bus_pair
from .bus.topics import Topics
from .layout import load_layout
from .sim.world import World

ASSUMED_CELL_M = (3.0, 2.5)   # the real site's square, used to give hand-drawn sites a size


class Simulation:
    def __init__(self, layout_id: str = "crossdock", prefer_mqtt: bool = False, use_llm: bool | None = None,
                 delays: bool = True, seed: int = 7, time_limit_ms: int = 150, namespace: str = "fleet",
                 buses: tuple[MessageBus, MessageBus, str] | None = None):
        self.layout_id = layout_id
        self.layout = load_layout(layout_id)
        self.topics = Topics(namespace)
        self._own_buses = buses is None
        self.robot_bus, self.fleet_bus, self.bus_label = buses or create_bus_pair(prefer_mqtt)
        self.world = World(self.layout, self.robot_bus, self.topics, seed=seed, delays=delays)
        self.fleet = Orchestrator(self.layout, self.fleet_bus, self.topics, use_llm=use_llm,
                                  time_limit_ms=time_limit_ms)
        self.messages: deque[dict] = deque(maxlen=400)   # bus traffic for the inspector
        self._msg_seq = 0
        self.fleet_bus.subscribe(self.topics.all, self._tap)
        self.world.announce()
        self.pump()

    # ------------------------------------------------------------ bus
    def _tap(self, topic: str, payload: dict) -> None:
        if topic == self.topics.clock:
            return
        self._msg_seq += 1
        self.messages.append({"id": self._msg_seq, "tick": self.world.tick, "topic": topic, "payload": payload})

    def pump(self) -> int:
        n = self.fleet_bus.pump()
        if self.robot_bus is not self.fleet_bus:
            n += self.robot_bus.pump()
        return n

    async def settle(self) -> None:
        """Deliver messages and let the agents react until everything is quiet."""
        for _ in range(6):
            n = self.pump()
            n += await self.fleet.drain()
            if not n:
                break

    async def step(self, n: int = 1) -> None:
        for _ in range(n):
            self.world.step()
            await self.settle()

    async def say(self, text: str) -> str:
        before = len(self.fleet.s.chat)
        await self.fleet.handle_command(text)
        await self.settle()
        replies = [m["text"] for m in self.fleet.s.chat[before:] if m["role"] == "fleetmind"]
        return "\n".join(replies)

    def close(self) -> None:
        if self._own_buses:
            self.fleet_bus.close()
            if self.robot_bus is not self.fleet_bus:
                self.robot_bus.close()

    # ------------------------------------------------------------ world events (the "surprises")
    def event(self, kind: str, **kw) -> dict:
        w = self.world
        if kind == "toggle_obstacle":
            cell = tuple(kw["cell"])
            res = w.toggle_obstacle(cell)
            if res == "removed":
                # a person on the floor reports it clear (staff report, not a robot sensor)
                self.robot_bus.publish(self.topics.report, {"type": "cleared", "cell": list(cell)})
            return {"ok": res is not None, "result": res, "cell": list(cell)}
        if kind == "block_aisle":
            cells = w.grid.aisle(kw["aisle"]) or []
            free = [c for c in cells if w.static_free(c) and w.robot_at(c) is None]
            if not free:
                return {"ok": False}
            cell = free[len(free) // 2] if "at" not in kw else tuple(kw["at"])
            return {"ok": w.add_obstacle(cell), "cell": list(cell)}
        if kind == "block_route":
            cell = self._cell_on_a_route()
            if cell is None:
                return {"ok": False}
            return {"ok": w.add_obstacle(cell), "cell": list(cell), "aisle": self.fleet.s.aisle_of(cell)}
        if kind == "clear_obstacles":
            for c in list(w.obstacles):
                w.obstacles.discard(c)
                self.robot_bus.publish(self.topics.report, {"type": "cleared", "cell": list(c)})
            return {"ok": True}
        rid = kw.get("robot")
        if rid not in w.robots:
            return {"ok": False, "error": "unknown robot"}
        if kind == "breakdown":
            w.set_broken(rid, True)
        elif kind == "repair":
            w.set_broken(rid, False)
        elif kind == "disconnect":
            w.set_offline(rid, True)
        elif kind == "reconnect":
            w.set_offline(rid, False)
        elif kind == "drain":
            w.set_battery(rid, float(kw.get("level", 18)))
        else:
            return {"ok": False, "error": "unknown event"}
        return {"ok": True}

    def _cell_on_a_route(self):
        """Demo helper: a square inside a narrow aisle that a forklift is about to drive through."""
        s, w = self.fleet.s, self.world
        best = None
        for r in s.robots.values():
            cells = r.remaining_cells()
            goals = {cells[k] for k in r.order_actions if k < len(cells)} | ({cells[-1]} if cells else set())
            for k, c in enumerate(cells[2:-1], start=2):
                if c in goals or not w.static_free(c) or w.robot_at(c) or c in s.known_obstacles:
                    continue
                if any(abs(c[0] - g[0]) + abs(c[1] - g[1]) <= 1 for g in goals):
                    continue
                score = (0 if s.aisle_of(c) else 1, k)
                if best is None or score < best[0]:
                    best = (score, c)
        return best[1] if best else None

    def edit(self, cell, kind: str) -> dict:
        """Map editor: a permanent change, applied to the building and sent to FleetMind's master map."""
        cell = tuple(cell)
        ch = self.world.edit_cell(cell, kind)
        if ch is None:
            return {"ok": False}
        self.robot_bus.publish(self.topics.map, {"cell": list(cell), "char": ch})
        return {"ok": True, "char": ch}

    # ------------------------------------------------------------ viewer
    def static_view(self) -> dict:
        g = self.world.grid
        return {"id": self.layout_id, "name": self.layout["name"], "description": self.layout.get("description", ""),
                "grid": g.grid_strings(), "w": g.w, "h": g.h, "aisles": self.layout.get("aisles", []),
                "trucks": self.layout["trucks"], "scenario": self.layout.get("scenario", {}),
                **{k: self.layout[k] for k in ("source", "scale", "staging", "racks", "demand") if k in self.layout},
                "size_m": self.size_m(),
                "bus": self.bus_label, "llm": self.fleet.command.label, "llm_mode": self.fleet.command.mode}

    def size_m(self) -> dict:
        """Inside length and width of the building in metres. A site drawn to scale gives its own;
        a hand-drawn one is measured at the real site's square size (3.0 m by 2.5 m) and marked assumed."""
        sc = self.layout.get("scale")
        if sc and sc.get("building_m"):
            return {"x": sc["building_m"][0], "y": sc["building_m"][1], "assumed": False}
        g = self.world.grid
        cx, cy = ASSUMED_CELL_M
        return {"x": round((g.w - 2) * cx), "y": round((g.h - 2) * cy), "assumed": True}

    def snapshot(self) -> dict:
        return {"world": self.world.snapshot(), "fleet": self.fleet.s.snapshot(),
                "grid_version": self.world.grid.version}
