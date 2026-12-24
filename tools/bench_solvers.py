"""Compare assignment solvers on orders from a real warehouse.

Each test case is built from real picking waves of the footwear site (data/footwear/pick_profile.json):
the racks one wave visited become pallet pick-ups, each wave goes to one truck door, the trucks get
different priorities, and the six forklifts start from their parking places. Every solver gets the
same case and is scored by the same cost (fleetmind.planning.assignment.plan_cost).

    PYTHONPATH=. python tools/bench_solvers.py            # heuristics at the live time limits
    PYTHONPATH=. python tools/bench_solvers.py --exact    # also CP-SAT and SCIP (MILP) on the small cases
    PYTHONPATH=. python tools/bench_solvers.py --tune     # try settings for the FleetMind solver

Results are printed and written to docs/solver-benchmark.json.
"""
from __future__ import annotations

import json
import random
import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))   # runs from anywhere, no PYTHONPATH needed

from fleetmind import physics  # noqa: E402
from fleetmind.layout import GridMap, load_layout
from fleetmind.planning import assignment as A
from fleetmind.planning.nav import Nav

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "footwear"
HANDLE = physics.for_layout(load_layout("footwear")).handle_ticks   # pick or drop time, from the time study


def priority(service: list[int], ranks: int) -> list[int]:
    """Truck weights by Smith's rule, as the live planner sets them (FleetState.priority_base)."""
    base = max(service) // max(1, min(service)) + 1
    return [base ** max(0, 2 - k) for k in range(ranks)]


def make_cases(waves_per_case: int, count: int, seed: int = 5):
    """Cases as (first, link, weights, allowed): `waves_per_case` real waves, one truck each."""
    layout = load_layout("footwear")
    grid = GridMap(layout)
    nav = Nav(grid, set())
    where = json.loads((DATA / "location_cells.json").read_text())
    waves = json.loads((DATA / "pick_profile.json").read_text())["wave_sample"]
    rng = random.Random(seed)
    docks = [t["dock"] for t in layout["trucks"]]
    starts = [tuple(f["pos"]) for f in layout["forklifts"]]

    def access(cell):
        x, y = cell
        opts = [n for n in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)) if grid.drivable(n)]
        return opts[0] if opts else None

    def d(a, b):
        v = nav.ticks(a, b)
        return A.BIG if v is None else v

    cases = []
    for _ in range(count):
        picked = rng.sample(waves, waves_per_case)
        order = rng.sample(range(len(docks)), len(docks))
        work = []
        for k, wave in enumerate(picked):
            dock = docks[order[k % len(docks)]]
            drops = grid.drop_cells(dock)
            for loc in wave:
                pick = access(tuple(where[loc])) if loc in where else None
                if pick is None:
                    continue
                drop = min(drops, key=lambda c: d(pick, c))
                work.append(A.Work(f"w{len(work)}", pick, drop, k))          # rank for now, weight below
        work = work[:60]
        vehicles = [A.Vehicle(f"v{i}", s, 0) for i, s in enumerate(starts)]
        service = [d(w.pick, w.drop) + 2 * HANDLE for w in work]
        weights = priority(service, len(docks))
        for w in work:
            w.weight = weights[min(w.weight, len(weights) - 1)]
        first, link = A._matrices(vehicles, work, service, d)
        cases.append((first, link, [w.weight for w in work], [None] * len(work)))
    return cases


# ------------------------------------------------------------------ exact models (reference only)
def _arcs(n, nv):
    """One closed tour through all tasks and one start node per forklift: start v, v's tasks, start v+1, ..."""
    for v in range(nv):
        yield ("empty", v, None, None)
        for j in range(n):
            yield ("first", v, None, j)
            yield ("last", v, j, None)
    for i in range(n):
        for j in range(n):
            if i != j:
                yield ("link", None, i, j)


