"""Task assignment and sequencing: which forklift carries which pallet, in which order.

Modelled as a multi-vehicle routing problem: every pallet task is a node whose service time is
the full shelf -> truck trip, and the cost is priority-weighted completion time, so urgent trucks
are finished first while no forklift is left idle.

Three solvers answer the same question and are scored by the same `plan_cost`:
  "ortools"   - Google OR-Tools routing (cheapest insertion, then guided local search)
  "fleetmind" - a large-neighbourhood search written for exactly this cost (see _solve_lns)
  "portfolio" - both, each with part of the time budget; the cheaper plan wins
`tools/bench_solvers.py` compares them, and two exact solvers, on orders from a real warehouse.
"""
from __future__ import annotations

import json
import os
import random
import time
import weakref
from pathlib import Path
from dataclasses import dataclass, field
from typing import Callable

Cell = tuple[int, int]
BIG = 10_000                   # "unreachable" marker for a travel time; a sentinel, not a physical value
TUNING_FILE = Path(__file__).resolve().parents[2] / "data" / "solver_tuning.json"
TUNING = {k: v["value"] for k, v in json.loads(TUNING_FILE.read_text()).items() if not k.startswith("_")}
SOLVERS = ("ortools", "fleetmind", "portfolio", "greedy")
PORTFOLIO_MAX = TUNING["ortools_max_pallets"]   # above this many pallets only FleetMind's solver runs
LABELS = {"ortools": "OR-Tools", "fleetmind": "FleetMind LNS", "greedy": "greedy"}


@dataclass
class Vehicle:
    id: str
    start: Cell
    offset: int = 0  # ticks until this vehicle is free at `start`
    limit: int | None = None   # ticks from now by which its work must end (battery); None = no limit


@dataclass
class Work:
    id: str
    pick: Cell
    drop: Cell
    weight: int = 1
    allowed: set[str] | None = None  # vehicle ids, None = any


@dataclass
class Assignment:
    routes: dict[str, list[str]] = field(default_factory=dict)
    finish: dict[str, int] = field(default_factory=dict)  # task id -> ticks from now
    unassigned: list[str] = field(default_factory=list)
    solver: str = "OR-Tools"
    note: str = ""
    cost: int = 0
    tried: dict[str, int] = field(default_factory=dict)   # solver -> cost of its plan, when more than one ran
    times: dict[str, float] = field(default_factory=dict)  # solver -> measured ms it ran


def default_solver() -> str:
    s = os.environ.get("FLEETMIND_SOLVER", "portfolio").lower()
    return s if s in SOLVERS else "portfolio"


