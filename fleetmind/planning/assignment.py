"""Task assignment and sequencing with Google OR-Tools.

Which forklift carries which pallet, in which order. Modelled as a multi-vehicle routing
problem: every pallet task is a node whose service time is the full shelf -> truck trip, and
the cost is priority-weighted completion time, so urgent trucks are finished first while no
forklift is left idle. The route-planning maths already exists; FleetMind just calls it.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable

Cell = tuple[int, int]
BIG = 10_000


@dataclass
class Vehicle:
    id: str
    start: Cell
    offset: int = 0  # ticks until this vehicle is free at `start`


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


def solve(vehicles: list[Vehicle], work: list[Work], dist: Callable[[Cell, Cell], int | None],
          handle_ticks: int = 4, time_limit_ms: int = 150) -> Assignment:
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
    try:
        return _solve_ortools(vehicles, work, service, d, time_limit_ms, out)
    except Exception as e:
        out.routes = {v.id: [] for v in vehicles}
        out.finish = {}
        out.note = f"OR-Tools unavailable ({type(e).__name__}: {e}); used the greedy fallback"
        return _solve_greedy(vehicles, work, service, d, out)


def _solve_ortools(vehicles, work, service, d, time_limit_ms, out: Assignment) -> Assignment:
    from ortools.constraint_solver import pywrapcp, routing_enums_pb2

    n, nv = len(work), len(vehicles)
    end = n + nv
    manager = pywrapcp.RoutingIndexManager(n + nv + 1, nv, [n + v for v in range(nv)], [end] * nv)
    routing = pywrapcp.RoutingModel(manager)

    matrix = [[0] * (n + nv + 1) for _ in range(n + nv + 1)]
    for j, w in enumerate(work):
        for i, prev in enumerate(work):
            if i != j:
                matrix[i][j] = min(BIG, d(prev.drop, w.pick) + service[j])
        for v, veh in enumerate(vehicles):
            matrix[n + v][j] = min(BIG, veh.offset + d(veh.start, w.pick) + service[j])

    def transit(i, j):
        return matrix[manager.IndexToNode(i)][manager.IndexToNode(j)]

    cb = routing.RegisterTransitCallback(transit)
    routing.SetArcCostEvaluatorOfAllVehicles(cb)
    routing.AddDimension(cb, 0, 200_000, True, "Time")
    time = routing.GetDimensionOrDie("Time")
    time.SetGlobalSpanCostCoefficient(1)
    ids = [v.id for v in vehicles]
    for j, w in enumerate(work):
        index = manager.NodeToIndex(j)
        time.SetCumulVarSoftUpperBound(index, 0, max(1, w.weight))
        routing.AddDisjunction([index], 50_000_000)
        if w.allowed is not None:
            allowed = [v for v, vid in enumerate(ids) if vid in w.allowed]
            if allowed:
                routing.VehicleVar(index).SetValues([-1] + allowed)  # -1 = left for later

    params = pywrapcp.DefaultRoutingSearchParameters()
    params.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PARALLEL_CHEAPEST_INSERTION
    params.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    params.time_limit.FromMilliseconds(int(time_limit_ms))
    solution = routing.SolveWithParameters(params)
    if solution is None:
        raise RuntimeError("no solution")

    seen = set()
    for v, veh in enumerate(vehicles):
        index = routing.Start(v)
        index = solution.Value(routing.NextVar(index))
        while not routing.IsEnd(index):
            j = manager.IndexToNode(index)
            out.routes[veh.id].append(work[j].id)
            out.finish[work[j].id] = solution.Min(time.CumulVar(index))
            seen.add(j)
            index = solution.Value(routing.NextVar(index))
    out.unassigned += [w.id for j, w in enumerate(work) if j not in seen]
    out.cost = solution.ObjectiveValue()
    out.solver = "OR-Tools"
    return out


def _solve_greedy(vehicles, work, service, d, out: Assignment) -> Assignment:
    """Fallback: give the most important task to whichever forklift can finish it first."""
    free_at = {v.id: v.offset for v in vehicles}
    pos = {v.id: v.start for v in vehicles}
    order = sorted(range(len(work)), key=lambda j: -work[j].weight)
    for j in order:
        w = work[j]
        best = None
        for v in vehicles:
            if w.allowed is not None and v.id not in w.allowed:
                continue
            t = free_at[v.id] + d(pos[v.id], w.pick) + service[j]
            if t < BIG and (best is None or t < best[0]):
                best = (t, v.id)
        if best is None:
            out.unassigned.append(w.id)
            continue
        t, vid = best
        free_at[vid], pos[vid] = t, w.drop
        out.routes[vid].append(w.id)
        out.finish[w.id] = t
    out.solver = "greedy"
    return out
