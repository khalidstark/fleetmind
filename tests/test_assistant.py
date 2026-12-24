"""Phase 2.4: assistant behaviours - chips, stage, reply actions, why, undo, choices, summaries, digest."""
import asyncio

import pytest

from fleetmind.agents.command import ACTIONS, Intent, _strict_schema, parse_rules
from fleetmind.simulation import Simulation

CTX = {"pending": None}


def sim(layout="crossdock", **rules):
    s = Simulation(layout, use_llm=False, delays=False, time_limit_ms=40)
    s.fleet.s.rules.update(rules)
    return s


def replies(f, since=0):
    return [m for m in f.chat.since(since) if m["role"] == "fleetmind"]


# ------------------------------------------------------------------ new intents in the rules parser
@pytest.mark.parametrize("text,want", [
    ("why?", {"action": "why"}),
    ("why did you do that", {"action": "why"}),
    ("Why is Truck 2 late?", {"action": "why", "truck": "Truck 2"}),
    ("why is forklift B waiting", {"action": "why", "robot": "Forklift B"}),
    ("explain decision 12", {"action": "why", "run": 12}),
    ("only suggest from now on", {"action": "set_autonomy", "rule": "all", "level": "suggest"}),
    ("ask me first before charging", {"action": "set_autonomy", "rule": "charging", "level": "suggest"}),
    ("handle charging yourself", {"action": "set_autonomy", "rule": "charging", "level": "notify"}),
    ("handle late trucks on your own", {"action": "set_autonomy", "rule": "deadline", "level": "notify"}),
    ("do the charging quietly", {"action": "set_autonomy", "rule": "charging", "level": "auto"}),
    ("add a forklift to truck 3", {"action": "widen", "truck": "Truck 3", "forklifts": 1}),
    ("put 2 more forklifts on truck 1", {"action": "widen", "truck": "Truck 1", "forklifts": 2}),
    ("use everyone for truck 2", {"action": "widen", "truck": "Truck 2", "forklifts": 99}),
    ("reassign forklift B's pallets", {"action": "release", "robot": "Forklift B"}),
    ("undo", {"action": "undo"}),
    ("undo that", {"action": "undo"}),
    ("thanks", {"action": "thanks"}),
])
def test_rule_parser_new_intents(text, want):
    assert parse_rules(text, CTX) == [want]


@pytest.mark.parametrize("text,action", [
    ("add 3 pallets from shelf A to truck 1", "move"),
    ("send forklift B to charge", "charge"),
    ("Move 6 pallets from shelf A to Truck 2 with 2 forklifts", "move"),
    ("when will truck 2 be ready?", "eta"),
])
def test_new_intents_do_not_steal_old_ones(text, action):
    assert parse_rules(text, CTX)[0]["action"] == action


def test_model_schemas_know_every_new_intent():
    for a in ("why", "set_autonomy", "widen", "release", "undo", "thanks"):
        assert a in ACTIONS
    props = _strict_schema()["properties"]["intents"]["items"]["properties"]
    assert {"rule", "level", "run"} <= set(props) and set(props) == set(Intent.model_fields)
    assert Intent(action="set_autonomy", rule="charging", level="auto").level == "auto"


def test_ambiguous_aisle_message_offers_buttons():
    got = parse_rules("aisle 2 was blocked but looks open", CTX)[0]
    assert [c["text"] for c in got["choices"]] == ["Aisle 2 is blocked", "Aisle 2 is clear"]


# ------------------------------------------------------------------ chat meta: req, run, actions, choices
def test_reply_carries_run_req_and_actions_and_why_explains_it():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.fleet.handle_command("Move 6 pallets from shelf A to Truck 2", req="r1")
        await s.settle()
        rep = replies(f)[-1]
        assert rep["meta"]["req"] == "r1" and isinstance(rep["meta"]["run"], int)
        labels = [a["label"] for a in rep["meta"]["actions"]]
        assert labels[0] == "Undo" and "Why?" in labels
        why = await s.say("why?")
        assert 'you asked "move 6 pallets from shelf a to truck 2"' in why.lower()
        assert "planner" in why and "pallets between" in why
        assert "Truck 2:" in await s.say("why is truck 2 late?")
        assert "Forklift A is" in await s.say("why is forklift A waiting?")
    asyncio.run(go())


