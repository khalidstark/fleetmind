"""Phase 1-2: the alert model, every alert rule, suggestions, autonomy levels and the forecast."""
import asyncio

import pytest

from fleetmind.agents.alerts import DEFAULT_RULES, AlertManager, rules_for
from fleetmind.simulation import Simulation


def sim(layout="crossdock", delays=False, **rules):
    s = Simulation(layout, use_llm=False, delays=delays, time_limit_ms=40)
    s.fleet.s.rules.update(rules)
    return s


def ent(rid="forkliftA"):
    return {"kind": "robot", "id": rid}


def alerts_of(s, rule, state=None):
    return [a for a in s.fleet.s.alerts.alerts.values() if a.rule == rule and (state is None or a.state == state)]


# ------------------------------------------------------------------ the alert model
def test_alert_lifecycle_raise_dedup_ack_escalate_resolve():
    f = sim().fleet.s
    am = f.alerts
    a, new = am.raise_("battery", ent(), "Forklift A battery at 24%", severity="warning", incidents=1)
    assert new and a.state == "raised" and a.id == "AL-1"
    b, new = am.raise_("battery", ent(), "Forklift A battery at 23%", severity="warning", incidents=1)
    assert not new and b is a and a.count == 2 and a.title.endswith("23%"), "dedup by (rule, entity)"
    other, new = am.raise_("battery", ent("forkliftB"), "Forklift B battery at 20%")
    assert new and other.id != a.id
    assert am.unacked() == 2
    assert am.ack(a.id) and a.state == "acked" and a.acked_by == "supervisor"
    assert not am.ack(a.id), "acking twice does nothing"
    assert am.unacked() == 1
    # an unacknowledged warning becomes critical after escalate_min
    f.tick += round(DEFAULT_RULES["escalate_min"] * 60 / f.phys.tick_s) + 1
    up = am.tick()
    assert other in up and other.severity == "critical" and other.escalated
    assert a.severity == "warning", "an acknowledged alert does not escalate"
    # it got worse after the ack: back to raised
    am.raise_("battery", ent(), "Forklift A battery at 5%", severity="critical")
    assert a.state == "raised" and a.severity == "critical"
    # the condition clears: auto-resolve, and the incident counts as really cleared
    before = f.kpi["auto_resolved"]
    am.sync("battery", {})
    assert a.state == "resolved" and a.resolved_by == "auto" and a.resolved_tick == f.tick
    assert f.kpi["auto_resolved"] == before + 2, "two low-battery incidents were folded into the alert"
    assert other.state == "resolved"
    rows = [r for r in f.timeline if (r.get("meta") or {}).get("alert") == a.id]
    assert [r["title"].split(":")[0] for r in rows] == ["Alert", "Alert acknowledged", "Alert worse", "Alert resolved"]


def test_cooldown_reopens_and_manual_resolve_mutes_until_cleared():
    f = sim().fleet.s
    am = f.alerts
    spec = {("robot", "forkliftA"): {"entity": ent(), "title": "A stalled", "severity": "warning"}}
    a = am.sync("stalled", spec)[0]
    am.sync("stalled", {})
    assert a.state == "resolved"
    f.tick += 2
    again = am.sync("stalled", spec)
    assert not again and a.state == "raised" and a.count == 2, "inside the cool-down the same alert reopens"
    f.tick += am.cooldown("stalled") + 5
    am.sync("stalled", {})
    f.tick += am.cooldown("stalled") + 5
    fresh = am.sync("stalled", spec)
    assert fresh and fresh[0].id != a.id, "after the cool-down a new alert is raised"
    b = fresh[0]
    assert am.resolve(b.id, "supervisor") and b.resolved_by == "supervisor"
    assert am.sync("stalled", spec) == [] and am.get("stalled", ent()) is None, "muted while the condition holds"
    am.sync("stalled", {})
    f.tick += am.cooldown("stalled") + 5
    assert am.sync("stalled", spec), "once it cleared it may alert again"
    assert f.kpi["auto_resolved"] == 0, "alerts without incidents do not count"


