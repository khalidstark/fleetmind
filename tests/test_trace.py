"""Thought steps (CONTRACT.md "Thought steps") and the Logs window (CONTRACT.md "Logs window")."""
import asyncio
import json
import re

import pytest

from fleetmind.agents.trace import AGENTS, KINDS, SAY_MAX
from fleetmind.simulation import Simulation

BANNED = re.compile(r"\u2022|\u00b7|\u25cf|->|=>|<-|\u2192|\u2190")


def sim(layout="crossdock"):
    return Simulation(layout, use_llm=False, delays=False, time_limit_ms=40)


def rows_of(f, run):
    return [r for r in f.history["timeline"] if r["run"] == run]


def check_chain(f, run, first=None):
    """One readable chain: steps link agent to agent, the last row holds the outcome, wording is plain."""
    rows = rows_of(f, run)
    steps = [r["thought"] for r in rows if r.get("thought")]
    assert steps, f"run {run} has no steps"
    for a, b in zip(steps, steps[1:]):
        assert a["to"] == b["from"], (a, b)
    assert steps[-1]["to"] is None
    for t in steps:
        assert t["from"] in AGENTS and t["kind"] in KINDS
        assert t["say"] and len(t["say"]) <= SAY_MAX + 1 and t["say"][-1] in ".?!\u2026", t["say"]
        for text in [t["say"], t["why"] or ""] + [o["label"] + (o["result"] or "") + (o["why_not"] or "")
                                                   for o in t.get("options", [])]:
            assert not BANNED.search(text), text
        assert len(t.get("facts", [])) <= 3
        assert set(t) >= {"from", "to", "kind", "say", "why", "ms"}
    out = (rows[-1].get("meta") or {}).get("outcome")
    assert out and out["level"] in ("good", "info", "warn") and out["text"] and out["total_ms"] > 0, rows[-1]
    assert not BANNED.search(out["text"])
    if first:
        assert steps[0]["from"] == first[0] and steps[0]["kind"] == first[1], steps[0]
    return steps, out


def last_run(f):
    return max(r["run"] for r in f.history["timeline"] if r["run"] is not None and r.get("thought"))


# ------------------------------------------------------------------ chat order, clarification, confirm
def test_chat_order_chain_from_understanding_to_the_report():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 2")
        steps, out = check_chain(f, 1, ("command", "understand"))
        assert steps[0]["say"] == "You asked to move 6 pallets from shelf A to Truck 2."
        assert steps[0]["why"] == "Read by the rule parser." and steps[0]["ms"] is not None
        kinds = [(t["from"], t["kind"]) for t in steps]
        assert kinds[:3] == [("command", "understand"), ("orchestrator", "decide"), ("planner", "compare")]
        assert ("orchestrator", "act") in kinds and kinds[-1] == ("reporter", "report")
        act = next(t for t in steps if t["kind"] == "act")
        assert act["ms"] is not None and act["facts"] and act["facts"][0]["value"].endswith("squares")
        assert out["text"].startswith("Truck 2 ready at ")
    asyncio.run(go())


def test_the_outcome_also_says_what_changed_as_data():
    """The page shows the change ("4 min later") and keeps the clock time live, so it needs both apart."""
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 2 with 2 forklifts")
        _, out = check_chain(f, 1)
        first = out["trucks"][0]
        assert first["id"] == "Truck 2" and first["min"] is None and f"ready at {first['eta']}" in first["text"]
        await s.step(30)
        t = f.trucks["Truck 2"]
        ready = f.clock.at(t.forecast_eta if t.forecast_eta is not None else t.eta)
        s.event("breakdown", robot=next(r.id for r in f.robots.values() if r.queue))
        await s.step(4)
        out = next(r["meta"]["outcome"] for r in reversed(f.history["timeline"])
                   if "out of action" in ((r.get("meta") or {}).get("outcome") or {}).get("text", ""))
        move = out["trucks"][0]
        assert out["lead"].endswith("is out of action.") and isinstance(move["min"], int)
        assert move["was"] == ready and move["needed"] == 6, "counted from what Trucks showed before the breakdown"
        assert out["text"] == " ".join([out["lead"]] + [t["text"] for t in out["trucks"]])
    asyncio.run(go())


