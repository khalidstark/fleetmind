"""Job 3: deadline moves are played out before they are offered, the forecast is honest about
charging, and the small judgement fixes (orders after the last departure, negative counts,
absurd lateness, autonomy that survives a switch and a restart)."""
import asyncio

import pytest

from fleetmind.agents import whatif
from fleetmind.simulation import Simulation


def run(coro):
    return asyncio.run(coro)


def make(layout="crossdock", **rules):
    s = Simulation(layout, use_llm=False, delays=False, time_limit_ms=30)
    s.fleet.s.rules.update(rules)
    return s


QA_BROWSER = ["Move 8 pallets from shelf A to Truck 1", "Move 9 pallets from shelf B to Truck 2 with 1 forklift",
              "Prioritise Truck 1", "Truck 2 leaves at 13:36"]
QA_THREE = ["Move 8 pallets from shelf A to Truck 1", "Move 8 pallets from shelf H to Truck 3",
            "Move 9 pallets from shelf E to Truck 2", "Prioritise Truck 3", "Truck 2 leaves at 13:38"]


async def until_weighed(s, truck, steps=40):
    for _ in range(steps):
        await s.step()
        ev = s.fleet.advisor._dl.get(truck)
        if ev and ev["verdict"] is not None:
            return ev
    raise AssertionError(f"the moves for {truck} were never weighed")


def offer(s, truck):
    a = s.fleet.s.alerts.get("deadline", {"kind": "truck", "id": truck})
    sg = s.fleet.s.alerts.suggestions.get((a.suggestion if a else None) or "")
    return a, (sg if sg and sg.state == "open" else None)


# ------------------------------------------------------------------ item 1: only moves that help
def test_prioritise_is_not_offered_when_it_adds_no_forklift():
    """QA: with Truck 2 held to 1 forklift, "Prioritise Truck 2" changed nothing (542 against 544)."""
    async def go():
        s = make()
        for c in QA_BROWSER:
            await s.say(c)
            await s.step(2)
        ev = await until_weighed(s, "Truck 2")
        rows = {r["kind"]: r for r in ev["verdict"]["rows"]}
        assert set(rows) == {"nothing", "prioritise", "widen", "both"}, "every move was played out"
        assert not rows["prioritise"]["helps"], "prioritising alone adds no capacity"
        a, sg = offer(s, "Truck 2")
        assert sg is not None and sg.intents != [{"action": "prioritize", "truck": "Truck 2"}]
        assert whatif.kind_of(sg.intents) == ev["verdict"]["best"] and rows[ev["verdict"]["best"]]["helps"]
        msg = next(m["text"] for m in s.fleet.s.chat if (m["meta"] or {}).get("suggestion") == sg.id)
        assert "Truck 2 ready" in msg and "min sooner" in msg
        assert "•" not in msg and "→" not in msg
    run(go())


def test_the_offer_names_the_cost_to_other_trucks():
    async def go():
        s = make()
        for c in QA_THREE:
            await s.say(c)
            await s.step(2)
        await until_weighed(s, "Truck 2")
        a, sg = offer(s, "Truck 2")
        assert sg is not None
        msg = next(m["text"] for m in s.fleet.s.chat if (m["meta"] or {}).get("suggestion") == sg.id)
        assert "Truck 2 ready" in msg and "Truck 3 ready" in msg and "still on time" in msg
    run(go())


def test_when_nothing_helps_it_says_so_without_a_button():
    async def go():
        s = make(deadline_min_gain_min=60.0)              # nothing gets it out an hour sooner
        for c in QA_THREE:
            await s.say(c)
            await s.step(2)
        ev = await until_weighed(s, "Truck 2")
        assert ev["verdict"]["best"] is None
        a, sg = offer(s, "Truck 2")
        assert sg is None
        msg = [m for m in s.fleet.s.chat if (m["meta"] or {}).get("alert") == a.id][-1]
        assert "I checked prioritising it" in msg["text"] and msg["text"].endswith("Can its departure move?")
        assert not (msg["meta"] or {}).get("actions"), "no button for a move that does not help"
        assert "Prioritise Truck 2" not in s.fleet.s.chips
    run(go())