def test_visible_list_keeps_recently_resolved_alerts_only():
    f = sim().fleet.s
    am = f.alerts
    a, _ = am.raise_("breakdown", ent(), "A broke down", severity="critical")
    am.resolve(a.id)
    assert [x["id"] for x in am.visible()] == [a.id] and am.visible()[0]["state"] == "resolved"
    f.tick += round(DEFAULT_RULES["resolved_visible_s"] / f.phys.tick_s) + 2
    assert am.visible() == [] and am.history()[0]["id"] == a.id


def test_rules_come_from_defaults_layout_and_environment():
    r = rules_for({"alert_rules": {"stall_ticks": 12, "cooldown_min": {"battery": 9}}},
                  env={"FLEETMIND_RULE_ESCALATE_MIN": "7", "FLEETMIND_RULES": '{"near_miss_count": 4}'})
    assert r["stall_ticks"] == 12 and r["escalate_min"] == 7.0 and r["near_miss_count"] == 4
    assert r["cooldown_min"]["battery"] == 9 and r["cooldown_min"]["default"] == DEFAULT_RULES["cooldown_min"]["default"]
    assert rules_for({}, env={})["stall_ticks"] == DEFAULT_RULES["stall_ticks"]


def test_alert_view_has_the_contract_fields():
    f = sim().fleet.s
    a, _ = f.alerts.raise_("battery", ent(), "Forklift A battery at 24%", "detail", "warning", "monitor")
    f.alerts.suggest(a, "Send Forklift A to charge", "Send it?", "Send to charge", [{"action": "charge", "robot": "A"}],
                     "charging")
    v = f.snapshot()["alerts"][0]
    for k in ("id", "rule", "severity", "source", "entity", "title", "detail", "first_seen", "last_seen", "count",
              "state", "acked_by", "resolved_at", "escalated", "suggestion"):
        assert k in v, k
    assert set(v["suggestion"]) >= {"id", "label", "text", "accept", "state"}
    snap = f.snapshot()
    assert snap["alerts_unacked"] == 1 and snap["kpi"]["alerts_open"] == 1
    assert snap["suggestions"][0]["id"] == v["suggestion"]["id"]
    assert snap["autonomy"] == {"deadline": "suggest", "charging": "suggest"}


# ------------------------------------------------------------------ the rules, in the running system
def test_breakdown_and_offline_alerts_resolve_when_the_forklift_is_back():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 6 pallets from shelf B to Truck 2")
        await s.step(8)
        s.event("breakdown", robot="forkliftA")
        await s.step(2)
        (bd,) = alerts_of(s, "breakdown")
        assert bd.severity == "critical" and bd.state == "raised" and bd.entity["id"] == "forkliftA"
        chat = [m for m in f.chat if (m["meta"] or {}).get("alert") == bd.id]
        assert chat and "broken down" in chat[0]["text"], "the incident reply carries the alert id"
        s.event("disconnect", robot="forkliftB")
        await s.step(f.phys.heartbeat_ticks + 2)
        (off,) = alerts_of(s, "offline")
        assert off.severity == "warning"
        await s.step(f.phys.heartbeat_ticks * 2)
        assert off.severity == "critical", "silent for two heartbeats: critical"
        before = f.kpi["auto_resolved"]
        s.event("repair", robot="forkliftA")
        s.event("reconnect", robot="forkliftB")
        await s.step(3)
        assert bd.state == "resolved" and off.state == "resolved"
        assert f.kpi["auto_resolved"] >= before + 2
    asyncio.run(go())


