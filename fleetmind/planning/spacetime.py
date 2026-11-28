"""Space-time A*: routes that avoid other robots' planned positions, not just walls.

Every robot's remaining route is entered in a reservation table (cell, tick). A new route is
searched in (cell, tick) space, so two forklifts never plan to be in the same square, to swap
squares head-on in a narrow aisle, or to cut through the same corner. Waiting in place is a
legal move.
"""
from __future__ import annotations

import heapq

from .nav import Nav

Cell = tuple[int, int]


class Reservations:
    def __init__(self):
        self.cells: dict[tuple[Cell, int], str] = {}
        self.parked: dict[Cell, tuple[str, int]] = {}  # cell -> (robot, from tick onwards)

    def add_timeline(self, rid: str, timeline: list[Cell], t0: int, tail: int = 6, park: bool = False) -> None:
        """timeline[k] is where the robot is expected to be at tick t0 + k."""
        for k, c in enumerate(timeline):
            self.cells[(c, t0 + k)] = rid
        end_t = t0 + len(timeline) - 1
        last = timeline[-1]
        if park:
            self.parked[last] = (rid, end_t)
        else:
            for k in range(1, tail + 1):
                self.cells.setdefault((last, end_t + k), rid)

    def occupied(self, c: Cell, t: int) -> bool:
        if (c, t) in self.cells:
            return True
        p = self.parked.get(c)
        return p is not None and t >= p[1]

    def swap(self, a: Cell, b: Cell, t: int) -> bool:
        """Would moving a -> b during (t, t+1) pass through a robot moving b -> a?"""
        q = self.cells.get((b, t))
        return q is not None and self.cells.get((a, t + 1)) == q

    def cuts_corner(self, a: Cell, b: Cell, t: int) -> bool:
        """Would moving a -> b during (t, t+1) come within a truck length of another robot?

        Entering a square as its occupant leaves is only safe nose-to-tail, both driving the same
        way. If the occupant leaves sideways, the two trucks pass diagonally through the same
        corner. The same holds for whoever enters the square we are leaving.
        """
        d = (b[0] - a[0], b[1] - a[1])
        q = self.cells.get((b, t))
        if q is not None and self.cells.get(((b[0] + d[0], b[1] + d[1]), t + 1)) != q:
            return True
        q = self.cells.get((a, t + 1))
        return q is not None and self.cells.get(((a[0] - d[0], a[1] - d[1]), t)) != q

    def parked_cells(self) -> set[Cell]:
        return set(self.parked)


def plan_path(nav: Nav, start: Cell, goal: Cell, t0: int, res: Reservations,
              dwell: int = 0, horizon: int = 140, max_expand: int = 40000) -> list[Cell] | None:
    """Return the cell for every tick from t0 until arrival at goal (waits appear as repeats)."""
    if not nav.passable(goal):
        return None
    h = nav.dist_map(goal)
    if start not in h:
        return None
    open_: list[tuple[int, int, Cell, int]] = [(h[start], 0, start, t0)]
    came: dict[tuple[Cell, int], tuple[Cell, int] | None] = {(start, t0): None}
    n = 0
    while open_ and n < max_expand:
        _, _, c, t = heapq.heappop(open_)
        n += 1
        if c == goal and all(not res.occupied(goal, t + k) for k in range(1, dwell + 1)):
            out, key = [], (c, t)
            while key is not None:
                out.append(key[0])
                key = came[key]
            return out[::-1]
        if t - t0 >= horizon:
            continue
        for nxt in [c, *nav.neighbours(c)]:
            if nxt not in h or (nxt, t + 1) in came:
                continue
            if res.occupied(nxt, t + 1) or (nxt != c and (res.swap(c, nxt, t) or res.cuts_corner(c, nxt, t))):
                continue
            came[(nxt, t + 1)] = (c, t)
            g = t + 1 - t0
            heapq.heappush(open_, (g + h[nxt], -g, nxt, t + 1))
    return None


def route(nav: Nav, start: Cell, goal: Cell, t0: int, res: Reservations, dwell: int = 0) -> tuple[list[Cell] | None, str]:
    """Best available route and how it was found: 'coordinated', 'detour' or 'direct'."""
    p = plan_path(nav, start, goal, t0, res, dwell)
    if p:
        return p, "coordinated"
    p = nav.path(start, goal, avoid=res.parked_cells() - {start})
    if p:
        return p, "detour"
    return nav.path(start, goal), "direct"