def test_the_comparison_is_a_decision_with_real_options():
    async def go():
        s = make()
        for c in QA_BROWSER:
            await s.say(c)
            await s.step(2)
        await until_weighed(s, "Truck 2")
        row = next(x for x in reversed(list(s.fleet.s.timeline))
                   if x["title"] == "Played out the deadline moves")
        opts = row["thought"]["options"]
        labels = [o["label"] for o in opts]
        assert labels[0] == "Do nothing" and "Prioritise Truck 2" in labels and "Add a forklift to Truck 2" in labels
        assert sum(1 for o in opts if o["chosen"]) == 1
        assert all(o["why_not"] for o in opts if not o["chosen"])
        assert all("Truck 2" in o["result"] for o in opts)
    run(go())


@pytest.mark.parametrize("level", ["notify", "auto"])
def test_notify_and_auto_never_make_a_move_that_does_not_help(level):
    async def go():
        s = make(deadline_min_gain_min=60.0)
        f = s.fleet.s
        f.autonomy["deadline"] = level
        for c in QA_THREE:
            await s.say(c)
            await s.step(2)
        before = {t.id: t.rank for t in f.trucks.values()}
        await until_weighed(s, "Truck 2")
        await s.step(5)
        assert {t.id: t.rank for t in f.trucks.values()} == before
        assert not [x for x in f.timeline if x["title"].startswith("Acted")]
    run(go())


def test_an_accepted_move_is_checked_again_and_dropped_if_it_no_longer_helps():
    async def go():
        s = make()
        f = s.fleet.s
        for c in QA_BROWSER:
            await s.say(c)
            await s.step(2)
        await until_weighed(s, "Truck 2")
        a, sg = offer(s, "Truck 2")
        assert sg is not None
        f.rules["deadline_min_gain_min"] = 60.0            # things changed: it no longer clearly helps
        teams = {j.id: j.forklifts for j in f.jobs.values()}
        ranks = {t.id: t.rank for t in f.trucks.values()}
        assert f.alerts.take(sg.id, True)
        s.fleet.enqueue({"kind": "suggestion", "intents": [dict(i, _pre=True) for i in sg.intents],
                         "suggestion": sg.id, "alert": sg.alert})
        await s.step(2)
        assert {j.id: j.forklifts for j in f.jobs.values()} == teams
        assert {t.id: t.rank for t in f.trucks.values()} == ranks
        reply = [m["text"] for m in f.chat if m["role"] == "fleetmind"][-1]
        assert "I checked again before acting" in reply and "left the plan as it is" in reply
        assert any(x["title"] == "The move no longer helps" for x in f.timeline)
    run(go())


def test_an_accepted_move_that_still_helps_is_made():
    async def go():
        s = make()
        f = s.fleet.s
        for c in QA_BROWSER:
            await s.say(c)
            await s.step(2)
        await until_weighed(s, "Truck 2")
        a, sg = offer(s, "Truck 2")
        assert f.alerts.take(sg.id, True)
        s.fleet.enqueue({"kind": "suggestion", "intents": [dict(i, _pre=True) for i in sg.intents],
                         "suggestion": sg.id, "alert": sg.alert})
        await s.step(2)
        assert any(x["title"] == "Checked the move again" for x in f.timeline)
        job = next(j for j in f.jobs.values() if j.truck == "Truck 2")
        assert job.forklifts != 1 or f.trucks["Truck 2"].pinned
    run(go())


def test_whatif_changes_nothing_and_stays_within_its_time_budget():
    async def go():
        s = make()
        f = s.fleet.s
        for c in QA_THREE:
            await s.say(c)
            await s.step(2)
        snap = ({t.id: (t.rank, t.pinned, t.hold, t.eta) for t in f.trucks.values()},
                {j.id: j.forklifts for j in f.jobs.values()},
                {r.id: list(r.queue) for r in f.robots.values()},
                {t.id: (t.status, t.robot, t.finish) for t in f.tasks.values()})
        for kind in ("nothing", "prioritise", "widen", "both"):
            whatif.trial(s.fleet, "Truck 2", kind, f.rules["whatif_ms"])
        after = ({t.id: (t.rank, t.pinned, t.hold, t.eta) for t in f.trucks.values()},
                 {j.id: j.forklifts for j in f.jobs.values()},
                 {r.id: list(r.queue) for r in f.robots.values()},
                 {t.id: (t.status, t.robot, t.finish) for t in f.tasks.values()})
        assert after == snap
        await s.step(60)
        st = s.fleet.advisor.stats()
        assert st["whatif_runs"] >= 2
        assert st["whatif_ms_p95"] < 4 * f.rules["whatif_ms"] + 40, st
    run(go())