def test_clarification_chain_waits_for_the_answer():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("move 3 pallets to truck 1")
        steps, out = check_chain(f, 1)
        assert [t["kind"] for t in steps] == ["understand", "decide", "report"]
        assert "which shelf" in steps[1]["say"] and out["text"].startswith("Waiting for your answer")
        await s.say("cancel truck 1")                    # nothing to cancel: a plain reply, no plan
        await s.say("Move 4 pallets from shelf A to Truck 2")
        await s.say("cancel truck 2")
        steps, out = check_chain(f, last_run(f))
        assert steps[1]["say"].startswith("Cancel the remaining") and "Waiting" in out["text"]
        await s.say("yes")
        steps, out = check_chain(f, last_run(f))
        assert steps[0]["say"] == "You said yes." and steps[1]["say"] == "Cancelled 4 pallets for Truck 2."
        assert "Truck 2" in out["text"]
    asyncio.run(go())


def test_team_size_alternatives_are_the_forecasts_really_compared():
    async def go():
        s = sim()
        f = s.fleet.s
        t2 = f.trucks["Truck 2"]
        t2.departs_tick = f.tick + 200
        await s.say("Move 6 pallets from shelf A to Truck 2 with 1 forklift")
        steps, _ = check_chain(f, 1)
        job = next(t for t in steps if t["say"].startswith("New job"))
        opts = job["options"]
        assert [o["chosen"] for o in opts] == [False, True]
        assert opts[0]["label"] == "1 forklift, as asked" and opts[0]["result"].endswith("min late")
        assert opts[0]["why_not"] == "Truck 2 would leave late"
    asyncio.run(go())


# ------------------------------------------------------------------ planner honesty
def test_planner_options_only_when_two_solvers_really_ran(monkeypatch):
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 2")
        cmp_ = next(r for r in rows_of(f, 1) if (r.get("thought") or {}).get("kind") == "compare")
        plan = cmp_["data"]["plan"]
        t = cmp_["thought"]
        assert t["ms"] == plan["ms"], "the measured planning time"
        assert len(t["options"]) == 2 and sum(o["chosen"] for o in t["options"]) == 1
        chosen = next(o for o in t["options"] if o["chosen"])
        assert chosen["label"] == plan["solver"]
        assert all(re.match(r"cost [\d,]+ in [\d.]+ ms$", o["result"]) for o in t["options"])
        facts = dict((x["label"], x["value"]) for x in t["facts"])
        assert facts["Possible plans"].startswith("about ")
        # one solver only: no alternatives are shown
        monkeypatch.setenv("FLEETMIND_SOLVER", "fleetmind")
        await s.say("Move 2 pallets from shelf H to Truck 3")
        t = next(r["thought"] for r in rows_of(f, 2) if (r.get("thought") or {}).get("kind") == "compare")
        assert "options" not in t and t["say"].startswith("FleetMind LNS planned")
    asyncio.run(go())


