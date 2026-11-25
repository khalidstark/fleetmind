"""Static navigation on FleetMind's master map: distances and shortest paths."""
from __future__ import annotations

from collections import deque

from ..layout import GridMap

Cell = tuple[int, int]


class Nav:
    def __init__(self, grid: GridMap, blocked: set[Cell]):
        self.grid = grid
        self.blocked = blocked  # obstacles FleetMind knows about (shared set, mutated by the fleet)
        self._cache: dict[Cell, dict[Cell, int]] = {}

    def invalidate(self) -> None:
        self._cache.clear()

    def passable(self, c: Cell) -> bool:
        return self.grid.drivable(c) and c not in self.blocked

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