# ------------------------------------------------------------------ the forecast and charging
async def one_low_forklift():
    s = make("compact")
    f = s.fleet.s
    s.event("breakdown", robot="forkliftB")
    s.event("drain", robot="forkliftA", level=round(f.low_battery + 2.5, 1))
    await s.step(2)
    for c in ("Move 8 pallets from shelf A to Truck 1", "Move 8 pallets from shelf F to Truck 2"):
        await s.say(c)
        q = s.fleet.s.chat[-1]["text"]
        assert "has to charge first" in q and q.endswith("Go ahead? (yes / no)") and "min after" not in q, q
        await s.say("yes")
    return s


def test_a_forklift_too_low_for_one_more_pallet_goes_to_charge_instead_of_idling():
    """Preview: the last forklift on Compact stood idle just above the charge level for ever."""
    async def go():
        s = await one_low_forklift()
        f = s.fleet.s
        a = f.robots["forkliftA"]
        for _ in range(600):
            await s.step()
            if a.wants_charge or a.status == "charging":
                break
        assert a.wants_charge or a.status == "charging"
        assert any(x["title"] in ("Sent to charge early", "Low battery") or "charge" in x["title"].lower()
                   for x in f.timeline)
    run(go())


def test_a_late_forecast_that_waits_for_a_charge_says_so_instead_of_hundreds_of_minutes():
    """Preview: "about 8 hours late". It is real (a full charge takes a shift), so say why."""
    async def go():
        s = await one_low_forklift()
        f = s.fleet.s
        for t in (f.trucks["Truck 1"], f.trucks["Truck 2"]):
            t.departs_tick = f.tick + 1200             # agreeing moved the departures past the charge: they are brought forward again
        await s.step(20)
        late = [a for a in f.alerts.alerts.values() if a.rule == "deadline" and a.state != "resolved"]
        assert late
        for a in late:
            assert "has to charge first" in a.title and "min late" not in a.title, a.title
        assert all(s.fleet.planner.charge_wait.get(t) for t in ("Truck 1", "Truck 2"))
    run(go())


def test_a_forklift_already_charging_is_not_counted_as_working():
    async def go():
        s = await one_low_forklift()
        f = s.fleet.s
        p = s.fleet.planner
        a = f.robots["forkliftA"]
        a.wants_charge = True
        ahead = p.forecast()
        full = (100 - a.battery) / f.phys.charge_per_tick
        assert min(ahead.values()) >= full, "nothing is loaded before the only forklift is charged"
    run(go())


def test_no_working_forklift_gives_no_number():
    async def go():
        s = make("compact")
        f = s.fleet.s
        await s.say("Move 4 pallets from shelf A to Truck 1")
        for rid in f.robots:
            s.event("breakdown", robot=rid)
        await s.step(3)
        ahead = s.fleet.planner.forecast()
        assert "Truck 1" not in ahead and "Truck 1" in s.fleet.planner.unknown
    run(go())


# ------------------------------------------------------------------ item 2: small judgement fixes
def test_a_negative_pallet_count_is_never_read_as_positive():
    from fleetmind.agents.command import _pallets
    assert _pallets("move -5 pallets from shelf a to truck 1") == -5
    assert _pallets("move minus 5 pallets") == -5
    assert _pallets("move 5-6 pallets") == 6, "a range is not a negative number"
    assert _pallets("move 5 pallets") == 5

    async def go():
        s = make()
        f = s.fleet.s
        await s.say("Move -5 pallets from shelf A to Truck 1")
        assert not f.tasks and f.trucks["Truck 1"].needed == 0
        reply = f.chat[-1]["text"]
        assert "above zero" in reply and "-5 is not" in reply and reply.endswith("How many pallets should I move?")
        await s.say("5")                                   # the answer completes the same order
        assert f.trucks["Truck 1"].needed == 5
    run(go())


@pytest.mark.parametrize("text,asks", [("Truck 2 is late by 5000 minutes", "confirm"),
                                       ("Truck 2 is late by -30 minutes", "clarify")])
def test_an_absurd_lateness_is_asked_about(text, asks):
    async def go():
        s = make()
        f = s.fleet.s
        await s.say("Move 4 pallets from shelf A to Truck 2")
        before = f.trucks["Truck 2"].departs_tick
        await s.say(text)
        assert f.trucks["Truck 2"].departs_tick == before and not f.trucks["Truck 2"].late
        assert s.fleet.pending and s.fleet.pending["kind"] == asks
        reply = f.chat[-1]["text"]
        assert ("more than 8 hours" in reply) if asks == "confirm" else ("does not make sense" in reply)
        if asks == "confirm":
            await s.say("yes")
            assert f.trucks["Truck 2"].departs_tick > before and f.trucks["Truck 2"].late
    run(go())


