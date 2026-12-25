"""End-to-end scenarios: simulated robots + FleetMind over the in-process bus, no LLM."""
import asyncio

import pytest

from fleetmind.agents.command import parse_rules
from fleetmind.simulation import Simulation

CTX = {"shelves": list("ABCDEFGHIJ"), "trucks": ["Truck 1", "Truck 2", "Truck 3"],
       "robots": ["Forklift A", "Forklift B", "Forklift C"], "aisles": ["Aisle 1"], "pending": None}


def sim(layout="crossdock", delays=False):
    return Simulation(layout, use_llm=False, delays=delays, time_limit_ms=40)


async def run_until(s: Simulation, cond, limit=900):
    seen = set()
    for _ in range(limit):
        before = [r.pos for r in s.world.robots.values()]
        await s.step()
        pos = [r.pos for r in s.world.robots.values()]
        assert len(pos) == len(set(pos)), "two forklifts in one square"
        for a, b in zip(before, pos):
            assert a == b or b not in before, "a forklift drove into a square another had not left yet"
        # half-way through the step, no two trucks are closer than one square centre to centre
        mid = [((a[0] + b[0]) / 2, (a[1] + b[1]) / 2) for a, b in zip(before, pos)]
        for i in range(len(mid)):
            for j in range(i):
                assert abs(mid[i][0] - mid[j][0]) + abs(mid[i][1] - mid[j][1]) >= 1 and \
                    (mid[i][0] - mid[j][0]) ** 2 + (mid[i][1] - mid[j][1]) ** 2 >= 0.999, "two forklifts clipped a corner"
        assert all(s.world.grid.drivable(p) and p not in s.world.obstacles for p in pos)
        if cond():
            return s.world.tick
    raise AssertionError(f"not finished after {limit} ticks: {s.fleet.s.snapshot()['trucks']}")


def loaded(s, truck):
    return s.fleet.s.trucks[truck].loaded


# ------------------------------------------------------------------ command parsing
@pytest.mark.parametrize("text,expect", [
    ("Move 6 pallets from shelf A to Truck 2 with 2 forklifts",
     {"action": "move", "pallets": 6, "shelf": "A", "truck": "Truck 2", "forklifts": 2}),
    ("load four pallets from rack h onto truck 3", {"action": "move", "pallets": 4, "shelf": "H", "truck": "Truck 3"}),
    ("Truck 2 is late, prioritize Truck 3", {"action": "prioritize", "truck": "Truck 3", "late_truck": "Truck 2"}),
    ("prioritise truck 1", {"action": "prioritize", "truck": "Truck 1"}),
    ("Truck 2 is stuck in traffic", {"action": "delay", "truck": "Truck 2"}),
    ("When will Truck 3 be ready?", {"action": "eta", "truck": "Truck 3"}),
    ("status", {"action": "status"}),
    ("Aisle 3 is blocked", {"action": "report_obstacle", "aisle": "Aisle 3"}),
    ("aisle 3 is clear now", {"action": "clear_obstacle", "aisle": "Aisle 3"}),
    ("send forklift B to charge", {"action": "charge", "robot": "Forklift B"}),
    ("stop all", {"action": "pause_all"}),
    ("hold truck 1", {"action": "hold", "truck": "Truck 1"}),
    ("cancel truck 2", {"action": "cancel", "truck": "Truck 2"}),
    ("close aisle 2", {"action": "report_obstacle", "aisle": "Aisle 2"}),
    ("unblock aisle 2", {"action": "clear_obstacle", "aisle": "Aisle 2"}),
    ("urgent: 2 pallets from shelf J to truck 1",
     {"action": "move", "pallets": 2, "shelf": "J", "truck": "Truck 1", "urgent": True}),
    ("thanks", {"action": "thanks"}),
    ("ok stop all", {"action": "pause_all"}),
    ("great, cancel truck 2", {"action": "cancel", "truck": "Truck 2"}),
    ("keep clear of aisle 2, it's blocked", {"action": "report_obstacle", "aisle": "Aisle 2"}),
    ("aisle 2 is no longer blocked", {"action": "clear_obstacle", "aisle": "Aisle 2"}),
])
def test_rule_parser(text, expect):
    got = parse_rules(text, CTX)
    assert len(got) == 1
    assert got[0] == expect