def test_why_about_a_given_run_from_the_button():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 4 pallets from shelf A to Truck 2")
        run1 = replies(f)[-1]["meta"]["run"]
        await s.say("prioritise truck 1")
        await s.fleet.handle_command("why?", about_run=run1)
        await s.settle()
        assert "move 4 pallets" in replies(f)[-1]["text"].lower()
    asyncio.run(go())


def test_undo_takes_back_the_last_change():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 4 pallets from shelf A to Truck 2")
        await s.say("Move 3 pallets from shelf H to Truck 3")
        t3 = f.trucks["Truck 3"]
        assert "Truck 3 is now first" in await s.say("prioritise truck 3")
        assert t3.pinned
        reply = await s.say("undo")
        assert reply.startswith("Undone: the priority change for Truck 3") and not t3.pinned
        reply = await s.say("undo")
        assert "Undone: the order of 3 pallets" in reply and t3.needed == 0
        assert not [t for t in f.tasks.values() if t.truck == "Truck 3" and t.status not in ("cancelled",)]
        await s.say("hold truck 2")
        await s.say("undo")
        assert not f.trucks["Truck 2"].hold
        await s.say("undo")
        assert "nothing to undo" in await s.say("undo")
    asyncio.run(go())


def test_clarification_offers_clickable_choices():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("move 3 pallets to truck 1")
        q = replies(f)[-1]
        assert q["kind"] == "question"
        assert q["meta"]["choices"][0] == {"label": "Shelf A", "text": "Move 3 pallets from shelf A to Truck 1"}
        reply = await s.say(q["meta"]["choices"][1]["text"])        # the supervisor clicks "Shelf B"
        assert "3 pallets from shelf B to Truck 1" in reply
        await s.say("move 2 pallets from shelf C")
        assert [c["label"] for c in replies(f)[-1]["meta"]["choices"]] == list(f.trucks_by_priority()[i].id
                                                                               for i in range(len(f.trucks)))
        await s.say("prioritise")
        assert replies(f)[-1]["meta"]["choices"]
        await s.say("aisle 2 was blocked but looks open")
        assert len(replies(f)[-1]["meta"]["choices"]) == 2
    asyncio.run(go())


def test_confirm_questions_are_marked():
    async def go():
        s = sim()
        await s.say("Move 4 pallets from shelf A to Truck 2")
        await s.say("cancel truck 2")
        assert replies(s.fleet.s)[-1]["kind"] == "confirm"
    asyncio.run(go())


# ------------------------------------------------------------------ assistant intents
def test_widen_and_release_and_set_autonomy_by_chat():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 8 pallets from shelf A to Truck 2 with 1 forklift")
        job = next(iter(f.jobs.values()))
        assert job.forklifts == 1
        reply = await s.say("add a forklift to truck 2")
        assert "now uses 2 forklifts" in reply and job.forklifts == 2
        reply = await s.say("add a forklift to truck 2")
        assert "every free forklift" in reply and job.forklifts is None
        assert "can already use every free forklift" in await s.say("add a forklift to truck 2")
        await s.step(3)
        r = next(x for x in f.robots.values() if len(x.queue) > 1)
        reply = await s.say(f"reassign {r.name}'s pallets")
        assert "go to the other forklifts" in reply
        reply = await s.say("handle charging yourself")
        assert "tell you what I did" in reply and f.autonomy["charging"] == "notify"
        await s.say("only suggest from now on")
        assert f.autonomy == {"deadline": "suggest", "charging": "suggest"}
    asyncio.run(go())