def solve(vehicles: list[Vehicle], work: list[Work], dist: Callable[[Cell, Cell], int | None],
          handle_ticks: int = 4, time_limit_ms: int = 150, solver: str | None = None,
          rec=None) -> Assignment:
    """rec: a record.Recording that writes down what the solvers try, or None for a throwaway solve."""
    out = Assignment(routes={v.id: [] for v in vehicles})
    if not work:
        return out
    if not vehicles:
        out.unassigned = [w.id for w in work]
        return out

    def d(a: Cell, b: Cell) -> int:
        x = dist(a, b)
        return BIG if x is None else x

    service = [d(w.pick, w.drop) + 2 * handle_ticks for w in work]
    ok = [i for i, w in enumerate(work) if service[i] < BIG]
    out.unassigned = [w.id for i, w in enumerate(work) if service[i] >= BIG]
    work = [work[i] for i in ok]
    service = [service[i] for i in ok]
    if not work:
        return out
    solver = solver or default_solver()
    if solver == "portfolio" and len(work) > PORTFOLIO_MAX:
        solver = "fleetmind"        # OR-Tools cannot finish a plan this size inside the limit (see the benchmark)
    first, link = _matrices(vehicles, work, service, d)
    allowed = _allowed(vehicles, work)
    weights = [max(1, w.weight) for w in work]
    limits = [v.limit for v in vehicles]
    _PENALTY.clear()                # its keys are object ids, which a later solve may get again
    if rec is not None:
        from .record import problem
        rec.input = problem(vehicles, work, first, link, weights, allowed, limits,
                            drop_penalty(first, link, weights), handle_ticks, out.unassigned)
    t0 = time.perf_counter()
    if rec is not None:
        rec.t0 = t0
    plans: list[tuple[int, str, list[list[int]]]] = []      # (cost, solver, routes as task indexes)
    if solver in ("fleetmind", "portfolio"):
        share = time_limit_ms * (0.45 if solver == "portfolio" else 1.0)
        routes = _solve_lns(first, link, weights, allowed, share, limits=limits, rec=rec)
        plans.append((plan_cost(first, link, weights, routes)[0], "fleetmind", routes))
        out.times["fleetmind"] = round((time.perf_counter() - t0) * 1000, 1)
        if rec is not None:
            rec.answer("fleetmind", routes, plans[-1][0], t0, time.perf_counter())
    if solver in ("ortools", "portfolio"):
        left = time_limit_ms - (time.perf_counter() - t0) * 1000
        t1 = time.perf_counter()
        try:
            routes = _solve_ortools(first, link, weights, allowed, max(10, left), limits, rec)
            plans.append((plan_cost(first, link, weights, routes)[0], "ortools", routes))
            out.times["ortools"] = round((time.perf_counter() - t1) * 1000, 1)
            if rec is not None:
                rec.answer("ortools", routes, plans[-1][0], t1, time.perf_counter())
        except Exception as e:
            out.note = f"OR-Tools unavailable ({type(e).__name__}: {e})"
    if not plans:
        if out.note:
            out.note += "; used the greedy fallback"
        plans.append((0, "greedy", _solve_greedy(first, link, weights, allowed, limits)))
    elif out.note:
        out.note += "; used the FleetMind solver alone"
    out.tried = {name: cost for cost, name, _ in plans}
    cost, name, routes = min(plans, key=lambda p: p[0])
    _, finish = plan_cost(first, link, weights, routes)
    seen = set()
    for v, seq in enumerate(routes):
        out.routes[vehicles[v].id] = [work[j].id for j in seq]
        seen.update(seq)
    out.finish = {work[j].id: finish[j] for j in seen}
    out.unassigned += [w.id for j, w in enumerate(work) if j not in seen]
    out.cost = plan_cost(first, link, weights, routes)[0]
    out.solver = LABELS[name]
    if rec is not None and name == "greedy":
        rec.answer("greedy", routes, cost, t0, time.perf_counter())
    return out


def _matrices(vehicles, work, service, d) -> tuple[list[list[int]], list[list[int]]]:
    """first[v][j]: ticks until vehicle v has finished task j if it does j first.
    link[i][j]: ticks from finishing task i to finishing task j on the same vehicle."""
    first = [[min(BIG, veh.offset + d(veh.start, w.pick) + service[j]) for j, w in enumerate(work)] for veh in vehicles]
    # every pallet for one truck is set down on the same few squares, so work out one row per
    # set-down square and share it: a 300-pallet order needs a few hundred distances, not 90,000
    rows: dict[Cell, list[int]] = {}
    link = []
    for i, prev in enumerate(work):
        base = rows.get(prev.drop)
        if base is None:
            base = rows[prev.drop] = [min(BIG, d(prev.drop, w.pick) + service[j]) for j, w in enumerate(work)]
        row = base[:]
        row[i] = 0
        link.append(row)
    return first, link


def _allowed(vehicles, work) -> list[list[int] | None]:
    """Per task: the vehicles that may carry it, or None for any ("with N forklifts" names a team)."""
    ids = [v.id for v in vehicles]
    out: list[list[int] | None] = []
    for w in work:
        team = [v for v, vid in enumerate(ids) if vid in w.allowed] if w.allowed is not None else None
        out.append(team or None)
    return out


def plan_cost(first, link, weights, routes: list[list[int]]) -> tuple[int, list[int]]:
    """The one cost every solver is judged by: priority-weighted completion times, plus how long
    every forklift works, plus when the last one finishes, plus a penalty per pallet left out."""
    n = len(weights)
    finish = [0] * n
    cost = makespan = done = 0
    for v, seq in enumerate(routes):
        t = 0
        for k, j in enumerate(seq):
            t = first[v][j] if k == 0 else t + link[seq[k - 1]][j]
            finish[j] = t
            cost += weights[j] * t
        cost += t
        makespan = max(makespan, t)
        done += len(seq)
    return cost + makespan + drop_penalty(first, link, weights) * (n - done), finish


_PENALTY: dict[tuple[int, int, int], int] = {}


