"""The record of a solve: a true tree of what was tried, and no effect on the plan."""
import asyncio
import json
import random
import time

import pytest

from fleetmind.planning import assignment as A
from fleetmind.planning.record import SEND_DROPPED, Recording, fair, retrace
from fleetmind.simulation import Simulation


def man(a, b):
    return abs(a[0] - b[0]) + abs(a[1] - b[1])


def case(seed, n, nv, limits=False, teams=False):
    r = random.Random(seed)
    vehicles = [A.Vehicle(f"f{i}", (r.randrange(40), r.randrange(20)), r.choice([0, 0, 7]),
                          r.randrange(90, 500) if limits else None) for i in range(nv)]
    work = [A.Work(f"p{j}", (r.randrange(2, 38), r.randrange(1, 16)), r.choice([(5, 20), (15, 20), (25, 20)]),
                   r.choice([1, 1, 3, 6])) for j in range(n)]
    if teams:
        for w in work:
            if r.random() < 0.4:
                w.allowed = {vehicles[0].id, vehicles[-1].id}
    return vehicles, work


def matrices(vehicles, work):
    return A._matrices(vehicles, work, [man(w.pick, w.drop) + 8 for w in work], man)


def solved(seed=1, n=12, nv=3, ms=60, **kw):
    vehicles, work = case(seed, n, nv, **kw)
    rec = Recording()
    return rec, A.solve(vehicles, work, man, 4, ms, rec=rec)


@pytest.mark.parametrize("seed,n,nv,kw", [(1, 12, 3, {}), (2, 25, 6, {"teams": True}), (3, 9, 2, {"limits": True}), (4, 2, 1, {})])
def test_tree_is_consistent(seed, n, nv, kw):
    rec, out = solved(seed, n, nv, **kw)
    d = json.loads(json.dumps(rec.detail(), default=list))
    nodes = {x["id"]: x for x in rec.tree()}
    assert sum(d["counts"].values()) == d["rounds"] == len(nodes) - 1
    plans = {i for i, x in nodes.items() if "plan" in x}
    for i, x in nodes.items():
        assert (x["parent"] is None) == (i == 0)
        if i:
            assert x["parent"] in plans and x["parent"] < i, "a plan is made from one that was kept earlier"
            if x["outcome"] == "dropped":
                assert x["cost"] >= nodes[x["parent"]]["cost"]
    sent = {x["id"] for x in d["nodes"]}
    assert all(x["parent"] in sent for x in d["nodes"] if x["id"]), "every parent is sent too"
    # the heavy line runs from the first plan to FleetMind's answer
    assert d["path"][0] == 0 and all(nodes[b]["parent"] == a for a, b in zip(d["path"], d["path"][1:]))
    assert nodes[d["path"][-1]]["cost"] == d["answers"]["fleetmind"]["cost"]
    assert nodes[d["path"][-1]]["plan"] == d["answers"]["fleetmind"]["routes"]
    assert out.cost == min(a["cost"] for a in d["answers"].values())
    for a in d["answers"].values():
        assert a["sum"] == a["cost"], "the four terms add up to plan_cost"


def test_recording_does_not_change_the_plan():
    for seed in range(12):
        vehicles, work = case(seed, 4 + seed * 2, 1 + seed % 6)
        weights = [w.weight for w in work]
        first, link = matrices(vehicles, work)
        allowed = [None] * len(work)
        rec = Recording()
        plain = A._solve_lns(first, link, weights, allowed, 1000, rounds=150)
        noted = A._solve_lns(first, link, weights, allowed, 1000, rounds=150, rec=rec)
        assert plain == noted and rec.rounds() == 150


def test_every_round_can_be_traced_again():
    for seed, kw in ((1, {}), (5, {"teams": True}), (6, {"limits": True})):
        rec, _ = solved(seed, 14, 5, ms=40, **kw)
        nodes = rec.tree()
        for i in range(1, min(80, len(nodes))):
            got = retrace(rec, i)
            assert got and [s["pallet"] for s in got["steps"]][:1], i
            for s in got["steps"]:
                assert (s["chosen"] is None) == (not s["places"])
                assert s["chosen"] is None or s["chosen"][0] == min(p[0] for p in s["places"])
            assert (got["steps"][-1]["chosen"] is None) == (nodes[i]["outcome"] == "impossible")
        assert retrace(rec, 0) is None and retrace(rec, 10 ** 6) is None