def test_a_sensed_blockage_asks_for_the_spot_to_be_checked_and_clears():
    async def go():
        s = sim(aisle_blocked_min=1.0)
        f = s.fleet.s
        await s.say("Move 5 pallets from shelf C to Truck 1")
        await s.step(3)
        res = s.event("block_route")
        cell = tuple(res["cell"])
        for _ in range(120):
            await s.step()
            if cell in f.known_obstacles:
                break
        (a,) = alerts_of(s, "aisle_blocked")
        assert a.severity == "warning" and a.incidents == 1 and a.entity.get("cell")
        assert a.suggestion is None, "no question straight away"
        await s.step(round(60 / f.phys.tick_s) + 2)
        sg = f.alerts.suggestions[a.suggestion]
        assert sg.intents == [{"action": "clear_obstacle", "cells": [list(cell)]}], "only the sensed square"
        assert "Reopen" not in sg.label and "Reopen" not in sg.accept
        msg = next(m for m in f.chat if (m["meta"] or {}).get("suggestion") == sg.id)
        assert f"Is it clear?" in msg["text"] and f"({cell[0]},{cell[1]})" in msg["text"]
        assert "look before answering" in msg["text"]
        s.event("clear_obstacles")
        await s.step(2)
        assert a.state == "resolved" and sg.state == "expired"
        assert f.kpi["auto_resolved"] >= 1
    asyncio.run(go())


def test_battery_tiers_and_mid_route_prediction():
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 2")
        await s.step(3)
        s.event("drain", robot="forkliftB", level=round(f.low_battery + 2, 1))   # under the warning tier
        await s.step(2)
        (a,) = alerts_of(s, "battery")
        assert a.severity == "warning" and a.suggestion
        sg = f.alerts.suggestions[a.suggestion]
        assert sg.family == "charging" and sg.intents == [{"action": "charge", "robot": "Forklift B"}]
        # predicted to run low before its queue is done
        r = f.robots["forkliftC"]
        s.event("drain", robot="forkliftC", level=round(f.low_battery + 0.05, 2))
        await s.step(1)
        if r.queue and not r.wants_charge:
            assert alerts_of(s, "battery_route"), "work left x drain per step goes below the floor"
        # critical when nearly empty, info once it is being handled
        s.event("drain", robot="forkliftA", level=5)
        await s.step(2)
        (c,) = alerts_of(s, "battery") and [x for x in alerts_of(s, "battery") if x.entity["id"] == "forkliftA"]
        assert c.severity == "critical"
    asyncio.run(go())


def test_stalled_forklift_offers_to_reassign_its_pallets():
    async def go():
        s = sim(stall_ticks=10)
        f = s.fleet.s
        await s.say("Move 8 pallets from shelf A to Truck 2")
        await s.step(2)
        r = next(x for x in f.robots.values() if x.queue and len(x.remaining_cells()) > 2)
        r.last_progress_tick = f.tick - 50              # as if it made no progress for 50 steps
        f.tick += 1                                      # (the next step, before its next report)
        s.fleet.advise()
        a = f.alerts.get("stalled", {"kind": "robot", "id": r.id})
        assert a and r.stalled and f.snapshot()["robots"][list(f.robots).index(r.id)]["stalled"]
        sg = f.alerts.suggestions[a.suggestion]
        assert sg.intents == [{"action": "release", "robot": r.name}]
        await s.step(2)
        assert a.state == "resolved", "it moved again"
    asyncio.run(go())


def test_near_miss_rule():
    async def go():
        s = sim()
        f = s.fleet.s
        adv = s.fleet.advisor
        adv.note_head_on((5, 5), ["forkliftA", "forkliftB"])
        await s.step()
        assert not alerts_of(s, "near_miss")
        adv.note_head_on((5, 5), ["forkliftA", "forkliftB"])
        await s.step()
        (a,) = alerts_of(s, "near_miss")
        assert a.severity == "warning" and "A and B" in a.detail
        await s.step(round(DEFAULT_RULES["near_miss_window_min"] * 60 / f.phys.tick_s) + 2)
        assert a.state == "resolved"
    asyncio.run(go())


@pytest.mark.parametrize("spare,risk,severity", [(3, "tight", "info"), (0.5, "at_risk", "warning"),
                                                  (-4, "late", "critical")])