# ------------------------------------------------------------------ incidents
def test_blocked_aisle_is_one_chain_with_its_alert_and_follow_up_reroutes():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 8 pallets from shelf A to Truck 2")
        await s.step(3)
        runs_before = s.fleet._runs
        s.event("block_route")
        for _ in range(80):
            await s.step()
            if any(r["title"].startswith("Obstacle detected") for r in f.history["timeline"]):
                break
        await s.step(10)
        run = next(r["run"] for r in f.history["timeline"] if r["title"].startswith("Obstacle detected"))
        steps, out = check_chain(f, run, ("monitor", "notice"))
        assert "'s sensor found" in steps[0]["say"] and steps[0]["why"].startswith("It saw the square ahead")
        assert steps[1]["from"] == "orchestrator" and steps[1]["to"] == "planner"
        alert = [r for r in f.history["timeline"] if (r.get("data") or {}).get("rule") == "aisle_blocked"]
        assert alert and alert[0]["run"] == run, "the alert row carries the run that raised it"
        incident_runs = {r["run"] for r in f.history["timeline"] if r["run"] and r["run"] > runs_before
                         and r["level"] != "routine" and not r["title"].startswith("Route to")}
        assert incident_runs == {run}, f"one blocked aisle is one chain, not {sorted(incident_runs)}"
        assert " go round." in out["text"] or " goes round." in out["text"] or "No forklift" in out["text"]
    asyncio.run(go())


def test_breakdown_offline_back_online_and_low_battery_chains():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 8 pallets from shelf A to Truck 2")
        await s.step(3)
        s.event("breakdown", robot="forkliftC")
        await s.step(3)
        steps, out = check_chain(f, last_run(f), ("monitor", "notice"))
        assert steps[0]["say"].startswith("Forklift C broke down at") and steps[0]["why"].startswith("It reported:")
        assert out["text"].startswith("Forklift C is out of action.") and out["level"] == "warn"
        s.event("drain", robot="forkliftA", level=round(f.low_battery - 1, 1))
        await s.step(3)
        steps, out = check_chain(f, last_run(f), ("monitor", "notice"))
        assert "battery" in steps[0]["say"] and steps[1]["say"].startswith("Send it to charge")
        assert out["text"].startswith("Forklift A goes to charge.")
        s.event("disconnect", robot="forkliftB")
        await s.step(30)
        off = next(r["run"] for r in f.history["timeline"] if r["title"] == "Forklift B went silent")
        steps, out = check_chain(f, off, ("monitor", "notice"))
        assert steps[0]["why"].startswith("No report came for") and out["text"].startswith("Forklift B is offline.")
        s.event("reconnect", robot="forkliftB")
        await s.step(4)
        on = next(r["run"] for r in f.history["timeline"] if r["title"] == "Forklift B is back online")
        steps, out = check_chain(f, on, ("monitor", "notice"))
        assert "repeat the last stop or go" in steps[1]["say"] and out["text"].startswith("Forklift B works again.")
    asyncio.run(go())


def test_traffic_conflict_chain_and_a_standing_conflict_stays_one_run():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 8 pallets from shelf A to Truck 2")
        await s.step(3)
        a, b = f.robots["forkliftA"], f.robots["forkliftB"]
        a.blocked_cell, a.blocked_ticks = b.pos, 6
        inc = {"type": "traffic", "robot": a.id, "other": b.id, "cell": b.pos, "mutual": False}
        s.fleet.enqueue({"kind": "incident", "incidents": [dict(inc)]})
        await s.fleet.drain()
        run = last_run(f)
        steps, _ = check_chain(f, run, ("monitor", "notice"))
        assert steps[0]["say"] == f"Forklift A is waiting for Forklift B at {f.place(b.pos)}."
        assert steps[1]["say"] == "Find Forklift A another way round."
        for _ in range(3):                                # the same hold-up reported again
            s.fleet.enqueue({"kind": "incident", "incidents": [dict(inc)]})
            await s.fleet.drain()
        assert s.fleet._runs == run, "repeats join the first run"
        check_chain(f, run)
    asyncio.run(go())