def test_orders_after_every_departure_has_passed_do_not_ask_each_time():
    async def go():
        s = make()
        f = s.fleet.s
        last = max(t.departs_tick for t in f.trucks.values())
        f.tick = last + 10                                 # every departure is behind us
        await s.say("Move 4 pallets from shelf A to Truck 1")
        reply = lambda: next(m["text"] for m in reversed(f.chat) if m["text"].startswith("Understood"))
        assert f.trucks["Truck 1"].needed == 4 and s.fleet.pending is None
        assert "has passed" in reply()
        await s.say("Move 3 pallets from shelf B to Truck 1")
        assert f.trucks["Truck 1"].needed == 7 and s.fleet.pending is None
        assert "has passed" not in reply(), "said once, not on every order"
        assert not any("Go ahead?" in m["text"] for m in f.chat)
        await s.say("Move 3 pallets from shelf B to Truck 2")
        assert f.trucks["Truck 2"].needed == 3 and s.fleet.pending is None
    run(go())


# ------------------------------------------------------------------ autonomy kept across a switch and a restart
def test_autonomy_survives_a_warehouse_switch_and_a_restart(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETMIND_LOCAL_DIR", str(tmp_path))
    monkeypatch.setenv("FLEETMIND_BUS", "memory")
    from fleetmind.server.app import Runtime
    rt = Runtime()
    rt.sim.fleet.set_autonomy("deadline", "notify")
    rt.sim.fleet.set_autonomy("charging", "auto")
    assert (tmp_path / "settings.json").exists() and (tmp_path / ".gitignore").read_text().strip() == "*"
    rt.start("compact")                                       # a warehouse switch
    assert rt.sim.fleet.s.autonomy == {"deadline": "notify", "charging": "auto"}
    rt.sim.close()
    again = Runtime()                                         # a restart
    assert again.sim.fleet.s.autonomy == {"deadline": "notify", "charging": "auto"}
    again.sim.close()


@pytest.mark.parametrize("content", ["{not json", "", "[1, 2]", '{"autonomy": {"deadline": "yolo", "x": "auto"}}',
                                     '{"autonomy": "auto"}'])
def test_a_damaged_settings_file_gives_the_defaults_and_is_repaired(tmp_path, monkeypatch, content):
    monkeypatch.setenv("FLEETMIND_LOCAL_DIR", str(tmp_path))
    monkeypatch.setenv("FLEETMIND_BUS", "memory")
    (tmp_path / "settings.json").write_text(content, encoding="utf-8")
    from fleetmind.server.app import Runtime
    rt = Runtime()
    assert rt.sim.fleet.s.autonomy == {"deadline": "suggest", "charging": "suggest"}
    rt.sim.fleet.set_autonomy("deadline", "auto")
    import json
    assert json.loads((tmp_path / "settings.json").read_text(encoding="utf-8"))["autonomy"]["deadline"] == "auto"
    rt.sim.close()


def test_the_simulator_used_by_tests_never_touches_the_settings_file(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETMIND_LOCAL_DIR", str(tmp_path))
    s = make()
    s.fleet.set_autonomy("all", "auto")
    assert not (tmp_path / "settings.json").exists()


def test_an_open_offer_that_still_helps_a_little_is_not_withdrawn_on_the_next_check():
    async def go():
        s = make()
        f = s.fleet.s
        for c in QA_BROWSER:
            await s.say(c)
            await s.step(2)
        ev = await until_weighed(s, "Truck 2")
        a, sg = offer(s, "Truck 2")
        f.rules["deadline_gain_min"] = 30.0                # on the next check it gains less than asked
        ev["tick"] -= 10 ** 4                              # time to weigh again
        ev = await until_weighed(s, "Truck 2")
        assert sg.state == "open"
        assert not [m for m in f.chat if "Can its departure move?" in m["text"]]
        f.rules["deadline_min_gain_min"] = 60.0            # now it does not get it out sooner at all
        ev["tick"] -= 10 ** 4
        await until_weighed(s, "Truck 2")
        assert sg.state == "expired"
        assert [m for m in f.chat if "Can its departure move?" in m["text"]]
    run(go())