def test_rule_parser_two_orders_in_one_sentence():
    got = parse_rules("Move 3 pallets from shelf A to Truck 1 and 2 pallets from shelf B to Truck 2", CTX)
    assert [(g["pallets"], g["shelf"], g["truck"]) for g in got] == [(3, "A", "Truck 1"), (2, "B", "Truck 2")]


def test_fleet_stop_and_resume_and_truck_hold():
    async def go():
        s = sim()
        await s.say("Move 4 pallets from shelf A to Truck 2")
        await s.say("Move 3 pallets from shelf H to Truck 3")
        await s.step(10)
        await s.say("stop all")
        await s.step(2)
        before = [r.pos for r in s.world.robots.values()]
        await s.step(8)
        assert before == [r.pos for r in s.world.robots.values()], "nothing moves while stopped"
        await s.say("resume all")
        await s.say("hold Truck 2")
        await run_until(s, lambda: loaded(s, "Truck 3") == 3)
        assert loaded(s, "Truck 2") < 4
        await s.say("resume Truck 2")
        await run_until(s, lambda: loaded(s, "Truck 2") == 4)
    asyncio.run(go())


def test_urgent_order_jumps_the_queue():
    async def go():
        s = sim()
        await s.say("Move 8 pallets from shelf A to Truck 2")
        await s.step(20)
        await s.say("Urgent: move 2 pallets from shelf J to Truck 1 right now")
        await run_until(s, lambda: loaded(s, "Truck 1") == 2)
        assert loaded(s, "Truck 2") < 8
        await run_until(s, lambda: loaded(s, "Truck 2") == 8)
    asyncio.run(go())


def test_rule_parser_asks_when_aisle_message_is_contradictory():
    got = parse_rules("aisle 2 was blocked but looks open", CTX)
    assert got[0]["action"] == "unknown" and "Aisle 2" in got[0]["question"]


def test_model_failure_falls_back_to_rules(monkeypatch):
    from fleetmind.agents.command import CommandAgent, Parsed, _strict_schema
    monkeypatch.setenv("MODEL_API_KEY", "test-key")
    monkeypatch.setenv("FLEETMIND_PROVIDER", "muse")
    agent = CommandAgent()
    assert agent.mode == "muse" and "muse-spark" in agent.label

    async def boom(text, ctx):
        raise RuntimeError("Meta Model API returned 503")
    monkeypatch.setattr(agent, "_parse_muse", boom)
    out = asyncio.run(agent.parse("prioritize truck 3", CTX))
    assert out["source"] == "rules" and out["intents"] == [{"action": "prioritize", "truck": "Truck 3"}]
    assert "503" in out["error"]
    schema = _strict_schema()["properties"]["intents"]["items"]
    assert set(schema["required"]) == set(Parsed.model_fields["intents"].annotation.__args__[0].model_fields)


def test_rule_parser_unknown_asks():
    got = parse_rules("make me a sandwich", CTX)
    assert got[0]["action"] == "unknown" and got[0]["question"]


# ------------------------------------------------------------------ scenarios
def test_basic_job_delivers_everything():
    async def go():
        s = sim()
        reply = await s.say("Move 6 pallets from shelf A to Truck 2 with 2 forklifts")
        assert "6 pallets" in reply and "Truck 2" in reply
        teams = {t.robot for t in s.fleet.s.tasks.values() if t.robot}
        assert len(teams) == 2, "should use exactly two forklifts"
        await run_until(s, lambda: loaded(s, "Truck 2") == 6)
        assert s.fleet.s.kpi["delivered"] == 6
        await s.step(40)
        assert all(r.pos == tuple(f["pos"]) for r, f in zip(s.world.robots.values(), s.layout["forklifts"])), \
            "idle forklifts return to parking"
    asyncio.run(go())