# ------------------------------------------------------------------ advisor, suggestions, autonomy
def test_accepted_suggestion_and_autonomous_move_chains():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 2")
        s.event("drain", robot="forkliftB", level=round(f.low_battery + 2, 1))
        await s.step(2)
        sg = f.alerts.suggestions[f.alerts.open_suggestions()[0]["id"]]
        f.alerts.take(sg.id, True)
        s.fleet.enqueue({"kind": "suggestion", "intents": [dict(i, _pre=True) for i in sg.intents],
                         "suggestion": sg.id, "alert": sg.alert})
        await s.step(1)
        steps, _ = check_chain(f, last_run(f), ("command", "understand"))
        assert steps[0]["say"] == f"You accepted my suggestion: {sg.label}."
        assert steps[1]["say"] == "Forklift B goes to charge."
        # notify: the advisor notices and acts, and says why it was allowed to
        await s.say("handle charging yourself")
        s.event("drain", robot="forkliftC", level=round(f.low_battery + 2, 1))
        await s.step(3)
        steps, out = check_chain(f, last_run(f), ("advisor", "notice"))
        assert steps[1]["from"] == "advisor" and steps[1]["say"].startswith("I did it myself: Send Forklift C to charge")
        assert steps[1]["why"] == "You set charging moves to act and tell you."
    asyncio.run(go())


# ------------------------------------------------------------------ supervisor changes
def test_priority_departure_and_undo_chains():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 2")
        await s.say("Move 4 pallets from shelf H to Truck 3")
        await s.say("prioritise truck 3")
        steps, out = check_chain(f, last_run(f))
        assert steps[1]["say"] == "Truck 3 goes first." and "Truck 3" in out["text"].split(".")[0]
        await s.say("Truck 3 leaves at 15:30")
        steps, _ = check_chain(f, last_run(f))
        assert steps[0]["say"] == "You asked to have Truck 3 leave at 15:30."
        assert steps[1]["say"] == "Truck 3 now leaves at 15:30."
        await s.say("undo")
        steps, _ = check_chain(f, last_run(f))
        assert steps[1]["say"].startswith("Undid the new departure of Truck 3") and steps[1]["why"].startswith("It was decision")
    asyncio.run(go())


def test_departure_row_carries_its_run():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 4 pallets from shelf A to Truck 2, it leaves at 15:00")
        dep = [r for r in f.history["timeline"] if r["title"] == "Departure set"]
        assert dep and all(r["run"] == 1 for r in dep)
    asyncio.run(go())


# ------------------------------------------------------------------ cost
def test_payload_stays_small_and_chains_cost_little():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 8 pallets from shelf A to Truck 2")
        rows = rows_of(f, 1)
        extra = sum(len(json.dumps(r["thought"])) for r in rows if r.get("thought"))
        assert extra < 3000, extra
        assert all(len(json.dumps(r.get("thought") or {})) < 900 for r in rows)
    asyncio.run(go())