def solve_cpsat(first, link, weights, seconds: float):
    from ortools.sat.python import cp_model

    n, nv = len(weights), len(first)
    m = cp_model.CpModel()
    horizon = sum(max(max(r) for r in link) for _ in range(1)) * n + max(max(r) for r in first)
    c = [m.NewIntVar(0, horizon, f"c{j}") for j in range(n)]
    end = [m.NewIntVar(0, horizon, f"e{v}") for v in range(nv)]
    top = m.NewIntVar(0, horizon, "top")
    arcs, lit_of = [], {}
    for kind, v, i, j in _arcs(n, nv):
        lit = m.NewBoolVar("")
        lit_of[(kind, v, i, j)] = lit
        if kind == "empty":
            arcs.append((n + v, n + (v + 1) % nv, lit)); m.Add(end[v] == 0).OnlyEnforceIf(lit)
        elif kind == "first":
            arcs.append((n + v, j, lit)); m.Add(c[j] == first[v][j]).OnlyEnforceIf(lit)
        elif kind == "last":
            arcs.append((i, n + (v + 1) % nv, lit)); m.Add(end[v] == c[i]).OnlyEnforceIf(lit)
        else:
            arcs.append((i, j, lit)); m.Add(c[j] == c[i] + link[i][j]).OnlyEnforceIf(lit)
    m.AddCircuit(arcs)
    for v in range(nv):
        m.Add(top >= end[v])
    m.Minimize(sum(weights[j] * c[j] for j in range(n)) + sum(end) + top)
    s = cp_model.CpSolver()
    s.parameters.max_time_in_seconds = seconds
    s.parameters.num_search_workers = 8
    t0 = time.perf_counter()
    status = s.Solve(m)
    took = time.perf_counter() - t0
    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return None, None, False, took
    return round(s.ObjectiveValue()), round(s.BestObjectiveBound()), status == cp_model.OPTIMAL, took


def solve_scip(first, link, weights, seconds: float):
    """The same model as a mixed-integer linear program with big-M time constraints, solved by SCIP."""
    from ortools.linear_solver import pywraplp

    n, nv = len(weights), len(first)
    s = pywraplp.Solver.CreateSolver("SCIP")
    big = sum(max(r) for r in link) + max(max(r) for r in first)
    c = [s.NumVar(0, big, f"c{j}") for j in range(n)]
    end = [s.NumVar(0, big, f"e{v}") for v in range(nv)]
    top = s.NumVar(0, big, "top")
    x = {key: s.BoolVar("") for key in _arcs(n, nv)}
    for j in range(n):                                   # every task is entered once and left once
        s.Add(sum(x[k] for k in x if k[3] == j) == 1)
        s.Add(sum(x[k] for k in x if k[2] == j) == 1)
    for v in range(nv):                                  # every forklift leaves its start once
        s.Add(x[("empty", v, None, None)] + sum(x[("first", v, None, j)] for j in range(n)) == 1)
        s.Add(x[("empty", v, None, None)] + sum(x[("last", v, j, None)] for j in range(n)) == 1)
    # a task that is first for v must also end on v's list: forbid lists that mix forklifts
    veh = [s.NumVar(0, nv - 1, f"veh{j}") for j in range(n)]
    for (kind, v, i, j), var in x.items():
        if kind == "first":
            s.Add(c[j] >= first[v][j] - big * (1 - var))
            s.Add(veh[j] <= v + nv * (1 - var)); s.Add(veh[j] >= v - nv * (1 - var))
        elif kind == "last":
            s.Add(end[v] >= c[i] - big * (1 - var))
            s.Add(veh[i] <= v + nv * (1 - var)); s.Add(veh[i] >= v - nv * (1 - var))
        elif kind == "link":
            s.Add(c[j] >= c[i] + link[i][j] - big * (1 - var))
            s.Add(veh[j] <= veh[i] + nv * (1 - var)); s.Add(veh[j] >= veh[i] - nv * (1 - var))
    for v in range(nv):
        s.Add(top >= end[v])
    s.Minimize(sum(weights[j] * c[j] for j in range(n)) + sum(end) + top)
    s.SetTimeLimit(int(seconds * 1000))
    t0 = time.perf_counter()
    status = s.Solve()
    took = time.perf_counter() - t0
    if status not in (pywraplp.Solver.OPTIMAL, pywraplp.Solver.FEASIBLE):
        return None, None, False, took
    return round(s.Objective().Value()), round(s.Objective().BestBound()), status == pywraplp.Solver.OPTIMAL, took


# ------------------------------------------------------------------ runs
def run_heuristic(name: str, case, ms: float) -> tuple[int, float]:
    first, link, weights, allowed = case
    t0 = time.perf_counter()
    if name == "greedy":
        routes = A._solve_greedy(first, link, weights, allowed)
    elif name == "ortools":
        routes = A._solve_ortools(first, link, weights, allowed, ms)
    elif name == "fleetmind":
        routes = A._solve_lns(first, link, weights, allowed, ms)
    else:                                                 # portfolio: both, the cheaper plan wins
        a = A._solve_lns(first, link, weights, allowed, ms * 0.45)
        left = ms - (time.perf_counter() - t0) * 1000
        b = A._solve_ortools(first, link, weights, allowed, max(10, left))
        routes = min((a, b), key=lambda r: A.plan_cost(first, link, weights, r)[0])
    return A.plan_cost(first, link, weights, routes)[0], (time.perf_counter() - t0) * 1000