def test_deadline_risk_is_graded_from_the_forecast(spare, risk, severity):
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 2")
        await s.say("Move 4 pallets from shelf H to Truck 3")
        t = f.trucks["Truck 3"]
        s.fleet.advisor.forecast()
        assert t.forecast_eta is not None
        t.departs_tick = t.forecast_eta + round(spare * 60 / f.phys.tick_s)
        for _ in range(4):                                  # the moves are played out one per advisor step
            s.fleet.advisor.dirty, s.fleet.advisor.last_tick = False, -1
            s.fleet.advisor.last_forecast = f.tick          # keep this forecast for the check
            s.fleet.advise()
        assert t.risk == risk
        snap = next(x for x in f.snapshot()["trucks"] if x["id"] == "Truck 3")
        assert snap["risk"] == risk and snap["forecast_eta"] and snap["margin_min"] == pytest.approx(spare, abs=0.2)
        (a,) = alerts_of(s, "deadline")
        assert a.severity == severity and a.entity == {"kind": "truck", "id": "Truck 3", "dock": t.dock,
                                                       "cell": a.entity["cell"]}
        if severity == "info":
            assert a.suggestion is None
        else:
            sg = f.alerts.suggestions[a.suggestion]
            assert sg.intents == [{"action": "prioritize", "truck": "Truck 3"}] and sg.family == "deadline"
            msg = next(m for m in f.chat if (m["meta"] or {}).get("suggestion") == sg.id)
            assert msg["text"].startswith("Heads up: Truck 3") and msg["text"].endswith("Prioritise it?")
    asyncio.run(go())


def test_forecast_warns_about_a_backlog_the_planner_has_not_assigned():
    """Bug 0.3-5: the truck's planned ETA is None while pallets wait unassigned; the forecast still knows."""
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 2")
        t = f.trucks["Truck 2"]
        t.eta = None
        for x in f.tasks.values():
            x.finish = None
        s.fleet.advisor.forecast()
        assert t.forecast_eta is not None and f.update_risk(t) in ("ok", "tight", "at_risk", "late")
        assert t.margin_min is not None
    asyncio.run(go())


def test_backlog_and_unreachable_rules():
    async def go():
        s = sim(backlog_wait_min=0.5)
        f = s.fleet.s
        await s.say("Move 8 pallets from shelf A to Truck 2 with 1 forklift")
        await s.step(round(60 / f.phys.tick_s))
        (a,) = alerts_of(s, "backlog")
        assert a.entity["id"] == "Truck 2" and "free" in a.detail
        sg = f.alerts.suggestions[a.suggestion]
        assert sg.intents == [{"action": "widen", "truck": "Truck 2", "forklifts": 1}]
        task = next(x for x in f.tasks.values() if x.status in ("pending", "assigned"))
        task.unreachable = True
        s.fleet.advisor.last_tick = -1
        s.fleet.advise()
        (u,) = alerts_of(s, "unreachable")
        assert u.title == f"Shelf {task.shelf} can't be reached"
    asyncio.run(go())


def test_llm_fallback_is_reported_once(monkeypatch):
    async def go():
        monkeypatch.setenv("MODEL_API_KEY", "test-key")
        monkeypatch.setenv("FLEETMIND_PROVIDER", "muse")
        s = Simulation("crossdock", delays=False, time_limit_ms=40)
        assert s.fleet.command.mode == "muse"

        async def boom(text, ctx):
            raise RuntimeError("Meta Model API returned 503")
        monkeypatch.setattr(s.fleet.command, "_parse_muse", boom)
        await s.say("status")
        await s.say("status")
        (a,) = alerts_of(s, "llm_fallback")
        assert a.severity == "info" and a.count == 1
        s.fleet.advise()
        assert s.fleet.s.health["llm"] == "Muse Spark" and s.fleet.s.health["llm_fallback"] is True
    asyncio.run(go())