# ------------------------------------------------------------------ Logs window
def test_every_row_has_wall_clock_at_with_milliseconds():
    async def go():
        s = sim()
        await s.say("Move 4 pallets from shelf A to Truck 2")
        for r in s.fleet.s.history["timeline"]:
            assert re.match(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d$", r["at"]), r["at"]
    asyncio.run(go())


def test_model_reply_is_logged_exactly_and_a_timeout_falls_back(monkeypatch):
    async def go():
        s = sim()
        f = s.fleet.s
        cmd = s.fleet.command
        reply = {"intents": [{"action": "prioritize", "truck": "Truck 3", "pallets": None}]}

        async def fake(text, ctx):
            cmd._reply = ("claude-opus-5-5", reply)
            return [{"action": "prioritize", "truck": "Truck 3"}]
        monkeypatch.setattr(cmd, "mode", "claude")
        monkeypatch.setattr(cmd, "model", "claude-opus-5-5")
        monkeypatch.setattr(cmd, "_parse_llm", fake)
        await s.say("put truck 3 first please")
        row = next(r for r in f.history["timeline"] if r["title"] == "Understood instruction")
        m = row["data"]["model"]
        assert m["name"] == "claude-opus-5-5" and m["reply"] == reply and isinstance(m["ms"], int)
        assert row["thought"]["why"] == "Read by Claude (claude-opus-5-5)."

        async def slow(text, ctx):
            raise asyncio.TimeoutError()
        monkeypatch.setattr(cmd, "_parse_llm", slow)
        await s.say("prioritise truck 2")
        warn = [r for r in f.history["timeline"] if r["title"] == "LLM unavailable, using rule parser"]
        assert warn and warn[-1]["detail"].startswith("TimeoutError: no answer within")
        row = [r for r in f.history["timeline"] if r["title"] == "Understood instruction"][-1]
        assert "model" not in row["data"] and "built-in rules read it" in row["thought"]["why"]
    asyncio.run(go())


@pytest.fixture
def runtime(monkeypatch):
    monkeypatch.setenv("FLEETMIND_BUS", "memory")
    monkeypatch.setenv("FLEETMIND_LLM", "off")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test-0123456789-SECRET")
    monkeypatch.setenv("MODEL_API_KEY", "muse-key-abcdef-SECRET")
    monkeypatch.setenv("FLEETMIND_MQTT_PASSWORD", "hunter2-mqtt-SECRET")
    from fleetmind.server import app as app_module
    from fleetmind.server.app import Runtime
    rt = Runtime()
    monkeypatch.setattr(app_module, "runtime", rt)
    yield rt
    rt.sim.close()


def test_api_log_has_every_row_by_id_and_no_secret_ever_appears(runtime):
    async def go():
        from fleetmind.server.app import api_log
        s = runtime.sim
        f = s.fleet.s
        await s.fleet.handle_command("Move 4 pallets from shelf A to Truck 2", req="r1")
        await s.fleet.drain()
        # a failure message that carries a key must not leak it
        f.log("command", "LLM unavailable, using rule parser",
              "AuthenticationError: invalid x-api-key sk-ant-test-0123456789-SECRET", "warn",
              data={"echo": "Bearer muse-key-abcdef-SECRET"})
        f.say("fleetmind", "connection to broker with hunter2-mqtt-SECRET failed", "error")
        for _ in range(1100):                               # enough rows to wrap the page's ring buffer
            f.log("planner", "Route to Forklift A", "filler", "routine")
        body = json.loads((await api_log()).body)
        ids = [r["id"] for r in body["decisions"]]
        assert ids == list(range(1, f._row_seq + 1)), "every row since the session started, no gaps"
        assert len(f.timeline) < len(ids)
        cur = {"timeline": 0, "chat": 0, "msg": 0}
        payload = json.dumps(runtime.payload_for(cur))
        everything = json.dumps(body) + payload
        for secret in ("sk-ant-test-0123456789-SECRET", "muse-key-abcdef-SECRET", "hunter2-mqtt-SECRET"):
            assert secret not in everything
        assert "[hidden]" in everything
        live = runtime.payload_for(cur)["timeline"]
        assert live == [] or live[0]["id"] > ids[-1]
    asyncio.run(go())


def test_failures_reach_the_timeline(runtime):
    async def go():
        s = runtime.sim
        f = s.fleet.s

        def broken():
            raise RuntimeError("pump broke")
        runtime.sim.pump = broken
        task = asyncio.get_running_loop().create_task(runtime.loop())
        await asyncio.sleep(0.15)
        task.cancel()
        errs = [r for r in f.history["timeline"] if r["title"] == "Runtime error in the main loop"]
        assert len(errs) == 1 and errs[0]["detail"] == "RuntimeError: pump broke", "logged once, not every 12 ms"
        bus = s.fleet.bus
        bus.ok, bus.last_error = False, "disconnected from broker (test)"
        s.fleet.advise()
        bus.ok = True
        s.fleet.advise()
        titles = [r["title"] for r in f.history["timeline"]]
        assert "Message bus disconnected" in titles and "Message bus connected again" in titles
        down = next(r for r in f.history["timeline"] if r["title"] == "Message bus disconnected")
        assert down["detail"] == "disconnected from broker (test)" and down["level"] == "warn"
    asyncio.run(go())
