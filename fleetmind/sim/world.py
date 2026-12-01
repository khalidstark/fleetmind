"""The World: ground truth of the simulated warehouse.

Holds the true grid, the true obstacles and where every robot really is. Events such as
"block aisle 3" change squares here. FleetMind never reads this object; it only learns
about the world through robot state messages.
"""
from __future__ import annotations

import random

from ..bus.base import MessageBus
from ..bus.topics import Topics
from ..layout import GridMap
from .robot import RobotController

Cell = tuple[int, int]


class World:
    def __init__(self, layout: dict, bus: MessageBus, topics: Topics | None = None,
                 seed: int = 7, delays: bool = True):
        from ..physics import for_layout
        self.grid = GridMap(layout)
        self.phys = for_layout(layout)
        self.bus = bus
        self.topics = topics or Topics()
        self.rng = random.Random(seed)
        self.tick = 0
        self.obstacles: set[Cell] = set()
        self.robots: dict[str, RobotController] = {}
        for f in layout["forklifts"]:
            self.robots[f["id"]] = RobotController(
                f["id"], f.get("name", f["id"]), tuple(f["pos"]), f.get("battery", 100),
                bus, self.topics, random.Random(self.rng.random()), delays, self.phys)

    def announce(self) -> None:
        """Robots come online and report where they are."""
        for r in self.robots.values():
            r.publish_connection("ONLINE", self.tick)
            r.publish_state(self.tick)

    # ------------------------------------------------------------ physics
    def static_free(self, c: Cell) -> bool:
        return self.grid.drivable(c) and c not in self.obstacles

    def robot_at(self, c: Cell) -> RobotController | None:
        for r in self.robots.values():
            if r.pos == c:
                return r
        return None

    def step(self) -> None:
        self.tick += 1
        self.bus.publish(self.topics.clock, {"tick": self.tick})
        robots = list(self.robots.values())
        want: dict[str, Cell] = {}
        for r in robots:
            c = r.intent()
            if c is not None:
                want[r.id] = c
        occupied = {r.pos: r.id for r in robots}
        result: dict[str, bool] = {}
        # squares that are simply not free
        for rid, c in want.items():
            if not self.static_free(c):
                result[rid] = False
        # two robots heading for the same square: the first id wins, the other waits a tick. The
        # square is empty, so the loser must not report it as blocked: under heavy traffic it would
        # keep losing and the fleet would take an empty aisle mouth for an obstacle.
        giving_way: set[str] = set()
        claimed: dict[Cell, str] = {}
        for rid in sorted(want):
            if rid in result:
                continue
            c = want[rid]
            if c in claimed:
                result[rid] = False
                giving_way.add(rid)
            else:
                claimed[c] = rid
        # follower rule (Nagai and Okumura, IJCAI 2026): a square that was occupied when the step
        # began may not be entered during it, even if its occupant is driving away. If that truck
        # broke down mid-move the follower would hit it, so trucks keep one empty square apart.
        for rid, c in want.items():
            if rid in result:
                continue
            other = occupied.get(c)
            if other is None:
                result[rid] = True
                continue
            result[rid] = False
            if other in want and result.get(other) is not False and want[other] != self.robots[rid].pos:
                giving_way.add(rid)       # the occupant is leaving: a one-tick wait, not an obstacle
        for rid in want:
            result.setdefault(rid, False)  # unresolved cycles do not move
        for r in robots:
            c = want.get(r.id)
            if c is not None and result[r.id]:
                r.step(self.tick, c, None)
            else:
                r.step(self.tick, None, c, giving_way=r.id in giving_way)

    # ------------------------------------------------------------ events
    def toggle_obstacle(self, c: Cell) -> str | None:
        if c in self.obstacles:
            self.obstacles.discard(c)
            return "removed"
        if self.grid.drivable(c) and self.robot_at(c) is None:
            self.obstacles.add(c)
            return "added"
        return None

    def add_obstacle(self, c: Cell) -> bool:
        if c not in self.obstacles and self.grid.drivable(c) and self.robot_at(c) is None:
            self.obstacles.add(c)
            return True
        return False

    def set_broken(self, rid: str, broken: bool) -> None:
        r = self.robots[rid]
        r.broken = broken
        r.errors = [{"errorType": "driveFault", "errorLevel": "FATAL",
                     "errorDescription": "Drive motor fault"}] if broken else []
        if not broken and r.battery <= 0:
            r.battery = 30.0

    def set_offline(self, rid: str, offline: bool) -> None:
        r = self.robots[rid]
        r.offline = offline
        if not offline:
            r.publish_connection("ONLINE", self.tick)
            r.publish_state(self.tick)

    def set_battery(self, rid: str, level: float) -> None:
        self.robots[rid].battery = level

    def edit_cell(self, c: Cell, kind: str) -> str | None:
        """Permanent map edit. Returns the new grid character, or None if not allowed."""
        g = self.grid
        if not (0 < c[0] < g.w - 1 and 0 < c[1] < g.h - 1) or self.robot_at(c):
            return None
        cur = g.at(c)
        if kind == "aisle" and g.is_shelf(c):
            g.set(c, ".")
            return "."
        if kind == "shelf" and cur == ".":
            near = [g.at(n) for n in g.neighbours(c) if g.is_shelf(n)]
            if near:
                ch = near[0]
            else:
                used = set(g.shelf_names())
                ch = next((l for l in "ABCDEFGHIJKLMNOPQRSTUVWXYZ" if l not in used), "Z")
            self.obstacles.discard(c)
            g.set(c, ch)
            return ch
        return None

    # ------------------------------------------------------------ viewer
    def snapshot(self) -> dict:
        return {"tick": self.tick,
                "robots": [r.view() for r in self.robots.values()],
                "obstacles": [list(c) for c in sorted(self.obstacles)]}