def test_reprioritise_finishes_urgent_truck_first():
    async def go():
        s = sim()
        await s.say("Move 6 pallets from shelf A to Truck 2")
        await s.say("Load 4 pallets from shelf H onto Truck 3")
        await run_until(s, lambda: loaded(s, "Truck 2") >= 1)
        assert loaded(s, "Truck 3") == 0, "Truck 2 departs first so it is loaded first"
        reply = await s.say("Truck 2 is late, prioritize Truck 3")
        assert "Truck 3 is now first" in reply
        await run_until(s, lambda: loaded(s, "Truck 3") == 4)
        assert loaded(s, "Truck 2") < 6, "Truck 3 must finish before Truck 2"
        await run_until(s, lambda: loaded(s, "Truck 2") == 6)
    asyncio.run(go())


def test_blocked_aisle_is_detected_and_rerouted_without_a_command():
    async def go():
        s = sim()
        await s.say("Move 5 pallets from shelf C to Truck 1")
        await s.step(3)
        res = s.event("block_route")
        assert res["ok"], "expected a route through a narrow aisle"
        cell = tuple(res["cell"])
        assert cell not in s.fleet.s.known_obstacles, "FleetMind must not know before a robot senses it"
        await run_until(s, lambda: cell in s.fleet.s.known_obstacles, limit=120)
        assert any(m["kind"] == "alert" and "blocked" in m["text"] for m in s.fleet.s.chat)
        await run_until(s, lambda: loaded(s, "Truck 1") == 5)
        s.event("clear_obstacles")                 # staff clear it: only now has the incident really cleared
        await s.step(2)
        assert s.fleet.s.kpi["auto_resolved"] >= 1
        assert s.fleet.s.kpi["auto_resolved"] <= s.fleet.s.kpi["incidents"]
        assert all(a.state == "resolved" for a in s.fleet.s.alerts.alerts.values() if a.rule == "aisle_blocked")
    asyncio.run(go())


def test_breakdown_reassigns_work():
    async def go():
        s = sim()
        await s.say("Move 6 pallets from shelf B to Truck 2")
        await s.step(12)
        s.event("breakdown", robot="forkliftA")
        await s.step(3)
        assert s.fleet.s.robots["forkliftA"].broken
        assert not s.fleet.s.robots["forkliftA"].queue
        await run_until(s, lambda: loaded(s, "Truck 2") == 6)
    asyncio.run(go())


def test_silent_robot_is_detected_and_work_continues():
    async def go():
        s = sim()
        await s.say("Move 6 pallets from shelf D to Truck 3")
        await s.step(6)
        s.event("disconnect", robot="forkliftB")
        await s.step(s.fleet.s.phys.heartbeat_ticks + 2)     # silent longer than VDA 5050's 30 s state interval
        assert not s.fleet.s.robots["forkliftB"].online
        assert any("silent" in m["text"] for m in s.fleet.s.chat)
        s.event("reconnect", robot="forkliftB")
        await run_until(s, lambda: loaded(s, "Truck 3") == 6)
        assert s.fleet.s.robots["forkliftB"].online
    asyncio.run(go())


def test_low_battery_goes_to_charge_and_job_completes():
    async def go():
        s = sim()
        await s.say("Move 6 pallets from shelf E to Truck 3")
        await s.step(5)
        s.event("drain", robot="forkliftA", level=15)
        await run_until(s, lambda: s.world.robots["forkliftA"].status == "charging", limit=200)
        await run_until(s, lambda: loaded(s, "Truck 3") == 6)
    asyncio.run(go())