def test_broker_down_is_a_critical_alert():
    async def go():
        s = sim()
        f = s.fleet.s
        s.fleet_bus.ok, s.fleet_bus.last_error = False, "disconnected from 127.0.0.1:1883"
        s.fleet.advise()
        (a,) = alerts_of(s, "bus_down")
        assert a.severity == "critical" and f.health["bus_ok"] is False
        assert "broker is not answering" in f.chat[-1]["text"]
        s.fleet_bus.ok = True
        s.fleet.advise()
        assert a.state == "resolved" and "back" in f.chat[-1]["text"]
    asyncio.run(go())


def test_congestion_rule_from_planned_routes(monkeypatch):
    async def go():
        s = sim()
        f = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 2")
        aisle = s.layout["aisles"][0]
        cells = [tuple(c) for c in aisle["cells"]]
        monkeypatch.setattr(s.fleet.planner, "timeline_of", lambda r: ([r.pos] + cells, False))
        for r in f.robots.values():
            r.order_cells = r.order_cells or [r.pos, r.pos]
        s.fleet.advisor.congestion_rule()
        (a,) = alerts_of(s, "congestion")
        assert a.entity["id"] == aisle["name"] and a.severity == "info" and "A, B and C" in a.detail
    asyncio.run(go())


def test_anomalies_slow_forklift_and_sensor_stops():
    async def go():
        s = sim()
        f = s.fleet.s
        for q in f.robots.values():                      # the fleet moves at its usual pace...
            q.pace_n, q.pace_long, q.pace_short = 100, 1.0, 1.0
        r = f.robots["forkliftB"]
        r.pace_short = 1.4                               # ...but B takes 40% longer per square
        r.stops = [f.tick] * 5
        s.fleet.advisor.anomaly_rules()
        (slow,) = alerts_of(s, "slow_forklift")
        assert slow.title == "Forklift B is 40% slower than usual" and slow.severity == "info"
        (stops,) = alerts_of(s, "sensor_stops")
        assert stops.title.startswith("Forklift B: 5 sensor stops") and stops.severity == "warning"
        r.pace_short = 1.0
        s.fleet.advisor.anomaly_rules()
        assert slow.state == "resolved"
    asyncio.run(go())


def test_monitor_samples_pace_and_sensor_stops():
    async def go():
        s = Simulation("crossdock", use_llm=False, delays=True, time_limit_ms=40)
        await s.say("Move 6 pallets from shelf A to Truck 2")
        await s.step(120)
        assert any(r.pace_n > 10 and r.pace_long > 0 for r in s.fleet.s.robots.values())
    asyncio.run(go())


# ------------------------------------------------------------------ suggestions and autonomy
@pytest.fixture
def runtime(monkeypatch):
    monkeypatch.setenv("FLEETMIND_BUS", "memory")
    monkeypatch.setenv("FLEETMIND_LLM", "off")
    from fleetmind.server.app import Runtime
    rt = Runtime()
    yield rt
    rt.sim.close()


def _battery_suggestion(s):
    f = s.fleet.s
    s.event("drain", robot="forkliftB", level=round(f.low_battery + 2, 1))
    return f


def test_accepting_a_suggestion_runs_its_intents_without_the_language_model(runtime, monkeypatch):
    async def go():
        s = runtime.sim
        f = _battery_suggestion(s)
        await s.step(2)
        sg = next(x for x in f.alerts.suggestions.values() if x.state == "open")

        async def no_llm(text, ctx):
            raise AssertionError("accepting a suggestion must not parse text")
        monkeypatch.setattr(s.fleet.command, "parse", no_llm)
        res = runtime.act({"type": "suggestion", "id": sg.id, "accept": True, "req": "r5"})
        assert res["ok"] and res["suggestion"]["state"] == "accepted"
        await s.settle()
        assert f.robots["forkliftB"].wants_charge
        reply = f.chat[-1]
        assert reply["meta"]["req"] == "r5" and "goes to charge" in reply["text"]
        assert f.alerts.alerts[sg.alert].state == "acked"
        again = runtime.act({"type": "suggestion", "id": sg.id, "accept": True})
        assert not again["ok"] and "already accepted" in again["error"]
        assert not runtime.act({"type": "suggestion", "id": "SG-999", "accept": True})["ok"]
    asyncio.run(go())