def heuristics(report: dict) -> None:
    names = ["greedy", "ortools", "fleetmind", "portfolio"]
    print(f"{'pallets':>8} {'limit':>6} | " + " | ".join(f"{n:>22}" for n in names) + " | best plan found by")
    for waves, count in ((1, 30), (2, 30), (4, 20), (6, 12)):
        cases = make_cases(waves, count)
        sizes = [len(c[2]) for c in cases]
        for ms in (30, 90, 250):
            costs = {n: [] for n in names}
            took = {n: [] for n in names}
            for case in cases:
                for n in names:
                    cost, t = run_heuristic(n, case, ms)
                    costs[n].append(cost); took[n].append(t)
            best = [min(costs[n][i] for n in names) for i in range(len(cases))]
            row = {"pallets_median": int(statistics.median(sizes)), "limit_ms": ms, "cases": len(cases), "solvers": {}}
            cells = []
            for n in names:
                gap = statistics.mean(100 * (costs[n][i] / best[i] - 1) for i in range(len(cases)))
                wins = sum(costs[n][i] == best[i] for i in range(len(cases)))
                row["solvers"][n] = {"gap_pct": round(gap, 2), "best_in": wins, "ms": round(statistics.mean(took[n]), 1)}
                cells.append(f"+{gap:5.2f}%  {statistics.mean(took[n]):6.0f} ms")
            lead = max(names[1:], key=lambda n: row["solvers"][n]["best_in"])
            print(f"{row['pallets_median']:>8} {ms:>4}ms | " + " | ".join(f"{c:>22}" for c in cells)
                  + f" | {lead} ({row['solvers'][lead]['best_in']}/{len(cases)})")
            report["heuristics"].append(row)


def exact(report: dict, seconds: float = 15.0) -> None:
    print(f"\nExact solvers, {seconds:.0f} s each, against the 90 ms heuristics")
    print(f"{'pallets':>8} | {'CP-SAT':>26} | {'SCIP (MILP)':>26} | {'OR-Tools 90ms':>14} | {'FleetMind 90ms':>14}")
    layout_cases = make_cases(1, 60, seed=9)
    for target in (6, 8, 10, 12, 14):
        pool = [c for c in layout_cases if len(c[2]) >= target][:3]
        for case in pool:
            first, link, weights, allowed = ([r[:target] for r in case[0]], [r[:target] for r in case[1][:target]],
                                             case[2][:target], case[3][:target])
            small = (first, link, weights, allowed)
            cp, cp_bound, cp_opt, cp_t = solve_cpsat(first, link, weights, seconds)
            mp, mp_bound, mp_opt, mp_t = solve_scip(first, link, weights, seconds)
            ref = min(x for x in (cp, mp) if x is not None)
            ot = run_heuristic("ortools", small, 90)[0]
            fm = run_heuristic("fleetmind", small, 90)[0]
            ref = min(ref, ot, fm)

            def show(val, opt, t):
                if val is None:
                    return f"{'no plan':>10} {t:6.1f}s"
                return f"+{100 * (val / ref - 1):5.2f}% {'proved' if opt else 'not proved':>10} {t:5.1f}s"
            print(f"{target:>8} | {show(cp, cp_opt, cp_t):>26} | {show(mp, mp_opt, mp_t):>26} | "
                  f"+{100 * (ot / ref - 1):12.2f}% | +{100 * (fm / ref - 1):12.2f}%")
            report["exact"].append({"pallets": target, "best_cost": ref,
                                    "cpsat": {"cost": cp, "proved": cp_opt, "s": round(cp_t, 2)},
                                    "scip": {"cost": mp, "proved": mp_opt, "s": round(mp_t, 2)},
                                    "ortools_90ms": ot, "fleetmind_90ms": fm})


def tune() -> None:
    cases = make_cases(1, 20, seed=21) + make_cases(2, 20, seed=22) + make_cases(4, 12, seed=23)
    print("FleetMind solver settings on", len(cases), "real-wave cases, 60 ms each (lower is better)")
    base = None
    for remove in (0.15, 0.3, 0.45):
        for heat in (0.0, 0.004, 0.02):
            total = []
            for first, link, weights, allowed in cases:
                routes = A._solve_lns(first, link, weights, allowed, 60, remove=remove, heat=heat)
                total.append(A.plan_cost(first, link, weights, routes)[0])
            score = statistics.mean(total)
            base = base or score
            print(f"  remove up to {remove:.2f} of the pallets, heat {heat:.3f}: {100 * (score / base - 1):+.2f}%")


def main():
    if "--tune" in sys.argv:
        return tune()
    report = {"note": "Gap = mean extra cost over the best plan any listed solver found for the same case.",
              "heuristics": [], "exact": []}
    heuristics(report)
    if "--exact" in sys.argv:
        exact(report)
    (ROOT / "docs" / "solver-benchmark.json").write_text(json.dumps(report, indent=1) + "\n")


if __name__ == "__main__":
    main()