def drop_penalty(first, link, weights) -> int:
    """Cost of leaving a pallet out: more than any plan that carries every pallet can cost, so a
    solver only leaves one out when it cannot be carried. Bound: every pallet finishing at the
    latest possible time T, plus every forklift's working time and the makespan, each at most T."""
    key = (id(first), id(link), len(weights))
    p = _PENALTY.get(key)
    if p is None:
        t = max(max(r) for r in first) + sum(max(r) for r in link) if weights else 0
        p = (sum(weights) + len(first) + 1) * t + 1
        if len(_PENALTY) > 64:
            _PENALTY.clear()
        _PENALTY[key] = p
    return p


# ============================================================ OR-Tools routing
def _solve_ortools(first, link, weights, allowed, time_limit_ms, limits=None, rec=None) -> list[list[int]]:
    from ortools.constraint_solver import pywrapcp, routing_enums_pb2

    n, nv = len(weights), len(first)
    end = n + nv
    manager = pywrapcp.RoutingIndexManager(n + nv + 1, nv, [n + v for v in range(nv)], [end] * nv)
    routing = pywrapcp.RoutingModel(manager)

    matrix = [[0] * (n + nv + 1) for _ in range(n + nv + 1)]
    for j in range(n):
        for i in range(n):
            matrix[i][j] = link[i][j]
        for v in range(nv):
            matrix[n + v][j] = first[v][j]

    def transit(i, j):
        return matrix[manager.IndexToNode(i)][manager.IndexToNode(j)]

    cb = routing.RegisterTransitCallback(transit)
    routing.SetArcCostEvaluatorOfAllVehicles(cb)
    routing.AddDimension(cb, 0, 200_000, True, "Time")
    time_dim = routing.GetDimensionOrDie("Time")
    time_dim.SetGlobalSpanCostCoefficient(1)
    for v, lim in enumerate(limits or []):
        if lim is not None:                                  # battery: this forklift's work ends by then
            time_dim.CumulVar(routing.End(v)).SetMax(max(0, int(lim)))
    for j in range(n):
        index = manager.NodeToIndex(j)
        time_dim.SetCumulVarSoftUpperBound(index, 0, weights[j])
        routing.AddDisjunction([index], drop_penalty(first, link, weights))
        if allowed[j] is not None:
            routing.VehicleVar(index).SetValues([-1] + allowed[j])  # -1 = left for later

    params = pywrapcp.DefaultRoutingSearchParameters()
    params.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PARALLEL_CHEAPEST_INSERTION
    params.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    params.time_limit.FromMilliseconds(int(time_limit_ms))
    if rec is not None:                # OR-Tools keeps its search to itself; it does report each plan it finds
        # the model keeps the callback for ever, so the callback must not keep the model: a loop through
        # C++ is never collected, and each plan would leave its whole model behind in memory
        model = weakref.proxy(routing)
        routing.AddAtSolutionCallback(lambda: rec.ort_plan(model, time.perf_counter()))
    solution = routing.SolveWithParameters(params)
    if solution is None:
        raise RuntimeError("no solution")

    routes = []
    for v in range(nv):
        seq = []
        index = solution.Value(routing.NextVar(routing.Start(v)))
        while not routing.IsEnd(index):
            seq.append(manager.IndexToNode(index))
            index = solution.Value(routing.NextVar(index))
        routes.append(seq)
    return routes


# ============================================================ FleetMind's own solver
LNS_REMOVE = TUNING["lns_remove"]    # largest share of the tasks pulled out in one move
LNS_CAP = TUNING["lns_cap"]          # most pallets pulled out in one move, whatever the order size
LNS_FOCUS = TUNING["lns_focus"]      # share of moves that rework only two or three forklifts' lists
LNS_REGRET = TUNING["lns_regret"]    # share of repairs done in regret order
LNS_HEAT = TUNING["lns_heat"]        # how much worse a plan may be and still be explored