def test_ignoring_a_suggestion_keeps_the_alert_and_offers_no_more(runtime):
    async def go():
        s = runtime.sim
        f = _battery_suggestion(s)
        await s.step(2)
        sg = next(x for x in f.alerts.suggestions.values() if x.state == "open")
        res = runtime.act({"type": "suggestion", "id": sg.id, "accept": False})
        assert res["ok"] and sg.state == "ignored"
        await s.step(5)
        assert not f.robots["forkliftB"].wants_charge
        a = f.alerts.alerts[sg.alert]
        assert a.state == "acked" and a.suggestion == sg.id and not f.alerts.open_suggestions()
    asyncio.run(go())


@pytest.mark.parametrize("level", ["notify", "auto"])
def test_autonomy_levels_act_on_their_own(runtime, level):
    async def go():
        s = runtime.sim
        f = s.fleet.s
        res = runtime.act({"type": "autonomy", "rule": "charging", "level": level})
        assert res["ok"] and res["autonomy"] == {"deadline": "suggest", "charging": level}
        _battery_suggestion(s)
        await s.step(3)
        assert f.robots["forkliftB"].wants_charge, "FleetMind sent it to charge by itself"
        sg = next(iter(f.alerts.suggestions.values()))
        assert sg.state == "accepted" and sg.by == "fleetmind"
        told = [m for m in f.chat if "so I sent it to charge" in m["text"]]
        assert bool(told) == (level == "notify")
        assert any(r["agent"] == "advisor" and r["title"].startswith("Acted") for r in f.timeline)
    asyncio.run(go())


def test_autonomy_message_is_validated(runtime):
    assert not runtime.act({"type": "autonomy", "rule": "charging", "level": "yolo"})["ok"]
    assert not runtime.act({"type": "autonomy", "rule": "lunch", "level": "auto"})["ok"]
    res = runtime.act({"type": "autonomy", "rule": "all", "level": "notify"})
    assert res["ok"] and res["autonomy"] == {"deadline": "notify", "charging": "notify"}


def test_alert_ack_and_resolve_messages(runtime):
    f = runtime.sim.fleet.s
    a, _ = f.alerts.raise_("stalled", ent(), "A stalled")
    res = runtime.act({"type": "alert", "action": "ack", "id": a.id})
    assert res["ok"] and res["alert"]["state"] == "acked"
    assert not runtime.act({"type": "alert", "action": "ack", "id": a.id})["ok"]
    res = runtime.act({"type": "alert", "action": "resolve", "id": a.id})
    assert res["ok"] and res["alert"]["state"] == "resolved" and res["alert"]["resolved_by"] == "supervisor"
    assert not runtime.act({"type": "alert", "action": "ack", "id": "AL-404"})["ok"]
    assert not runtime.act({"type": "alert", "action": "explode", "id": a.id})["ok"]


def test_state_payload_carries_the_new_fields(runtime):
    out = runtime.payload_for({"timeline": 0, "chat": 0, "msg": 0, "init": False})
    fl = out["fleet"]
    for k in ("alerts", "alerts_unacked", "suggestions", "autonomy", "chips", "stage", "health"):
        assert k in fl, k
    assert {"stalled", "eta_drop", "route_len", "job"} <= set(fl["robots"][0])
    assert {"forecast_eta", "margin_min", "risk"} <= set(fl["trucks"][0])
    assert "alerts_open" in fl["kpi"]


