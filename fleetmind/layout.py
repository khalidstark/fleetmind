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
    layout = json.loads((LAYOUT_DIR / f"{layout_id}.json").read_text())
    if layout.get("forklifts") == "auto":
        equip(layout)
    return layout


def equip(layout: dict) -> None:
    """Give a site its fleet by rule instead of by hand: as many forklifts as the industry rule
    gives for its floor area, and as many chargers as the battery energy balance needs
    (fleetmind/physics.py). Chargers go on the staging area's wall farthest from the truck doors;
    forklifts park nearest the chargers, one square apart so each can drive out, and start the
    shift fully charged."""
    from . import physics
    p = physics.for_layout(layout)
    grid = [list(r) for r in layout["grid"]]
    h, w = len(grid), len(grid[0])
    x0, y0, x1, y1 = layout.get("staging") or (1, 1, w - 2, h - 2)
    zone = [(x, y) for y in range(y0, y1 + 1) for x in range(x0, x1 + 1) if grid[y][x] in ".c"]
    for x, y in zone:
        grid[y][x] = "."                                        # chargers are placed by rule below
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2

    def near(c, chars):
        return any(0 <= c[1] + dy < h and 0 <= c[0] + dx < w and grid[c[1] + dy][c[0] + dx] in chars
                   for dx, dy in NEIGHBOURS)

    doors = [(x, y) for y in range(h) for x in range(w) if grid[y][x] in "123456789"]
    to_door = lambda c: min((abs(c[0] - a) + abs(c[1] - b) for a, b in doors), default=0)
    # on the wall farthest from the truck doors, so charging never blocks a loading lane
    walls = sorted((c for c in zone if near(c, "#") and not near(c, "123456789")),
                   key=lambda c: (-to_door(c), abs(c[1] - cy) + abs(c[0] - cx), c))
    chargers = sorted(walls[:p.chargers_needed])
    for x, y in chargers:
        grid[y][x] = "c"
    free = [c for c in zone if grid[c[1]][c[0]] == "." and not near(c, "c#123456789")]
    free.sort(key=lambda c: (min(abs(c[0] - a) + abs(c[1] - b) for a, b in chargers), c))
    parked: list[tuple[int, int]] = []
    for c in free:
        if all(max(abs(c[0] - q[0]), abs(c[1] - q[1])) >= 2 for q in parked):
            parked.append(c)
        if len(parked) == p.fleet_size:
            break
    if len(parked) < p.fleet_size:
        raise ValueError(f"{layout.get('name')}: room to park only {len(parked)} of {p.fleet_size} forklifts")
    letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    layout["grid"] = ["".join(r) for r in grid]
    layout["forklifts"] = [{"id": f"forklift{letters[i]}", "name": f"Forklift {letters[i]}", "pos": list(c),
                            "battery": 100} for i, c in enumerate(parked)]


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
        # a full scan of the grid, asked hundreds of times per plan (every drop square lookup):
        # remembered until the grid changes (set() bumps the version)
        cache = self.__dict__.setdefault("_cells_cache", {})
        hit = cache.get(ch)
        if hit is None or hit[0] != self.version:
            hit = cache[ch] = (self.version, [(x, y) for y in range(self.h) for x in range(self.w)
                                              if self.rows[y][x] == ch])
        return list(hit[1])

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


class SimClock:
    """Maps simulation ticks to warehouse wall-clock time.

    One tick is the time a forklift needs to drive one grid square (fleetmind/physics.py).
    """

    def __init__(self, start: str, seconds_per_tick: float):
        self.start_s = clock_to_minutes(start) * 60
        self.seconds = seconds_per_tick

    def at(self, tick: float) -> str:
        s = int(self.start_s + tick * self.seconds)
        return f"{(s // 3600) % 24:02d}:{(s % 3600) // 60:02d}"

    def after(self, tick: float, minutes: float) -> str:
        """The clock time `minutes` after the given tick, to the nearest minute."""
        m = round((self.start_s + tick * self.seconds) / 60 + minutes)
        return f"{(m // 60) % 24:02d}:{m % 60:02d}"

    def tick_of(self, hhmm: str) -> int:
        return int((clock_to_minutes(hhmm) * 60 - self.start_s) / self.seconds)

    def minutes(self, ticks: float) -> int:
        return round(ticks * self.seconds / 60)