def test_clarification_then_answer():
    async def go():
        s = sim()
        reply = await s.say("move 3 pallets to truck 1")
        assert "which shelf" in reply
        reply = await s.say("shelf B")
        assert "3 pallets from shelf B to Truck 1" in reply
        await run_until(s, lambda: loaded(s, "Truck 1") == 3)
    asyncio.run(go())


def test_eta_question_and_cancel_with_confirmation():
    async def go():
        s = sim()
        await s.say("Move 6 pallets from shelf A to Truck 2")
        reply = await s.say("When will Truck 2 be ready?")
        assert "Truck 2 will be fully loaded by" in reply
        reply = await s.say("cancel truck 2")
        assert "yes / no" in reply
        reply = await s.say("yes")
        assert "cancelled" in reply
        await s.step(60)
        assert not s.fleet.s.open_tasks()
    asyncio.run(go())


@pytest.mark.parametrize("layout", ["compact", "megahub", "footwear"])
def test_other_layouts_work_unchanged(layout):
    async def go():
        s = sim(layout, delays=True)
        for cmd in s.layout["scenario"]["commands"][:2]:
            await s.say(cmd)
        need = sum(t.needed for t in s.fleet.s.trucks.values())
        assert need > 0
        await run_until(s, lambda: s.fleet.s.kpi["delivered"] == need, limit=1500)
        assert not [e for e in s.fleet.s.timeline if e["title"] == "Solver fallback"], "OR-Tools must do the planning"
    asyncio.run(go())


def test_map_edit_reaches_fleet_and_job_completes():
    async def go():
        s = sim()
        await s.say("Move 4 pallets from shelf C to Truck 1")
        assert s.edit((7, 6), "shelf")["ok"]
        await s.step(2)
        assert not s.fleet.s.grid.drivable((7, 6))
        await run_until(s, lambda: loaded(s, "Truck 1") == 4)
    asyncio.run(go())


@pytest.mark.parametrize("text,want", [
    ("Truck 2 leaves at 16:00", {"action": "depart", "truck": "Truck 2", "departs": "16:00"}),
    ("truck 3 departs at 4 pm", {"action": "depart", "truck": "Truck 3", "departs": "16:00"}),
    ("Truck 1 is due by 3.30pm", {"action": "depart", "truck": "Truck 1", "departs": "15:30"}),
    ("set the departure of truck 2 to 18h15", {"action": "depart", "truck": "Truck 2", "departs": "18:15"}),
    ("Truck 2 is late by 30 minutes", {"action": "delay", "truck": "Truck 2", "delay_minutes": 30}),
    ("Truck 2 leaves in 20 minutes", {"action": "depart", "truck": "Truck 2", "departs_in_minutes": 20}),
    ("the trucks leave in 1.5 hours, truck 3 too", {"action": "depart", "truck": "Truck 3", "departs_in_minutes": 90}),
])
def test_rule_parser_reads_departure_times(text, want):
    from fleetmind.agents.command import parse_rules
    got = parse_rules(text, {"pending": None})[0]
    if want is None:
        assert got["action"] != "depart", got
    else:
        assert got == want


def test_supervisor_sets_when_a_truck_leaves():
    async def go():
        s = sim()
        f = s.fleet.s
        reply = await s.say("Move 4 pallets from shelf A to Truck 2, leaving at 16:00")
        truck = f.find_truck("Truck 2")
        assert truck.departs == "16:00" and truck.departs_tick == f.clock.tick_of("16:00"), reply
        assert truck.needed == 4
        await s.say("Truck 2 departs at 17:30")
        assert truck.departs == "17:30"
        assert next(t for t in f.snapshot()["trucks"] if t["id"] == "Truck 2")["departs"] == "17:30"
        reply = await s.say("Truck 2 leaves at 9:00")           # earlier than now
        assert truck.departs == "17:30" and "already passed" in str(reply)
        await run_until(s, lambda: loaded(s, "Truck 2") == 4)
    asyncio.run(go())