# ------------------------------------------------------------------ chips and stage
def test_chips_follow_the_situation():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.step()
        assert any(c.startswith("Move 6 pallets") for c in f.chips) and 2 <= len(f.chips) <= 4
        await s.say("Move 6 pallets from shelf A to Truck 2")
        await s.say("Move 4 pallets from shelf H to Truck 3")
        s.event("drain", robot="forkliftC", level=round(f.low_battery + 2, 1))
        t3 = f.trucks["Truck 3"]
        t3.departs_tick = f.tick + 10
        await s.step(2)
        assert "Prioritise Truck 3" in f.chips
        assert "Send Forklift C to charge" in f.chips
        assert all(parse_rules(c, CTX)[0]["action"] != "unknown" for c in f.chips), "every chip is a real command"
    asyncio.run(go())


def test_stage_follows_the_command_pipeline(monkeypatch):
    async def go():
        s = sim()
        f = s.fleet.s
        seen = []
        orig = s.fleet.command.parse

        async def watch(text, ctx):
            seen.append(dict(f.stage))
            return await orig(text, ctx)
        monkeypatch.setattr(s.fleet.command, "parse", watch)
        await s.fleet.handle_command("Move 4 pallets from shelf A to Truck 2", req="r7")
        seen.append(dict(f.stage))
        await s.fleet.drain()
        seen.append(dict(f.stage or {}))
        assert [x.get("stage") for x in seen] == ["understanding", "planning", "sending"]
        assert all(x["req"] == "r7" for x in seen)
        s.fleet._stage_until = 1           # the short hold is over
        s.fleet.advise()
        assert f.stage is None
        await s.say("status")
        assert f.stage is None, "a reply with no orders ends the stage at once"
    asyncio.run(go())


# ------------------------------------------------------------------ summaries, nudge, digest
def test_shift_summary_every_n_minutes_and_when_all_trucks_are_loaded():
    async def go():
        s = sim(summary_every_min=2.0)
        f = s.fleet.s
        await s.say("Move 4 pallets from shelf A to Truck 2")
        for _ in range(900):
            await s.step()
            if f.trucks["Truck 2"].remaining == 0:
                break
        await s.step()
        sums = [m for m in f.chat if m["kind"] == "summary"]
        assert sums, "a summary every 2 sim-minutes while pallets move"
        assert sums[-1]["text"].startswith("Shift complete:") and "forklifts busy" in sums[-1]["text"]
        assert "Truck 2 is done" in sums[-1]["text"]
    asyncio.run(go())


def test_idle_fleet_nudge_when_work_waits():
    async def go():
        s = sim(idle_window_min=1.0, nudge_every_min=1.0)
        f = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 2")
        await s.say("hold truck 2")
        await s.step(round(90 / f.phys.tick_s))
        nudges = [m for m in f.chat if m["kind"] == "nudge"]
        assert nudges and "Truck 2 is on hold" in nudges[0]["text"]
        assert nudges[0]["meta"]["actions"][0]["text"] == "resume Truck 2"
    asyncio.run(go())


def test_digest_while_you_were_away():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 4 pallets from shelf A to Truck 2")
        since = f.tick
        s.event("breakdown", robot="forkliftA")
        for _ in range(900):
            await s.step()
            if f.trucks["Truck 2"].remaining == 0:
                break
        d = s.fleet.advisor.digest(since)
        assert d["ok"] and d["text"].startswith(("In the last", "Nothing new"))
        assert "4 pallets loaded" in d["text"] and "Truck 2 fully loaded" in d["text"]
        assert "need" in d["text"] and any("broke down" in a["title"] for a in d["alerts"])
        assert any(i["kind"] == "alert" for i in d["items"])
        quiet = s.fleet.advisor.digest(f.tick)
        assert quiet["text"].startswith("Nothing new")
    asyncio.run(go())
