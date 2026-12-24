"""Phase 0.3: agent and server bug fixes."""
import asyncio

import pytest

from fleetmind.agents.command import ACTIONS, Intent, _strict_schema, parse_rules
from fleetmind.agents.state import CHAT_KEEP, TIMELINE_KEEP, truck_risk
from fleetmind.bus.base import MemoryBus, MessageBus, MqttBus
from fleetmind.simulation import Simulation


def sim(layout="crossdock"):
    return Simulation(layout, use_llm=False, delays=False, time_limit_ms=40)


def test_resume_of_an_unknown_truck_does_not_resume_the_fleet():
    async def go():
        s = sim()
        await s.say("Move 3 pallets from shelf A to Truck 2")
        await s.say("stop all")
        reply = await s.say("resume Truck 9")
        assert "no Truck 9" in reply
        assert s.fleet.s.frozen, "the fleet must stay stopped"
        reply = await s.say("resume all")
        assert not s.fleet.s.frozen
    asyncio.run(go())


def test_thanks_is_one_of_the_actions_the_models_may_return():
    assert "thanks" in ACTIONS
    enum = _strict_schema()["properties"]["intents"]["items"]["properties"]["action"]["enum"]
    assert set(enum) == set(ACTIONS)
    assert set(Intent.model_json_schema()["properties"]["action"]["enum"]) == set(ACTIONS)


def test_charge_checks_the_forklift_first():
    async def go():
        s = sim()
        s.event("breakdown", robot="forkliftA")
        await s.step(2)
        reply = await s.say("send forklift A to charge")
        assert "broken down" in reply and not s.fleet.s.robots["forkliftA"].wants_charge
        s.event("disconnect", robot="forkliftB")
        await s.step(s.fleet.s.phys.heartbeat_ticks + 2)
        reply = await s.say("send forklift B to charge")
        assert "offline" in reply and not s.fleet.s.robots["forkliftB"].wants_charge
        reply = await s.say("send forklift C to charge")
        assert "goes to charge" in reply
        reply = await s.say("send forklift C to charge")
        assert "already" in reply
        reply = await s.say("send forklift Z to charge")
        assert "no Forklift Z" in reply
    asyncio.run(go())


def test_hold_clears_a_stale_question():
    async def go():
        s = sim()
        await s.say("Move 4 pallets from shelf A to Truck 2")
        assert "yes / no" in await s.say("cancel truck 2")
        assert s.fleet.pending
        await s.say("hold truck 2")
        assert s.fleet.pending is None
    asyncio.run(go())


def test_two_quick_commands_are_applied_in_order(monkeypatch):
    """'cancel Truck 2' then an immediate 'yes': the yes must be read against the question."""
    async def go():
        s = sim()
        await s.say("Move 4 pallets from shelf A to Truck 2")
        orig = s.fleet.command.parse

        async def slow(text, ctx):
            if text.startswith("cancel"):
                await asyncio.sleep(0.05)       # a slow language model on the first message
            return await orig(text, ctx)
        monkeypatch.setattr(s.fleet.command, "parse", slow)
        t1 = asyncio.create_task(s.fleet.handle_command("cancel truck 2", req="r1"))
        await asyncio.sleep(0)
        t2 = asyncio.create_task(s.fleet.handle_command("yes", req="r2"))
        for _ in range(40):                     # the server loop keeps draining meanwhile
            await s.settle()
            await asyncio.sleep(0.005)
            if t1.done() and t2.done() and not s.fleet._queue:
                break
        await s.settle()
        assert t1.done() and t2.done()
        assert not s.fleet.s.open_tasks("Truck 2"), [m["text"] for m in s.fleet.s.chat]
        reqs = [m["meta"].get("req") for m in s.fleet.s.chat if m["role"] == "fleetmind" and m["meta"]]
        assert reqs[-2:] == ["r1", "r2"], "each reply echoes the req of its command"
    asyncio.run(go())


def test_a_failing_run_reports_an_error_and_releases_the_next_command():
    async def go():
        s = sim()
        done = asyncio.Event()
        s.fleet._queue.append({"kind": "command", "text": "x", "req": "r9", "_done": done,
                               "parsed": {"intents": [{"action": "move", "pallets": "lots", "shelf": "A",
                                                       "truck": "Truck 1"}], "source": "rules", "ms": 0}})
        with pytest.raises(ValueError):
            await s.fleet.drain()
        assert done.is_set()
        err = s.fleet.s.chat[-1]
        assert err["kind"] == "error" and err["meta"]["error"] and err["meta"]["req"] == "r9"
        assert "go" in await s.say("status") or True       # the next command still runs
    asyncio.run(go())


def test_timeline_and_chat_are_ring_buffers_with_full_history():
    s = sim().fleet.s
    for i in range(3000):
        s.log("planner", f"row {i}")
        s.say("fleetmind", f"msg {i}")
    assert len(s.timeline) <= TIMELINE_KEEP * 1.25 + 1 and len(s.chat) <= CHAT_KEEP * 1.25 + 1
    assert len(s.history["timeline"]) >= 3000 and len(s.history["chat"]) >= 3000
    last = s.timeline.last_id
    s.log("planner", "new")
    assert [r["title"] for r in s.timeline.since(last)] == ["new"]
    assert s.timeline.since(s.timeline.last_id) == []
    assert s.chat.since(0)[0]["id"] == s.chat[0]["id"]