def test_ten_forklifts_share_one_truck_door_without_gridlock():
    """The real site runs 10 forklifts (the industry rule of thumb for 150 m x 70 m). All of them
    loading one truck crowd its two drop squares: the fleet must keep flowing, not lock up."""
    async def go():
        s = sim("footwear", delays=True)
        assert len(s.world.robots) == 10
        await s.say("Move 60 pallets from shelf I to Truck 2")
        await s.say("yes")
        f = s.fleet.s
        alone = 60 * (2 * f.phys.handle_ticks + 2 * f.nav.diameter())     # one forklift, longest trips
        took = await run_until(s, lambda: loaded(s, "Truck 2") == 60, limit=alone)
        assert took < alone / 2, "ten forklifts must at least halve the time of one working alone"
    asyncio.run(go())


def test_free_forklifts_join_when_the_asked_team_would_make_the_truck_late():
    async def go():
        s = sim("footwear")
        f = s.fleet.s
        reply = await s.say("Move 120 pallets from shelf I to Truck 2 with 2 forklifts, leaving at 14:30")
        if "Go ahead" in str(reply):
            reply = await s.say("yes")
        job = next(iter(f.jobs.values()))
        assert job.forklifts is None or job.forklifts > 2, "the team of 2 should have been widened"
        assert "would leave about" in str(reply) and "so I am using" in str(reply)
        s2 = sim("footwear")
        await s2.say("Move 6 pallets from shelf I to Truck 2 with 2 forklifts, leaving at 15:00")
        assert next(iter(s2.fleet.s.jobs.values())).forklifts == 2, "an order that is on time keeps its team"
    asyncio.run(go())


def test_one_sentence_orders_two_trucks_from_several_shelves_with_a_relative_departure():
    async def go():
        s = sim("footwear")
        f = s.fleet.s
        reply = await s.say("move 300 pallets , 150 to truck 2 and 150 to truck 4 , from shelf e,f,g,n,k , the trucks leaves in 1.5 hours")
        if "Go ahead" in str(reply):
            await s.say("yes")
        t2, t4 = f.find_truck("Truck 2"), f.find_truck("Truck 4")
        assert (t2.needed, t4.needed) == (150, 150)
        # the clock starts at 13:30: 15:00 as asked, or the nearest time that works, which was agreed to
        for t in (t2, t4):
            assert t.departs >= "15:00" and t.eta <= t.departs_tick, (t.id, t.departs, t.eta, t.departs_tick)
        by_shelf = {}
        for t in f.tasks.values():
            by_shelf[t.shelf] = by_shelf.get(t.shelf, 0) + 1
        assert by_shelf == {"E": 60, "F": 60, "G": 60, "N": 60, "K": 60}
    asyncio.run(go())


def test_solver_only_gives_a_forklift_what_its_battery_can_finish():
    async def go():
        s = sim("footwear")
        f, planner = s.fleet.s, s.fleet.planner
        low = list(s.world.robots.values())[-3:]
        for r in low:
            r.battery = f.low_battery + 4          # a few pallets' worth above the charge level
        await s.step(2)
        reply = await s.say("Move 200 pallets from shelf e,f,g,n,k to Truck 2, leaving in 5 hours")
        if "Go ahead" in str(reply):
            await s.say("yes")
        await s.step()
        given = {r.id: len(r.queue) for r in f.robots.values()}
        weak, strong = [given[r.id] for r in low], [n for rid, n in given.items() if rid not in {r.id for r in low}]
        assert max(weak) < min(strong) / 2, (weak, strong)
        for r in low:                               # what it was given fits in its battery
            assert f.tasks[f.robots[r.id].queue[-1]].finish - f.tick <= planner.work_ticks_left(f.robots[r.id])
        await run_until(s, lambda: f.kpi["delivered"] >= 60, limit=4000)
        assert not any(w.broken for w in s.world.robots.values()), "a forklift ran flat"
    asyncio.run(go())