def test_advisor_stays_cheap_on_the_biggest_site():
    async def go():
        s = sim("footwear", delays=True)
        reply = await s.say("move 300 pallets , 150 to truck 2 and 150 to truck 4 , from shelf e,f,g,n,k , "
                            "the trucks leaves in 1.5 hours")
        if "Go ahead" in reply:
            await s.say("yes")
        await s.step(150)
        st = s.fleet.advisor.stats()
        print("advisor on footwear, 300 pallets:", st)
        assert st["runs"] >= 140
        assert st["ms_p95"] < 60 and st["forecast_ms_p95"] < 60, st
    asyncio.run(go())


# ------------------------------------------------------------------ a person's closure is theirs
@pytest.mark.parametrize("level", ["suggest", "notify", "auto"])
def test_an_aisle_a_person_closed_is_never_pushed_open(level):
    """Preview finding: "Reopen Aisle 5" was offered 4 min after a supervisor closed it for oil on the floor."""
    async def go():
        s = sim(aisle_closed_ask_min=20.0)
        f = s.fleet.s
        for fam in f.autonomy:
            f.autonomy[fam] = level
        aisle = f.layout["aisles"][0]["name"]
        await s.say("Move 4 pallets from shelf A to Truck 1")
        await s.say(f"{aisle} is blocked, oil on the floor")
        assert aisle in s.fleet.closed_aisles
        await s.step(round(19 * 60 / f.phys.tick_s))      # 19 min: well past the sensor question time
        (a,) = [x for x in alerts_of(s, "aisle_blocked") if x.entity.get("id") == aisle]
        assert a.severity == "info" and a.suggestion is None and not a.escalated
        assert a.title == f"{aisle} closed for 19 min" and "blocked" not in a.title
        assert not [m for m in f.chat if m["role"] == "fleetmind" and "closed for" in m["text"]]
        assert aisle in s.fleet.closed_aisles and not any("clear" in c and aisle in c for c in f.chips)
        await s.step(round(2 * 60 / f.phys.tick_s))       # past 20 min: asked once, keeping it closed first
        asks = [m for m in f.chat if m["role"] == "fleetmind" and "Is it still closed?" in m["text"]]
        assert len(asks) == 1 and asks[0]["text"].startswith(f"{aisle} has been closed for")
        acts = asks[0]["meta"]["actions"]
        assert [x["label"] for x in acts] == ["Still closed", "It's clear now"]
        assert all(x["kind"] != "suggestion" for x in acts), "both are plain answers, none a recommended move"
        assert aisle in s.fleet.closed_aisles, "never reopened on its own"
        await s.say(acts[0]["text"])                       # "Still closed": asked again only much later
        assert aisle in s.fleet.closed_aisles
        assert "stays closed" in f.chat[-1]["text"]
        await s.step(round(5 * 60 / f.phys.tick_s))
        assert len([m for m in f.chat if "Is it still closed?" in m["text"]]) == 1
    asyncio.run(go())


@pytest.mark.parametrize("level", ["notify", "auto"])
def test_a_sensed_blockage_is_never_reopened_without_a_person(level):
    async def go():
        s = sim(aisle_blocked_min=1.0)
        f = s.fleet.s
        for fam in f.autonomy:
            f.autonomy[fam] = level
        await s.say("Move 5 pallets from shelf C to Truck 1")
        await s.step(3)
        cell = tuple(s.event("block_route")["cell"])
        for _ in range(120):
            await s.step()
            if cell in f.known_obstacles:
                break
        await s.step(round(4 * 60 / f.phys.tick_s))
        (a,) = alerts_of(s, "aisle_blocked")
        sg = f.alerts.suggestions[a.suggestion]
        assert sg.state == "open" and cell in f.known_obstacles, "still waiting for a person to check"
        # even a family set to act on its own does not take a reopening
        a.suggestion = None
        sg.state = "expired"
        s.fleet.advisor._act_or_suggest(a, "deadline", "x", "x?", "x", sg.intents, "done")
        assert cell in f.known_obstacles and f.alerts.suggestions[a.suggestion].state == "open"
    asyncio.run(go())