def test_ortools_only_what_it_reports():
    pytest.importorskip("ortools")
    rec, out = solved(1, 8, 3, ms=400)
    plans = rec.detail()["ortools"]["plans"]
    assert plans and [p["cost"] for p in plans] == sorted({p["cost"] for p in plans}, reverse=True)
    assert plans[-1]["cost"] == out.tried["ortools"], "its own cost is plan_cost"


def test_big_searches_keep_every_kept_plan_and_true_totals(monkeypatch):
    import fleetmind.planning.record as record
    monkeypatch.setattr(record, "MAX_ROUNDS", 900)
    vehicles, work = case(3, 10, 3)
    first, link = matrices(vehicles, work)
    rec = Recording()
    rec.t0 = time.perf_counter()
    A._solve_lns(first, link, [w.weight for w in work], [None] * 10, 1000, rounds=1500, rec=rec)
    rec.input = record.problem(vehicles, work, first, link, [w.weight for w in work], [None] * 10, None, 1, 4, [])
    d = rec.detail()
    kept = sum(d["counts"][k] for k in ("new best", "better", "kept"))
    assert d["rounds"] == sum(d["counts"].values()) == 1500
    assert d["lost"] == {"shown": SEND_DROPPED, "of": 1500 - kept}
    assert sum("plan" in n for n in d["nodes"]) == kept + 1
    assert fair(list(range(10)), 5) == [1, 3, 5, 7, 9]


def test_the_fleets_solves_are_kept_with_their_cause():
    async def go():
        sim = Simulation("crossdock", use_llm=False, delays=False, time_limit_ms=40)
        log = sim.fleet.planner.solves
        assert log.list() == [], "the warm-up is not a solve of the fleet"
        await sim.fleet.command_and_wait("Move 6 pallets from shelf A to Truck 2")
        rec, plan = log.items[-1], {r.id: list(r.queue) for r in sim.fleet.s.robots.values()}
        d = json.loads(json.dumps(rec.detail(), default=list))
        assert d["cause"] == "Move 6 pallets from shelf A to Truck 2" and d["run"] is not None
        ids = [p["id"] for p in d["input"]["pallets"]]
        for f, seq in zip(d["input"]["forklifts"], d["fleet"]["routes"]):
            assert [ids[j] for j in seq] == [t for t in plan[f["id"]] if t in ids], "what the fleet was given"
        assert d["fleet"]["sum"] == d["cost"] == min(d["tried"].values())
        n = len(log.items)
        assert sim.fleet.planner.whatif()
        assert len(log.items) == n, "a forecast is not a solve of the fleet"
        for _ in range(40):
            log.add(sim.fleet.s, rec, type("R", (), {**vars(rec), "routes": {}, "solver": "", "cost": 0, "note": "",
                                                        "tried": {}, "times": {}})(), {}, {"limit_ms": 1, "options": ""})
        assert len(log.items) == 30
        sim.close()
    asyncio.run(go())


def test_served_on_request():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from fleetmind.server.solves_api import solves_router
    sim = Simulation("crossdock", use_llm=False, delays=False, time_limit_ms=40)
    asyncio.run(sim.fleet.command_and_wait("Move 5 pallets from shelf A to Truck 2"))
    app = FastAPI()
    app.include_router(solves_router(lambda: sim))
    page = TestClient(app)
    one = page.get("/api/solves").json()["solves"][-1]
    d = page.get(f"/api/solves/{one['id']}").json()
    assert d["rounds"] == one["rounds"] and len(d["input"]["after"]) >= 1
    assert page.get(f"/api/solves/{one['id']}/rounds/1").json()["steps"]
    assert page.get("/api/solves/999999").status_code == 404
    assert page.get(f"/api/solves/{one['id']}/rounds/0").status_code == 404
    sim.close()
