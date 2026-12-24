"""Static navigation on FleetMind's master map: distances and shortest paths.

A forklift drives one square per tick, straight ahead only. To change direction it stops and
turns on the spot, one tick per quarter turn. `dist` counts squares; `ticks` counts squares
and turns, which is what a trip really takes."""
from __future__ import annotations

from collections import deque

from ..layout import GridMap

Cell = tuple[int, int]
HEADINGS: tuple[Cell, ...] = ((1, 0), (0, 1), (-1, 0), (0, -1))


def quarter_turns(h: Cell, d: Cell) -> int:
    """How many quarter turns it takes to face d when facing h."""
    return 0 if h == d else 2 if (h[0] + d[0], h[1] + d[1]) == (0, 0) else 1


def with_turns(path: list[Cell], heading: Cell | None) -> list[Cell]:
    """Add the ticks spent turning on the spot to a square-by-square path."""
    out, h = [path[0]], heading
    for a, b in zip(path, path[1:]):
        if a != b:
            d = (b[0] - a[0], b[1] - a[1])
            out += [a] * (quarter_turns(h, d) if h else 0)
            h = d
        out.append(b)
    return out


def heading_after(path: list[Cell], heading: Cell | None) -> Cell | None:
    """Which way a forklift faces after driving a path."""
    for a, b in zip(reversed(path[:-1]), reversed(path[1:])):
        if a != b:
            return (b[0] - a[0], b[1] - a[1])
    return heading


class Nav:
    def __init__(self, grid: GridMap, blocked: set[Cell]):
        from ..physics import for_layout
        self.grid = grid
        self.phys = for_layout(grid.layout)
        self.blocked = blocked  # obstacles FleetMind knows about (shared set, mutated by the fleet)
        self.standing: frozenset[Cell] = frozenset()   # squares held by broken or silent forklifts
        self._cache: dict[Cell, dict[Cell, int]] = {}
        self._turn_cache: dict[Cell, dict[tuple[Cell, Cell], int]] = {}

    def diameter(self) -> int:
        """Longest shortest path across the site, in squares (double-sweep BFS)."""
        if getattr(self, "_diameter", None) is not None:
            return self._diameter
        cells = [(x, y) for y in range(self.grid.h) for x in range(self.grid.w) if self.passable((x, y))]
        if not cells:
            return 0
        far = max(self.dist_map(cells[0]).items(), key=lambda kv: kv[1])[0]
        self._diameter = max(self.dist_map(far).values())
        return self._diameter

    def invalidate(self) -> None:
        self._diameter = None
        self._cache.clear()
        self._turn_cache.clear()

    def passable(self, c: Cell) -> bool:
        return self.grid.drivable(c) and c not in self.blocked and c not in self.standing

    def neighbours(self, c: Cell):
        for n in self.grid.neighbours(c):
            if self.passable(n):
                yield n

    def dist_map(self, src: Cell) -> dict[Cell, int]:
        """Distances from src to every reachable cell (src itself may be a blocked cell)."""
        m = self._cache.get(src)
        if m is None:
            m = {src: 0}
            q = deque([src])
            while q:
                c = q.popleft()
                for n in self.neighbours(c):
                    if n not in m:
                        m[n] = m[c] + 1
                        q.append(n)
            self._cache[src] = m
        return m

    def dist(self, a: Cell, b: Cell) -> int | None:
        return self.dist_map(b).get(a) if self.passable(b) else None

    def turn_map(self, goal: Cell) -> dict[tuple[Cell, Cell], int]:
        """Ticks to reach goal from every (square, heading), counting squares and quarter turns."""
        m = self._turn_cache.get(goal)
        if m is None:
            m = {(goal, h): 0 for h in HEADINGS}
            q = deque(m)
            while q:
                c, h = q.popleft()
                d = m[(c, h)] + 1
                back = (c[0] - h[0], c[1] - h[1])          # the square it drove in from
                before = [(c, (h[1], h[0])), (c, (-h[1], -h[0]))]   # or it turned here
                if self.passable(back):
                    before.append((back, h))
                for k in before:
                    if k not in m:
                        m[k] = d
                        q.append(k)
            self._turn_cache[goal] = m
        return m

    def ticks(self, a: Cell, b: Cell, heading: Cell | None = None) -> int | None:
        """Driving time a -> b including turns; with no heading given, the best case."""
        if not self.passable(b):
            return None
        m = self.turn_map(b)
        best = [m[(a, h)] for h in ((heading,) if heading else HEADINGS) if (a, h) in m]
        return min(best) if best else None

    def path(self, a: Cell, b: Cell, avoid: set[Cell] | frozenset = frozenset()) -> list[Cell] | None:
        """Shortest path a -> b avoiding extra cells (e.g. parked robots)."""
        if not self.passable(b) or b in avoid:
            return None
        prev: dict[Cell, Cell | None] = {a: None}
        q = deque([a])
        while q:
            c = q.popleft()
            if c == b:
                out = []
                while c is not None:
                    out.append(c)
                    c = prev[c]
                return out[::-1]
            for n in self.neighbours(c):
                if n not in prev and n not in avoid:
                    prev[n] = c
                    q.append(n)
        return None
