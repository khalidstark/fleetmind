"""Space-time A*: routes that avoid other robots' planned positions, not just walls.

Every robot's remaining route is entered in a reservation table (cell, tick). A new route is
searched in (cell, tick) space, so two forklifts never plan to be in the same square, to swap
squares head-on in a narrow aisle, or to drive into a square another forklift has not left yet
(the follower rule from Nagai and Okumura, "From Gridworlds to Warehouses", IJCAI 2026).
Waiting in place is a legal move.
"""
from __future__ import annotations

import heapq

from .nav import HEADINGS, Nav, with_turns

Cell = tuple[int, int]


class Reservations:
    def __init__(self, tail: int):
        """tail: steps a robot is assumed to stay where its timeline ends (a pallet being handled)."""
        self.tail = tail
        self.cells: dict[tuple[Cell, int], str] = {}
        self.parked: dict[Cell, tuple[str, int]] = {}  # cell -> (robot, from tick onwards)

    def add_timeline(self, rid: str, timeline: list[Cell], t0: int, park: bool = False) -> None:
        """timeline[k] is where the robot is expected to be at tick t0 + k."""
        for k, c in enumerate(timeline):
            self.cells[(c, t0 + k)] = rid
        end_t = t0 + len(timeline) - 1
        last = timeline[-1]
        if park:
            self.parked[last] = (rid, end_t)
        else:
            for k in range(1, self.tail + 1):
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

    def too_close(self, a: Cell, b: Cell, t: int, since: int | None = None) -> bool:
        """Would moving a -> b during (t, t+1) follow another robot too closely?

        The follower rule of Nagai and Okumura (IJCAI 2026): a square another robot stood on at
        the start of the step may not be entered during that step, in case that robot breaks down
        and never leaves. So forklifts in a line keep one empty square between them, and nobody
        passes through a corner another truck is still turning out of. The same holds for a robot
        planning to enter the square we are leaving.

        `since` is given when we have stood on `a` from that tick on. Another robot's plan to
        enter `a` is then out of date: in reality it is held up one square short, on the way it
        came. So we may drive off, but not into the squares that robot came through.
        """
        if (b, t) in self.cells:
            return True
        if since is None:
            return (a, t + 1) in self.cells
        q = self.cells.get((a, t))
        return q is not None and any(self.cells.get((b, u)) == q for u in range(since, t))

    def parked_cells(self) -> set[Cell]:
        return set(self.parked)


def plan_path(nav: Nav, start: Cell, goal: Cell, t0: int, res: Reservations, dwell: int = 0,
              horizon: int | None = None, max_expand: int | None = None, heading: Cell | None = None) -> list[Cell] | None:
    """Return the cell for every tick from t0 until arrival at goal.

    A repeated cell is a tick spent standing still: waiting for traffic, or turning on the spot
    (one tick per quarter turn). With no heading given, the forklift may start facing any way.
    """
    if not nav.passable(goal):
        return None
    hold = nav.phys.blocked_hold_ticks
    if horizon is None:      # long enough to cross the site twice and handle a pallet at each end
        horizon = 2 * (nav.diameter() + nav.phys.handle_ticks)
    h = nav.turn_map(goal)
    if max_expand is None:   # each (square, heading) state may be revisited once per step of the longest hold
        max_expand = len(h) * hold
    starts = [hd for hd in ((heading,) if heading else HEADINGS) if (start, hd) in h]
    if not starts:
        return None
    # Earliest time the goal is free for the whole stay there. No route can arrive earlier, so
    # max(distance, ready - t) is still an admissible A* bound, and it stops the search from
    # exploring every way of waiting when the goal is booked (a queue at a truck door).
    ready = t0 + min(h[(start, hd)] for hd in starts)
    while ready - t0 <= horizon and any(res.occupied(goal, ready + k) for k in range(dwell + 1)):
        ready += 1
    if ready - t0 > horizon:
        return None
    # Wait at the origin: when the goal is booked for a while, the cheapest plan usually stands
    # still where the forklift is and sets off just in time. Try that first with a small budget
    # (one visit per state); only if traffic on the way spoils it, search over every way to wait.
    slack = ready - t0 - min(h[(start, hd)] for hd in starts)
    if slack > 0 and not any(res.occupied(start, t0 + k) for k in range(1, slack + 1)):
        late = plan_path(nav, start, goal, t0 + slack, res, dwell, horizon, len(h), heading)
        if late:
            return [start] * slack + late
    bound = lambda key, t: max(h[key], ready - t)
    open_: list[tuple[int, int, Cell, Cell, int]] = [(bound((start, hd), t0), 0, start, hd, t0) for hd in starts]
    came: dict[tuple[Cell, Cell, int], tuple[Cell, Cell, int] | None] = {(start, hd, t0): None for hd in starts}
    heapq.heapify(open_)
    # A forklift that has not moved yet may always stay where it is (to turn, or to let others
    # pass): it is physically there, whatever another forklift's older plan says about that square.
    grounded = set(came)
    n = 0
    while open_ and n < max_expand:
        _, _, c, hd, t = heapq.heappop(open_)
        n += 1
        if c == goal and all(not res.occupied(goal, t + k) for k in range(1, dwell + 1)):
            out, key = [], (c, hd, t)
            while key is not None:
                out.append(key[0])
                key = came[key]
            return out[::-1]
        if t - t0 >= horizon:
            continue
        ahead = (c[0] + hd[0], c[1] + hd[1])
        for nxt, nh in ((c, hd), (c, (hd[1], hd[0])), (c, (-hd[1], -hd[0])), (ahead, hd)):
            if (nxt, nh) not in h or (nxt, nh, t + 1) in came or (nxt != c and not nav.passable(nxt)):
                continue
            stays = nxt == c and (c, hd, t) in grounded and t - t0 < hold
            if not stays and (res.occupied(nxt, t + 1) or
                              (nxt != c and res.too_close(c, nxt, t, t0 if (c, hd, t) in grounded else None))):
                continue
            came[(nxt, nh, t + 1)] = (c, hd, t)
            if stays:
                grounded.add((nxt, nh, t + 1))
            g = t + 1 - t0
            heapq.heappush(open_, (g + bound((nxt, nh), t + 1), -g, nxt, nh, t + 1))
    return None


def route(nav: Nav, start: Cell, goal: Cell, t0: int, res: Reservations, dwell: int = 0,
          heading: Cell | None = None) -> tuple[list[Cell] | None, str]:
    """Best available route and how it was found: 'coordinated', 'detour' or 'direct'."""
    p = plan_path(nav, start, goal, t0, res, dwell, heading=heading)
    if p:
        return p, "coordinated"
    p = nav.path(start, goal, avoid=res.parked_cells() - {start})
    if p:
        return with_turns(p, heading), "detour"
    p = nav.path(start, goal)
    return (with_turns(p, heading) if p else None), "direct"
