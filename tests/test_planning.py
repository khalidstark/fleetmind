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
    res = Reservations()
    down = [(4, y) for y in range(1, 7)]
    res.add_timeline("other", down, 0)
    p = plan_path(nav, (4, 6), (4, 1), 0, res)
    assert p is not None and p[-1] == (4, 1)
    for k, c in enumerate(p):
        if k < len(down):
            assert c != down[k], "same cell at same tick"
            if k:
                assert not (c == down[k - 1] and p[k - 1] == down[k]), "swapped head-on"


def test_spacetime_routes_around_parked_robot():
    nav = nav_for()
    res = Reservations()
    res.add_timeline("parked", [(4, 3)], 0, park=True)
    p, how = route(nav, (4, 1), (4, 6), 0, res)
    assert p and (4, 3) not in p


def test_assignment_prefers_urgent_and_balances():
    nav = nav_for()
    vehicles = [Vehicle("A", (20, 2)), Vehicle("B", (20, 6))]
    work = [Work(f"low{i}", (1, 3), (3, 13), weight=1) for i in range(3)]
    work += [Work(f"hot{i}", (10, 9), (17, 13), weight=144) for i in range(2)]
    res = solve(vehicles, work, nav.dist, time_limit_ms=100)
    assert res.solver == "OR-Tools"
    assert not res.unassigned
    assert sum(len(r) for r in res.routes.values()) == 5
    assert max(res.finish[f"hot{i}"] for i in range(2)) < min(res.finish[f"low{i}"] for i in range(3))
    assert all(res.routes[v] for v in ("A", "B"))


def test_assignment_respects_allowed_vehicles():
    nav = nav_for()
    vehicles = [Vehicle("A", (20, 2)), Vehicle("B", (20, 6)), Vehicle("C", (22, 9))]
    work = [Work(f"t{i}", (1, 3), (3, 13), allowed={"A"}) for i in range(3)]
    res = solve(vehicles, work, nav.dist, time_limit_ms=80)
    assert res.solver == "OR-Tools", res.note
    assert len(res.routes["A"]) == 3 and not res.routes["B"] and not res.routes["C"]
