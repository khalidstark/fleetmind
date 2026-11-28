"""Warehouse layout: the map as data.

A layout file is JSON with an ASCII grid. Both the simulated World (ground truth)
and FleetMind (master map) load the same file, the same way a real site shares one
surveyed floor plan between the building and the fleet manager.
"""
from __future__ import annotations

import copy
import json
import re
from pathlib import Path

LAYOUT_DIR = Path(__file__).resolve().parent.parent / "layouts"

Cell = tuple[int, int]
NEIGHBOURS = ((1, 0), (-1, 0), (0, 1), (0, -1))


def list_layouts() -> list[dict]:
    out = []
    for p in sorted(LAYOUT_DIR.glob("*.json")):
        d = json.loads(p.read_text())
        out.append({"id": d["id"], "name": d["name"], "description": d.get("description", "")})
    order = {"crossdock": 0, "compact": 1, "megahub": 2, "footwear": 3}
    return sorted(out, key=lambda d: order.get(d["id"], 9))


def load_layout(layout_id: str) -> dict:
    if not re.fullmatch(r"[a-z0-9_-]+", str(layout_id)):     # ids come from the browser: never a path
        raise ValueError("unknown warehouse")
    return json.loads((LAYOUT_DIR / f"{layout_id}.json").read_text())


class GridMap:
    """A mutable copy of the grid plus helpers. Used by World and by FleetMind separately."""

    def __init__(self, layout: dict):
        self.layout = copy.deepcopy(layout)
        self.rows: list[list[str]] = [list(r) for r in layout["grid"]]
        self.h = len(self.rows)
        self.w = len(self.rows[0])
        self.version = 0

    # --- cell queries -------------------------------------------------
    def inside(self, c: Cell) -> bool:
        return 0 <= c[0] < self.w and 0 <= c[1] < self.h

    def at(self, c: Cell) -> str:
        return self.rows[c[1]][c[0]]

    def drivable(self, c: Cell) -> bool:
        return self.inside(c) and self.at(c) in ".c"

    def is_shelf(self, c: Cell) -> bool:
        return self.inside(c) and self.at(c).isalpha() and self.at(c).isupper()

    def set(self, c: Cell, ch: str) -> None:
        self.rows[c[1]][c[0]] = ch
        self.version += 1

    def neighbours(self, c: Cell):
        for dx, dy in NEIGHBOURS:
            n = (c[0] + dx, c[1] + dy)
            if self.inside(n):
                yield n

    def grid_strings(self) -> list[str]:
        return ["".join(r) for r in self.rows]

    # --- features -----------------------------------------------------
    def cells_of(self, ch: str) -> list[Cell]:
        return [(x, y) for y in range(self.h) for x in range(self.w) if self.rows[y][x] == ch]

    def shelf_names(self) -> list[str]:
        return sorted({ch for r in self.rows for ch in r if ch.isalpha() and ch.isupper()})

    def shelf_slots(self, shelf: str) -> list[tuple[Cell, Cell]]:
        """(slot cell, access cell) pairs: every drivable cell next to a shelf cell."""
        out = []
        for s in self.cells_of(shelf):
            for n in self.neighbours(s):
                if self.drivable(n):
                    out.append((s, n))
        return out

    def dock_cells(self, dock: str) -> list[Cell]:
        return self.cells_of(dock)

    def drop_cells(self, dock: str) -> list[Cell]:
        out = []
        for d in self.dock_cells(dock):
            for n in self.neighbours(d):
                if self.drivable(n) and n not in out:
                    out.append(n)
        return out

    def chargers(self) -> list[Cell]:
        return self.cells_of("c")

    def aisle(self, name: str) -> list[Cell] | None:
        for a in self.layout.get("aisles", []):
            if a["name"].lower() == name.lower():
                return [tuple(c) for c in a["cells"]]
        return None


def clock_to_minutes(s: str) -> int:
    h, m = s.split(":")
    return int(h) * 60 + int(m)


SECONDS_PER_TICK = 10


class SimClock:
    """Maps simulation ticks to warehouse wall-clock time.

    One tick is one grid square of travel. It is 10 s unless the layout says otherwise: a site
    drawn to scale sets "seconds_per_tick" so that a square per tick is a real forklift speed.
    """

    def __init__(self, start: str = "13:30", seconds_per_tick: float = SECONDS_PER_TICK):
        self.start_s = clock_to_minutes(start) * 60
        self.seconds = seconds_per_tick

    def at(self, tick: float) -> str:
        s = int(self.start_s + tick * self.seconds)
        return f"{(s // 3600) % 24:02d}:{(s % 3600) // 60:02d}"

    def tick_of(self, hhmm: str) -> int:
        return int((clock_to_minutes(hhmm) * 60 - self.start_s) / self.seconds)

    def minutes(self, ticks: float) -> int:
        return round(ticks * self.seconds / 60)
