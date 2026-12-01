import pytest

from fleetmind.layout import GridMap, load_layout
from fleetmind.planning.assignment import Vehicle, Work, solve
from fleetmind.planning.nav import Nav
from fleetmind.planning.spacetime import Reservations, plan_path, route


def nav_for(layout_id="crossdock", blocked=None):
    return Nav(GridMap(load_layout(layout_id)), blocked if blocked is not None else set())


def test_distance_and_reroute_around_block():
    blocked = set()
    nav = nav_for(blocked=blocked)
    a, b = (4, 1), (4, 6)           # top and bottom of a narrow aisle
    assert nav.dist(a, b) == 5
    blocked.add((4, 3)); nav.invalidate()
    assert nav.dist(a, b) > 5
    p = nav.path(a, b)
    assert p[0] == a and p[-1] == b and (4, 3) not in p


def test_spacetime_avoids_head_on_in_narrow_aisle():
    nav = nav_for()
    res = Reservations(nav.phys.handle_ticks)
    down = [(4, y) for y in range(1, 7)]
    res.add_timeline("other", down, 0)
    p = plan_path(nav, (4, 6), (4, 1), 0, res)
    assert p is not None and p[-1] == (4, 1)
    for k, c in enumerate(p):
        if k < len(down):
            assert c != down[k], "same cell at same tick"
            if k:
                assert not (c == down[k - 1] and p[k - 1] == down[k]), "swapped head-on"


def test_spacetime_does_not_cut_the_corner_behind_a_turning_truck():
    nav = nav_for()
    res = Reservations(nav.phys.handle_ticks)
    res.add_timeline("other", [(18, 6), (19, 6), (20, 6), (21, 6)], 0)   # leaves (18,6) sideways at tick 0
    p = plan_path(nav, (18, 7), (18, 5), 0, res)
    assert p is not None and p[-1] == (18, 5)
    assert p[1] != (18, 6), "entered the square while its occupant was still turning out of it"
    follow = plan_path(nav, (17, 6), (19, 6), 0, res)
    assert follow == [(17, 6), (17, 6), (18, 6), (19, 6)], "waits one tick so a square stays empty between them"


def test_route_allows_a_tick_for_every_quarter_turn():
    nav = nav_for()
    res = Reservations(nav.phys.handle_ticks)
    p = plan_path(nav, (18, 6), (20, 6), 0, res, heading=(1, 0))
    assert p == [(18, 6), (19, 6), (20, 6)]
    p = plan_path(nav, (18, 6), (20, 6), 0, res, heading=(0, 1))
    assert p == [(18, 6), (18, 6), (19, 6), (20, 6)], "one tick to turn before setting off"
    p = plan_path(nav, (18, 6), (20, 6), 0, res, heading=(-1, 0))
    assert p == [(18, 6), (18, 6), (18, 6), (19, 6), (20, 6)], "two ticks for a U-turn"
    assert nav.ticks((18, 6), (20, 6), (-1, 0)) == 4 and nav.dist((18, 6), (20, 6)) == 2


def test_spacetime_routes_around_parked_robot():
    nav = nav_for()
    res = Reservations(nav.phys.handle_ticks)
    res.add_timeline("parked", [(4, 3)], 0, park=True)
    p, how = route(nav, (4, 1), (4, 6), 0, res)
    assert p and (4, 3) not in p


SOLVERS = [("ortools", "OR-Tools"), ("fleetmind", "FleetMind LNS")]


@pytest.mark.parametrize("solver,label", SOLVERS)
def test_assignment_prefers_urgent_and_balances(solver, label):
    nav = nav_for()
    vehicles = [Vehicle("A", (20, 2)), Vehicle("B", (20, 6))]
    work = [Work(f"low{i}", (1, 3), (3, 13), weight=1) for i in range(3)]
    work += [Work(f"hot{i}", (10, 9), (17, 13), weight=144) for i in range(2)]
    res = solve(vehicles, work, nav.dist, time_limit_ms=100, solver=solver)
    assert res.solver == label
    assert not res.unassigned
    assert sum(len(r) for r in res.routes.values()) == 5
    assert max(res.finish[f"hot{i}"] for i in range(2)) < min(res.finish[f"low{i}"] for i in range(3))
    assert all(res.routes[v] for v in ("A", "B"))


@pytest.mark.parametrize("solver,label", SOLVERS)
def test_assignment_respects_allowed_vehicles(solver, label):
    nav = nav_for()
    vehicles = [Vehicle("A", (20, 2)), Vehicle("B", (20, 6)), Vehicle("C", (22, 9))]
    work = [Work(f"t{i}", (1, 3), (3, 13), allowed={"A"}) for i in range(3)]
    res = solve(vehicles, work, nav.dist, time_limit_ms=80, solver=solver)
    assert res.solver == label, res.note
    assert len(res.routes["A"]) == 3 and not res.routes["B"] and not res.routes["C"]


def test_portfolio_keeps_the_cheaper_plan_and_reports_both():
    nav = nav_for("megahub")
    vehicles = [Vehicle(f"v{i}", (28 + 2 * (i % 2), 2 + 3 * (i // 2))) for i in range(4)]
    work = [Work(f"t{i}", (1 + 3 * (i % 8), 3 + i % 4), (4, 17), weight=(144, 12, 1)[i % 3]) for i in range(18)]
    res = solve(vehicles, work, nav.dist, time_limit_ms=120, solver="portfolio")
    assert set(res.tried) == {"ortools", "fleetmind"}
    assert res.cost == min(res.tried.values())
    assert sorted(t for r in res.routes.values() for t in r) == sorted(w.id for w in work)


def test_unreachable_trip_is_left_out_not_priced():
    """A forklift walled in by obstacles must not be given work it cannot drive to."""
    grid = GridMap(load_layout("crossdock"))
    boxed = (20, 2)
    blocked = {n for n in grid.neighbours(boxed) if grid.drivable(n)}
    nav = Nav(grid, blocked)
    vehicles = [Vehicle("A", boxed), Vehicle("B", (20, 8))]
    work = [Work(f"t{i}", (1, 3), (3, 13)) for i in range(4)]
    res = solve(vehicles, work, nav.dist, time_limit_ms=60, solver="fleetmind")
    assert not res.routes["A"] and len(res.routes["B"]) == 4


def test_solver_plans_a_300_pallet_order_in_one_go():
    """Orders of several hundred pallets are normal, so the whole order must be planned at once."""
    import random
    import time
    rng = random.Random(4)
    cells = [(x, y) for x in range(1, 40) for y in range(1, 30)]
    drops = [(5, 30), (15, 30), (25, 30)]
    work = [Work(f"w{i}", rng.choice(cells), drops[i % 3], (9, 3, 1)[i % 3]) for i in range(300)]
    vehicles = [Vehicle(f"v{i}", (i, 0)) for i in range(6)]
    manhattan = lambda a, b: abs(a[0] - b[0]) + abs(a[1] - b[1])
    t = time.perf_counter()
    plan = solve(vehicles, work, manhattan, time_limit_ms=90)
    took = (time.perf_counter() - t) * 1000
    assert not plan.unassigned and sum(len(r) for r in plan.routes.values()) == 300
    assert plan.solver == "FleetMind LNS", "OR-Tools cannot finish an order this size in time, so it is not asked"
    assert took < 600
    greedy = solve(vehicles, work, manhattan, solver="greedy")
    assert plan.cost < greedy.cost