def _solve_lns(first, link, weights, allowed, time_limit_ms, seed: int = 11,
               remove: float | None = None, heat: float | None = None,
               regret: float | None = None, cap: int | None = None, focus: float | None = None,
               limits: list[int | None] | None = None, rec=None, rounds: int | None = None) -> list[list[int]]:
    """Large-neighbourhood search built around this problem's cost.

    Start: insert pallets, most urgent first, wherever they add least cost. Then, until the time
    is up: pull a few pallets out (at random, the costliest ones, or a stretch of one forklift's
    list), put them back, and keep the plan if it is better (or, early on, only slightly worse).
    They go back in regret order: next is always the pallet that would lose most if it missed its
    best forklift, the repair rule Parimi and Williams use for task re-assignment (arXiv 2603.28968). The trick that makes it fast is that the cost of putting a pallet at
    any place in any list is found in constant time from two running sums per list: when each
    pallet finishes, and how much priority weight comes after it.

    rec writes down every round for the Solver window. rounds: stop after this many instead of by
    the clock, so that a run can be repeated exactly.
    """
    remove = LNS_REMOVE if remove is None else remove
    heat = LNS_HEAT if heat is None else heat
    regret = LNS_REGRET if regret is None else regret
    cap = LNS_CAP if cap is None else cap
    focus = LNS_FOCUS if focus is None else focus
    n, nv = len(weights), len(first)
    rng = random.Random(seed + 131 * n + nv)
    deadline = time.perf_counter() + time_limit_ms / 1000
    can = [allowed[j] if allowed[j] is not None else list(range(nv)) for j in range(n)]
    lim = limits or [None] * nv

    def insert_all(routes: list[list[int]], todo: list[int], by_regret: bool = False,
                   only: set[int] | None = None) -> bool:
        """Put every task of `todo` into `routes` at its cheapest feasible place. False if one has none.

        by_regret: instead of taking `todo` in the order given, always place next the task that
        would lose most if it missed its best forklift (second-best cost minus best cost).
        """
        fin, tail, ends = [], [], []                        # per route: finish times, weight after each place, end

        def measure(v: int):
            seq = routes[v]
            t, f = 0, []
            for k, x in enumerate(seq):
                t = first[v][x] if k == 0 else t + link[seq[k - 1]][x]
                f.append(t)
            sw, acc = [0] * (len(seq) + 1), 0
            for k in range(len(seq) - 1, -1, -1):
                acc += weights[seq[k]]
                sw[k] = acc
            return f, sw, t

        for v in range(len(routes)):
            f, sw, t = measure(v)
            fin.append(f); tail.append(sw); ends.append(t)

        def best_in(j: int, v: int):
            """Cheapest place for task j in forklift v's list: (added cost, position), or None."""
            wj, best = weights[j], None
            seq, f, sw, fv = routes[v], fin[v], tail[v], first[v]
            size = len(seq)
            top = max(ends)
            rest = max((e for u, e in enumerate(ends) if u != v), default=0)
            for p in range(size + 1):
                tj = fv[j] if p == 0 else f[p - 1] + link[seq[p - 1]][j]
                if tj >= BIG:
                    continue
                if p < size:
                    hop = link[j][seq[p]]
                    if hop >= BIG:
                        continue
                    shift = tj + hop - f[p]
                    end = ends[v] + shift
                else:
                    shift, end = 0, tj
                if lim[v] is not None and end > lim[v]:
                    continue                                 # this forklift's battery would not last
                delta = wj * tj + shift * sw[p] + (end - ends[v]) + (max(end, rest) - top)
                if best is None or delta < best[0]:
                    best = (delta, p)
            return best

        def put(j: int, v: int, p: int) -> None:
            routes[v].insert(p, j)
            fin[v], tail[v], ends[v] = measure(v)

        if only is None:
            may = can
        else:
            may = {j: [v for v in can[j] if v in only] for j in todo}
        if not by_regret:
            for j in todo:
                best = None
                for v in may[j]:
                    b = best_in(j, v)
                    if b is not None and (best is None or b[0] < best[0]):
                        best = (b[0], v, b[1])
                if best is None:
                    return False
                put(j, best[1], best[2])
            return True

        opts = {j: {v: best_in(j, v) for v in may[j]} for j in todo}
        left = list(todo)
        while left:
            pick = None
            for j in left:
                ranked = sorted((b[0], v, b[1]) for v, b in opts[j].items() if b is not None)
                if not ranked:
                    return False
                regret = ranked[1][0] - ranked[0][0] if len(ranked) > 1 else BIG * BIG
                if pick is None or (regret, weights[j]) > pick[0]:
                    pick = ((regret, weights[j]), j, ranked[0][1], ranked[0][2])
            _, j, v, p = pick
            put(j, v, p)
            left.remove(j)
            for x in left:
                if v in opts[x]:
                    opts[x][v] = best_in(x, v)
        return True

    cur: list[list[int]] = [[] for _ in range(nv)]
    left_out: list[int] = []
    order = sorted(range(n), key=lambda j: (-weights[j], min(first[v][j] for v in can[j])))
    if not insert_all(cur, order):                          # rare: some pallet fits nowhere, so go one by one
        cur = [[] for _ in range(nv)]
        for j in order:
            if not insert_all(cur, [j]):
                left_out.append(j)
    todo_all = [j for j in range(n) if j not in left_out]
    cur_cost = plan_cost(first, link, weights, cur)[0]
    if rec is not None:
        rec.start_lns(seed=seed, remove=remove, heat=heat, regret=regret, cap=cap, focus=focus,
                      limit_ms=round(time_limit_ms, 1), first_plan=[r[:] for r in cur], first_cost=cur_cost,
                      at=time.perf_counter())
    if len(todo_all) < 2:
        return cur
    best, best_cost = [r[:] for r in cur], cur_cost
    start = time.perf_counter()
    most = max(2, min(len(todo_all), int(remove * len(todo_all)) + 1, cap))
    done, note = 0, rec.raw.append if rec is not None else None
    while True:
        now = time.perf_counter()
        if now >= deadline if rounds is None else done >= rounds:
            break
        cool = 1 - (min(1.0, (now - start) / max(1e-6, deadline - start)) if rounds is None else done / rounds)
        done += 1
        cand = [r[:] for r in cur]
        k = rng.randint(1, most)
        mode = rng.random()
        only = None
        busy = [v for v, r in enumerate(cand) if r]
        if nv > 3 and len(busy) > 1 and rng.random() < focus:   # a few forklifts' lists, repaired among themselves
            only = set(rng.sample(busy, min(len(busy), rng.randint(2, 3))))
            kind = 3
            pool = [j for v in only for j in cand[v]]
            out = rng.sample(pool, min(k, len(pool)))
        elif mode < 0.45:                                      # any k pallets
            kind = 0
            out = rng.sample(todo_all, k)
        elif mode < 0.75:                                    # the k that cost the most where they are
            kind = 1
            _, finish = plan_cost(first, link, weights, cand)
            ranked = sorted(todo_all, key=lambda j: -weights[j] * finish[j] * (0.6 + 0.8 * rng.random()))
            out = ranked[:k]
        else:                                                # a stretch of one forklift's list
            kind = 2
            busy = [v for v, r in enumerate(cand) if r]
            r = cand[rng.choice(busy)]
            a = rng.randrange(len(r))
            out = r[a:a + k]
        gone = set(out)
        cand = [[j for j in r if j not in gone] for r in cand]
        by_regret = rng.random() < regret
        if rng.random() < 0.5:
            out.sort(key=lambda j: -weights[j])
        else:
            rng.shuffle(out)
        if not insert_all(cand, out, by_regret, only):
            if note is not None:
                note((now, cool, kind, by_regret, only, out, -1, None))
            continue
        cost = plan_cost(first, link, weights, cand)[0]
        keep = cost < cur_cost * (1 + heat * cool)
        if note is not None:                                 # these lists are never changed again
            note((now, cool, kind, by_regret, only, out, cost, cand if keep else None))
        if keep:
            cur, cur_cost = cand, cost
            if cost < best_cost:
                best, best_cost = [r[:] for r in cand], cost
    return best


# ============================================================ greedy fallback
def _solve_greedy(first, link, weights, allowed, limits=None) -> list[list[int]]:
    """Give the most important task to whichever forklift can finish it first."""
    nv = len(first)
    routes: list[list[int]] = [[] for _ in range(nv)]
    free_at = [0] * nv
    for j in sorted(range(len(weights)), key=lambda j: -weights[j]):
        best = None
        for v in (allowed[j] if allowed[j] is not None else range(nv)):
            t = first[v][j] if not routes[v] else free_at[v] + link[routes[v][-1]][j]
            if limits and limits[v] is not None and t > limits[v]:
                continue
            if t < BIG and (best is None or t < best[0]):
                best = (t, v)
        if best is None:
            continue
        t, v = best
        routes[v].append(j)
        free_at[v] = t
    return routes
