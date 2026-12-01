"""Planner Agent: turns tasks + map + fleet status into routes for every forklift.

Two steps, both delegated to established algorithms:
  assign()   - which forklift does which pallet, in which order  (OR-Tools and FleetMind's own solver)
  dispatch() - the exact collision-free path for each forklift    (space-time A*)
Routes leave FleetMind as VDA 5050-style order messages on the bus.
"""
from __future__ import annotations

import math
import time

from .. import physics
from ..bus.base import MessageBus
from ..bus.topics import Topics, make_order
from ..planning import assignment
from ..planning.nav import heading_after
from ..planning.spacetime import Reservations, route
from .state import FleetState, RobotView, Task

Cell = tuple[int, int]


class PlannerAgent:
    def __init__(self, state: FleetState, bus: MessageBus, topics: Topics, time_limit_ms: int | None = None):
        self.s, self.bus, self.topics = state, bus, topics
        self.time_limit_ms = time_limit_ms or assignment.TUNING["time_limit_ms"]

    # ================================================================ assignment
    def assign(self, commit: bool = True) -> dict:
        """Decide who does what. commit=True keeps forklifts already heading to a pick."""
        s = self.s
        t_start = time.perf_counter()
        nav = s.nav

        def d(a, b):
            return nav.ticks(a, b)

        vehicles: list[assignment.Vehicle] = []
        committed: dict[str, tuple[str, int]] = {}  # task -> (robot, finish offset)
        for r in s.robots.values():
            if not r.usable or s.frozen:
                continue
            cur = s.tasks.get(r.queue[0]) if r.queue else None
            if r.load and r.load.get("taskId") in s.tasks:
                cur = s.tasks[r.load["taskId"]]
                drop = self._nearest_drop(r.pos, cur.truck)
                off = (d(r.pos, drop) or 0) + s.phys.handle_ticks
                committed[cur.id] = (r.id, off)
                if not r.wants_charge:
                    vehicles.append(assignment.Vehicle(r.id, drop, off))
                continue
            if r.wants_charge:
                continue
            truck = s.trucks.get(cur.truck) if cur else None
            en_route = (cur is not None and cur.status == "assigned" and r.order_key == f"task:{cur.id}"
                        and truck is not None and not truck.hold)
            if en_route and (commit or r.status == "loading"):
                drop = self._nearest_drop(cur.pick, cur.truck)
                off = (d(r.pos, cur.pick) or 0) + (d(cur.pick, drop) or 0) + 2 * s.phys.handle_ticks
                committed[cur.id] = (r.id, off)
                vehicles.append(assignment.Vehicle(r.id, drop, off))
            else:
                vehicles.append(assignment.Vehicle(r.id, r.pos, 0))

        ids = {v.id for v in vehicles}
        allowed_by_job = self._job_teams(ids)
        work: list[assignment.Work] = []
        candidates = [t for t in s.tasks.values()
                      if t.status in ("pending", "assigned") and t.id not in committed
                      and not s.trucks[t.truck].hold]
        candidates.sort(key=lambda t: (-s.weight_of(t.truck), t.created, t.id))
        for t in candidates[:assignment.TUNING["max_pallets_per_plan"]]:
            self._ensure_pick(t)
            work.append(assignment.Work(t.id, t.pick, self._nearest_drop(t.pick, t.truck),
                                        s.weight_of(t.truck), allowed_by_job.get(t.job)))
        limit = self.time_limit_ms
        result = assignment.solve(vehicles, work, d, s.phys.handle_ticks, limit)
        self._keep_current_targets(result)

        # write the plan back into the fleet picture
        for t in s.tasks.values():
            if t.status == "assigned" and t.id not in committed:
                t.status, t.robot, t.finish = "pending", None, None
        for r in s.robots.values():
            head = [tid for tid, (rid, _) in committed.items() if rid == r.id]
            r.queue = head + result.routes.get(r.id, [])
            for tid in result.routes.get(r.id, []):
                t = s.tasks[tid]
                t.status, t.robot = "assigned", r.id
                t.finish = s.tick + result.finish.get(tid, 0)
        for tid, (rid, off) in committed.items():
            s.tasks[tid].finish = s.tick + off
        for truck in s.trucks.values():
            open_ = s.open_tasks(truck.id)
            fin = [t.finish for t in open_ if t.finish is not None and (t.status != "pending")]
            truck.eta = max(fin) if open_ and len(fin) == len(open_) else None

        ms = (time.perf_counter() - t_start) * 1000
        s.kpi["plan_ms"].append(ms)
        return {"solver": result.solver, "tried": result.tried, "tasks": len(work), "vehicles": len(vehicles),
                "ms": round(ms, 1),
                "options": _plan_count(len(work), len(vehicles)),
                "unassigned": result.unassigned, "note": result.note,
                "routes": {rid: list(r.queue) for rid, r in s.robots.items() if r.queue}}

    def warm_up(self) -> None:
        """Load the solver and fill the distance cache once at start-up, so the first real plan is not slower."""
        s = self.s
        try:
            trucks = list(s.trucks)
            work = []
            for i, shelf in enumerate(s.grid.shelf_names()):
                slots = s.grid.shelf_slots(shelf)
                if slots and trucks:
                    pick = slots[0][1]
                    work.append(assignment.Work(f"warm{i}", pick, self._nearest_drop(pick, trucks[i % len(trucks)]), 1, None))
            vehicles = [assignment.Vehicle(r.id, r.pos, 0) for r in s.robots.values()]
            assignment.solve(vehicles, work, lambda a, b: s.nav.ticks(a, b), s.phys.handle_ticks, self.time_limit_ms)
        except Exception:
            pass                                    # warm-up is only a speed-up

    def _job_teams(self, available: set[str]) -> dict[str, set[str]]:
        """Honour 'with N forklifts': pick a team per job, keeping earlier members when possible."""
        s = self.s
        out: dict[str, set[str]] = {}
        for job in s.jobs.values():
            if not job.forklifts:
                continue
            tasks = [t for t in s.tasks.values() if t.job == job.id and t.status in ("pending", "assigned")]
            if not tasks:
                continue
            team = [rid for rid in job.robots if rid in available][: job.forklifts]
            if len(team) < job.forklifts:
                pick = tasks[0].pick
                rest = sorted((rid for rid in available if rid not in team),
                              key=lambda rid: (s.nav.dist(s.robots[rid].pos, pick) or 9999, rid))
                team += rest[: job.forklifts - len(team)]
            job.robots = team
            out[job.id] = set(team)
        return out

    def _keep_current_targets(self, result: assignment.Assignment) -> None:
        """Pallets of one job are interchangeable: keep a forklift on the one it is already heading for."""
        s = self.s
        for rid, seq in result.routes.items():
            r = s.robots[rid]
            cur = s.tasks.get(r.queue[0]) if r.queue else None
            if not seq or cur is None or r.order_key != f"task:{cur.id}" or seq[0] == cur.id:
                continue
            if s.tasks[seq[0]].job != cur.job:
                continue
            for other in result.routes.values():
                if cur.id in other:
                    i = other.index(cur.id)
                    other[i], seq[0] = seq[0], cur.id
                    a, b = result.finish.get(other[i]), result.finish.get(cur.id)
                    result.finish[other[i]], result.finish[cur.id] = b or 0, a or 0
                    break

    def _nearest_drop(self, frm: Cell, truck: str) -> Cell:
        s = self.s
        cells = [c for c in s.grid.drop_cells(s.trucks[truck].dock)]
        ok = [c for c in cells if s.nav.passable(c)] or cells
        return min(ok, key=lambda c: (s.nav.dist(frm, c) if s.nav.dist(frm, c) is not None else 9999, c))

    def _ensure_pick(self, task: Task, frm: Cell | None = None) -> bool:
        """If the access square of a pallet is blocked, pick another pallet slot on the same shelf."""
        s = self.s
        ref = frm or self._nearest_drop(task.pick, task.truck)
        if s.grid.is_shelf(task.slot) and s.nav.passable(task.pick) and s.nav.dist(ref, task.pick) is not None:
            task.unreachable = False
            return True
        options = [(s.nav.dist(ref, a), slot, a) for slot, a in s.grid.shelf_slots(task.shelf)
                   if s.nav.passable(a) and s.nav.dist(ref, a) is not None]
        if not options:
            task.unreachable = True
            return False
        _, task.slot, task.pick = min(options)
        task.unreachable = False
        return True

    # ================================================================ routing
    def timeline_of(self, q: RobotView) -> tuple[list[Cell], bool]:
        """Where robot q is expected to be on each coming tick, and whether it then stays put."""
        if not q.usable or not q.order_cells:
            return [q.pos], True
        if q.status == "blocked":
            # it is not following its plan right now: count on it standing there for a while, but not
            # for ever, or a crowd at a truck door would leave every route blocked and the fleet stuck
            return [q.pos] * self.s.phys.blocked_hold_ticks, False
        cells = q.order_cells
        i0 = q.last_idx
        for i in range(q.last_idx, len(cells)):
            if cells[i] == q.pos:
                i0 = i
                break
        out: list[Cell] = [q.pos]
        park = q.order_key in ("home", "charge") or (q.order_key or "").startswith("yield:")
        if q.status in ("loading", "unloading"):
            out += [q.pos] * self.s.phys.handle_ticks    # how far along the handling is, is not reported
        for i in range(i0, len(cells)):
            if i > i0:
                out.append(cells[i])
            for a in q.order_actions.get(i, []):
                if a["type"] == "charge":
                    park = True
                elif i > i0 or q.status not in ("loading", "unloading"):
                    done_pick = a["type"] == "pick" and q.load is not None
                    if not done_pick:
                        out += [cells[i]] * a.get("duration", self.s.phys.handle_ticks)
        return out, park

    def reservations(self, exclude: str) -> Reservations:
        res = Reservations(self.s.phys.handle_ticks)
        for q in self.s.robots.values():
            if q.id == exclude:
                continue
            tl, park = self.timeline_of(q)
            res.add_timeline(q.id, tl, self.s.tick, park=park)
        return res

    def dispatch(self) -> list[dict]:
        """Send or refresh orders so every usable forklift is doing the right thing."""
        s = self.s
        sent = []
        if s.frozen:
            return sent
        for r in s.robots.values():
            r.queue = [t for t in r.queue if t in s.tasks and s.tasks[t].status in ("assigned", "picked")]
        robots = sorted(s.robots.values(), key=lambda r: (0 if r.load else 1 if r.queue else 2, r.id))
        for r in robots:
            if not r.usable or r.status in ("loading", "unloading"):
                continue
            key = self._desired(r)
            if key is None:
                continue
            if r.order_key == key and not r.reroute and self._order_valid(r):
                continue
            built = self._build(r, key)
            if built is None:
                continue
            cells, actions, how = built[:3]
            if len(built) > 3:                       # stepping aside instead of the task it wants
                key = built[3]
                if r.order_key == key and not r.reroute and self._order_valid(r):
                    continue
            old_len = len(r.remaining_cells()) if r.order_key == key else None
            r.clear_order()
            r.order_id = s.next_id("ord-")
            r.order_key, r.order_cells, r.order_actions = key, cells, actions
            r.order_sent, r.order_how = s.tick, how
            self.bus.publish(self.topics.order(r.id), make_order(r.order_id, r.id, cells, actions, key))
            s.kpi["orders_sent"] += 1
            sent.append({"robot": r.id, "key": key, "steps": len(cells) - 1, "how": how, "was": old_len})
        return sent

    def shelf_capacity(self, shelf: str) -> int | None:
        """How many trucks can pick from this shelf at once: the lanes of the rack corridors its
        pick squares lie in. None when a pick square is on open floor (no limit)."""
        s = self.s
        self._aisle_full((-1, -1), "")                     # makes sure the corridors are found
        seen, total = set(), 0
        for _, access in s.grid.shelf_slots(shelf):
            if not s.nav.passable(access):
                continue
            hit = self._aisles.get(access)
            if hit is None:
                return None
            if hit[1] not in seen:
                seen.add(hit[1]); total += hit[2]
        return total or None

    def _aisle_full(self, pick: Cell, me: str) -> bool:
        """Is the aisle holding this pick position already worked by as many trucks as it has lanes?"""
        s = self.s
        if getattr(self, "_aisles", None) is None or self._aisles_v != s.grid.version:
            # Rack corridors are found on the map: drivable squares with a rack beside them, joined
            # into connected groups. A corridor holds as many trucks as its width has working aisles.
            g, self._aisles, self._aisles_v = s.grid, {}, s.grid.version
            beside = lambda c, dx, dy: g.inside((c[0] + dx, c[1] + dy)) and g.is_shelf((c[0] + dx, c[1] + dy))
            for horizontal, sides in ((False, ((1, 0), (-1, 0))), (True, ((0, 1), (0, -1)))):
                todo = {(x, y) for y in range(g.h) for x in range(g.w)
                        if g.drivable((x, y)) and any(beside((x, y), *d) for d in sides) and (x, y) not in self._aisles}
                while todo:
                    group, stack = set(), [todo.pop()]
                    while stack:
                        c = stack.pop(); group.add(c)
                        for n in g.neighbours(c):
                            if n in todo:
                                todo.discard(n); stack.append(n)
                    across = len({c[1] if horizontal else c[0] for c in group})
                    along = len({c[0] if horizontal else c[1] for c in group})
                    if along < 2:
                        continue                                  # a single square is not a corridor
                    width_m = across * (s.phys.cell_m[1] if horizontal else s.phys.cell_m[0])
                    lanes = max(1, int(width_m // physics.value("forklift", "working_aisle_m")))
                    for c in group:
                        self._aisles[c] = ("", frozenset(group), lanes)
        hit = self._aisles.get(pick)
        if hit is None:
            return False
        _, cells, lanes = hit
        busy = 0
        for q in s.robots.values():
            if q.id == me or not q.usable:
                continue
            key = q.order_key or ""
            t = s.tasks.get(key.split(":", 1)[1]) if key.startswith("task:") else None
            heading_in = t is not None and not (q.load and q.load.get("taskId") == t.id) and t.pick in cells
            if q.pos in cells or heading_in:
                busy += 1
        return busy >= lanes

    def _desired(self, r: RobotView) -> str | None:
        s = self.s
        if r.load and r.load.get("taskId") in s.tasks:
            return f"task:{r.load['taskId']}"
        if r.wants_charge:
            if r.status == "charging":
                return "charge"
            if self._charger_for(r) is not None:
                return "charge"
        if r.queue and not r.wants_charge:
            # if the aisle of the next pallet is full, take the first queued pallet in a free aisle
            if r.order_key != f"task:{r.queue[0]}" and self._aisle_full(s.tasks[r.queue[0]].pick, r.id):
                for k, tid in enumerate(r.queue):
                    if not self._aisle_full(s.tasks[tid].pick, r.id):
                        r.queue.insert(0, r.queue.pop(k))
                        break
            return f"task:{r.queue[0]}"
        if r.pos != r.home and r.status != "charging":
            return "home"
        return None

    def _charger_for(self, r: RobotView) -> Cell | None:
        s = self.s
        if r.charge_cell and s.nav.passable(r.charge_cell):
            return r.charge_cell
        taken = {q.charge_cell for q in s.robots.values() if q.id != r.id and q.charge_cell}
        taken |= {q.pos for q in s.robots.values() if q.id != r.id and q.status == "charging"}
        free = [c for c in s.grid.chargers() if c not in taken and s.nav.dist(r.pos, c) is not None]
        if not free:
            return None
        r.charge_cell = min(free, key=lambda c: (s.nav.dist(r.pos, c), c))
        return r.charge_cell

    def _order_valid(self, r: RobotView) -> bool:
        s = self.s
        if not r.order_cells:
            return False
        if any(not s.nav.passable(c) for c in r.remaining_cells()[1:]):
            return False
        if not r.acked and s.tick - r.order_sent > s.phys.heartbeat_ticks and r.status == "idle":
            return False  # the order never arrived
        return True

    def _build(self, r: RobotView, key: str):
        s = self.s
        nav, t0 = s.nav, s.tick
        res = self.reservations(r.id)
        if key == "home":
            target = r.home
            if s.robot_at(target, exclude=r.id) or not nav.passable(target):
                return None
            p, how = route(nav, r.pos, target, t0, res, heading=r.heading)
            return (p, {}, how) if p and len(p) > 1 else None
        if key == "charge":
            target = self._charger_for(r)
            if target is None:
                return None
            p, how = route(nav, r.pos, target, t0, res, heading=r.heading)
            if not p:
                return None
            return p, {len(p) - 1: [{"type": "charge"}]}, how

        task = s.tasks[key.split(":", 1)[1]]
        if not (r.load and r.load.get("taskId") == task.id) and self._aisle_full(task.pick, r.id):
            # Narrow-aisle rule: the aisle is one lane wide, so a truck that went in now would block
            # the one working there. Wait at the parking place until the aisle is free.
            if r.pos == r.home or s.robot_at(r.home, exclude=r.id) or not nav.passable(r.home):
                return None
            back, how_back = route(nav, r.pos, r.home, t0, res, heading=r.heading)
            if not back or len(back) < 2:
                return None
            return back, {}, how_back, f"yield:{task.id}"
        cells: list[Cell] = [r.pos]
        actions: dict[int, list[dict]] = {}
        how = "coordinated"
        start, t, facing = r.pos, t0, r.heading
        carrying = bool(r.load and r.load.get("taskId") == task.id)
        if not carrying:
            if not self._ensure_pick(task, r.pos):
                return None
            p1, how = route(nav, r.pos, task.pick, t0, res, dwell=s.phys.handle_ticks, heading=r.heading)
            if not p1:
                return None
            if how == "direct":
                # The only way to the pallet runs through forklifts that are standing still, typically
                # a queue in a dead-end aisle. Driving on would lock them in, so an empty forklift
                # goes back to its parking place and tries again once the way is clear.
                if r.pos == r.home or s.robot_at(r.home, exclude=r.id) or not nav.passable(r.home):
                    return None
                back, how_back = route(nav, r.pos, r.home, t0, res, heading=r.heading)
                if not back or len(back) < 2 or how_back == "direct":
                    return None
                return back, {}, how_back, f"yield:{task.id}"
            cells = p1
            actions[len(cells) - 1] = [{"type": "pick", "taskId": task.id, "truck": task.truck,
                                        "shelf": task.shelf, "slot": list(task.slot),
                                        "duration": s.phys.handle_ticks}]
            start, t, facing = task.pick, t0 + len(p1) - 1 + s.phys.handle_ticks, heading_after(p1, r.heading)
        best = None
        for dc in s.grid.drop_cells(s.trucks[task.truck].dock):
            if not nav.passable(dc):
                continue
            p2, how2 = route(nav, start, dc, t, res, dwell=s.phys.handle_ticks, heading=facing)
            if p2 and (best is None or len(p2) < len(best[0])):
                best = (p2, how2)
        if best is None:
            return None
        p2, how2 = best
        cells = cells + p2[1:]
        if how2 != "coordinated":
            how = how2
        actions.setdefault(len(cells) - 1, []).append(
            {"type": "drop", "taskId": task.id, "truck": task.truck, "duration": s.phys.handle_ticks})
        return cells, actions, how


def _plan_count(tasks: int, vehicles: int) -> str:
    """How many ways the pallets can be split over the forklifts and ordered (why nobody tries them all)."""
    if tasks < 1 or vehicles < 1:
        return "0"
    n = math.factorial(tasks) * math.comb(tasks + vehicles - 1, vehicles - 1)
    if n < 1_000_000:
        return f"{n:,}"
    exp = len(str(n)) - 1
    return f"{n / 10 ** exp:.1f} x 10^{exp}"