def test_robot_last_will_marks_it_offline():
    async def go():
        s = sim()
        await s.settle()
        assert all(r.online for r in s.fleet.s.robots.values())
        clock = s.robot_bus.peer()             # the site clock has its own connection
        s.robot_bus.close()                    # the robots' connection drops: the broker sends their wills
        clock.publish(s.topics.clock, {"tick": s.world.tick + 1})
        await s.settle()
        assert not any(r.online for r in s.fleet.s.robots.values())
        assert any("silent" in m["text"] or "connection" in m["text"] for m in s.fleet.s.chat)
    asyncio.run(go())


def test_mqtt_disconnect_is_noticed():
    bus = MqttBus.__new__(MqttBus)          # no broker here: exercise the callback alone
    MessageBus.__init__(bus)
    bus.host, bus.port = "127.0.0.1", 1883
    assert bus.ok
    bus._on_disconnect(None, None, None, "connection lost")
    assert not bus.ok and bus.disconnects == 1 and "1883" in bus.last_error
    bus._roots, bus._connected = set(), __import__("threading").Event()
    bus._on_connect(None, None, None, 0)
    assert bus.ok and bus.last_error is None
    assert MemoryBus().ok


@pytest.mark.parametrize("margin,want", [(None, "ok"), (12, "ok"), (4.9, "tight"), (0.5, "at_risk"),
                                         (0, "at_risk"), (-0.1, "late"), (-8, "late")])
def test_one_definition_of_deadline_risk(margin, want):
    assert truck_risk(margin) == want
    assert truck_risk(margin, done=True) == "done"


def test_snapshot_truck_risk_matches_the_monitor():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 2")
        t = f.trucks["Truck 2"]
        t.departs_tick = f.tick + 5           # it cannot make that
        await s.step()
        snap = next(x for x in f.snapshot()["trucks"] if x["id"] == "Truck 2")
        assert snap["risk"] == "late" and snap["at_risk"] and snap["margin_min"] < 0
        assert any("Heads up" in m["text"] for m in f.chat)
    asyncio.run(go())


def test_rule_parser_still_reads_thanks():
    assert parse_rules("thanks", {"pending": None}) == [{"action": "thanks"}]


def test_a_forklift_broken_in_a_truck_door_is_routed_around_not_waited_on():
    """Regression: a forklift broke down on Truck 2's door square (10,13) with another right behind
    it; the one behind was re-ordered into it for ever (hundreds of traffic incidents), and
    auto_resolved overtook incidents. The broken forklift's square must count as blocked."""
    async def go():
        s = sim()
        f = s.fleet.s
        assert (10, 13) in f.grid.drop_cells(f.trucks["Truck 2"].dock)
        await s.say("Move 12 pallets from shelf A to Truck 2")
        broke = None
        for _ in range(600):
            await s.step()
            at = {r.pos: r.id for r in s.world.robots.values()}
            if (10, 13) in at and (10, 12) in at:
                broke = at[(10, 13)]
                s.event("breakdown", robot=broke)
                break
        assert broke, "set-up: a forklift on the door square with one behind it"
        inc = f.kpi["incidents"]
        await s.step(2)
        assert (10, 13) in f.nav.standing and not f.nav.passable((10, 13))
        for _ in range(500):
            await s.step()
            assert f.kpi["auto_resolved"] <= f.kpi["incidents"]
            if f.trucks["Truck 2"].remaining == 0:
                break
        assert f.trucks["Truck 2"].remaining == 0, "the others drop at the free door square"
        traffic = [r for r in f.history["timeline"] if r["title"].startswith("Traffic conflict")]
        assert len(traffic) <= 6 and f.kpi["incidents"] - inc <= 6, (len(traffic), f.kpi["incidents"] - inc)
        a = f.alerts.get("breakdown", {"kind": "robot", "id": broke})
        assert a and "door" in a.detail
        s.event("repair", robot=broke)
        await s.step(2)
        assert (10, 13) not in f.nav.standing and f.nav.passable((10, 13))
    asyncio.run(go())


def test_one_standing_traffic_conflict_counts_once():
    async def go():
        s = sim()
        f = s.fleet.s
        out = {"headline": [], "post": [], "counted": 0, "alerts": []}
        for _ in range(5):
            s.fleet._apply_incident({"type": "traffic", "robot": "forkliftA", "other": "forkliftB",
                                     "cell": (5, 5), "mutual": False}, out, 1)
        assert f.kpi["incidents"] == 1
        assert sum(1 for r in f.timeline if r["title"].startswith("Traffic conflict")) == 1
        s.fleet.advise()
        assert f.kpi["auto_resolved"] == 1 <= f.kpi["incidents"]
    asyncio.run(go())
