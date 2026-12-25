"""Regression tests for the faults found when the merged build was tested as a whole."""
import asyncio
import json
import re

import pytest

from fleetmind.simulation import Simulation


def run(coro):
    return asyncio.run(coro)


def make(layout="crossdock", **kw):
    return Simulation(layout, use_llm=False, delays=False, time_limit_ms=30, **kw)


def test_auto_resolved_never_exceeds_incidents_when_an_alert_comes_back():
    async def go():
        s = make()
        rid = next(iter(s.world.robots))
        for _ in range(4):                        # inside the cool-down the same alert is reopened
            s.event("breakdown", robot=rid)
            await s.step(2)
            s.event("repair", robot=rid)
            await s.step(2)
            k = s.fleet.s.kpi
            assert k["auto_resolved"] <= k["incidents"]
        assert (k["incidents"], k["auto_resolved"]) == (4, 4)
    run(go())


@pytest.mark.parametrize("how", ["cancel", "undo"])
def test_a_truck_never_shows_more_loaded_than_ordered_after_a_cancel(how):
    async def go():
        s = make()
        st = s.fleet.s
        await s.say("Move 4 pallets from shelf A to Truck 1")
        for _ in range(200):
            await s.step()
            carrying = [r.id for r in st.robots.values() if r.load]
            if carrying:
                break
        s.event("breakdown", robot=carrying[0])   # its pallet goes back to the pool, but stays on its fork
        await s.step(3)
        if how == "cancel":
            await s.say("cancel Truck 1")
            await s.say("yes")
        else:
            await s.say("undo")
        s.event("repair", robot=carrying[0])
        for _ in range(200):
            await s.step()
            assert st.trucks["Truck 1"].loaded <= st.trucks["Truck 1"].needed
        assert not st.open_tasks()
        assert st.trucks["Truck 1"].remaining == 0
    run(go())


def test_a_forklift_that_missed_the_resume_while_offline_drives_again():
    async def go():
        s = make()
        rid = list(s.world.robots)[1]
        await s.say("Move 6 pallets from shelf A to Truck 1")
        await s.step(4)
        await s.say("stop all")
        await s.step(2)
        s.event("disconnect", robot=rid)
        await s.step(5)
        await s.say("resume all")
        await s.step(2)
        s.event("reconnect", robot=rid)
        await s.step(3)
        assert not s.world.robots[rid].paused
        assert s.fleet.s.robots[rid].usable
    run(go())


def test_a_forklift_that_missed_the_stop_while_offline_stops_when_it_is_back():
    async def go():
        s = make()
        rid = list(s.world.robots)[1]
        await s.say("Move 6 pallets from shelf A to Truck 1")
        await s.step(4)
        s.event("disconnect", robot=rid)
        await s.step(5)
        await s.say("stop all")
        await s.step(2)
        s.event("reconnect", robot=rid)
        await s.step(1)
        at = s.world.robots[rid].pos
        await s.step(20)
        assert s.world.robots[rid].paused
        assert s.world.robots[rid].pos == at
    run(go())


class Page:
    """A page's socket. A stalled one never finishes taking a message."""

    def __init__(self, stalled=False):
        self.stalled, self.got, self.closed = stalled, [], False

    async def send_text(self, text):
        if self.stalled:
            await asyncio.Event().wait()
        self.got.append(json.loads(text))

    async def close(self, code=1000):
        self.closed = True


def test_a_page_that_stops_reading_does_not_freeze_the_others(monkeypatch):
    from fleetmind.server import app as server
    monkeypatch.setenv("FLEETMIND_BUS", "memory")
    monkeypatch.setenv("FLEETMIND_LLM", "off")
    monkeypatch.setattr(server, "STALL_S", 0.6)

    async def go():
        rt = server.Runtime()
        good, stuck = Page(), Page(stalled=True)
        for p in (stuck, good):
            rt.clients[p] = {"timeline": 0, "chat": 0, "msg": 0, "init": False}
        rt.act({"type": "control", "action": "speed", "value": 60})
        loop = asyncio.create_task(rt.loop())
        await asyncio.sleep(1.8)
        loop.cancel()
        assert good.got[-1]["fleet"]["tick"] > 10
        ids = [r["id"] for m in good.got for r in m["timeline"]]
        assert ids == sorted(set(ids))            # nothing lost or sent twice
        assert stuck.closed and stuck not in rt.clients and good in rt.clients
    run(go())


@pytest.fixture
def client(monkeypatch):
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient
    from fleetmind.server.app import app
    monkeypatch.setenv("FLEETMIND_BUS", "memory")
    monkeypatch.setenv("FLEETMIND_LLM", "off")
    with TestClient(app) as c:
        yield c


def ack(ws):
    while True:
        m = ws.receive_json()
        if m["type"] == "ack":
            return m


def test_malformed_frames_get_an_error_and_keep_the_socket(client):
    with client.websocket_connect("/ws") as ws:
        for frame in ("{not json", "", "[]", "5", "null", '"text"'):
            ws.send_text(frame)
            m = ack(ws)
            assert m["ok"] is False and m["error"]
        ws.send_bytes(b"\xff\xfe")
        assert ack(ws)["ok"] is False
        ws.send_json({"type": "alert", "action": "ack", "id": "AL-404", "req": "r1"})
        m = ack(ws)
        assert (m["ok"], m["id"], m["req"]) == (False, "AL-404", "r1")   # the page can tell which one failed


@pytest.mark.parametrize("msg", [
    {"type": "edit"}, {"type": "edit", "cell": None}, {"type": "event", "kind": "toggle_obstacle"},
    {"type": "event", "kind": "toggle_obstacle", "cell": "ab"}, {"type": "event", "kind": "toggle_obstacle", "cell": [3]},
    {"type": "event", "kind": "toggle_obstacle", "cell": [1.5, 2]}, {"type": "event", "kind": "breakdown", "robot": ["x"]},
    {"type": "event", "kind": "drain", "robot": "forkliftA", "level": "nan"},
    {"type": "event", "kind": "drain", "robot": "forkliftA", "level": -400},
    {"type": "control", "action": "speed", "value": "fast"}, {"type": "control", "action": "speed", "value": "nan"},
    {"type": "control", "action": "layout"}, {"type": "control", "action": "layout", "value": ["crossdock"]},
    {"type": "digest", "since_tick": "inf"}, {"type": "command"}, {"type": "command", "text": None},
    {"type": "command", "text": {"a": 1}}])
def test_bad_actions_are_refused_not_a_server_error(client, msg):
    r = client.post("/api/action", json=msg)
    assert r.status_code == 200
    assert r.json()["ok"] is False and r.json()["error"]


def test_digest_since_a_tick_from_before_a_restart(client):
    d = client.post("/api/action", json={"type": "digest", "since_tick": 10 ** 9}).json()
    assert d["minutes"] == 0 and "-" not in d["text"]


def test_undo_never_reaches_past_a_change_it_cannot_take_back():
    async def go():
        s = make()
        st = s.fleet.s
        await s.say("Aisle 1 is blocked")
        assert st.known_obstacles
        await s.say("stop all")
        said = await s.say("undo")
        assert "resume all" in said and st.frozen
        assert st.known_obstacles                 # it used to reopen Aisle 1 here
        await s.say("resume all")
        await s.say("Move 4 pallets from shelf A to Truck 1")
        assert "Undone" in await s.say("undo")    # a later change is still undone
        assert st.trucks["Truck 1"].needed == 0
        assert "Undone" not in await s.say("undo")
    run(go())


def test_an_absurd_order_is_refused_and_an_unknown_truck_is_named():
    async def go():
        s = make()
        assert "2,000" in await s.say("Move 999999 pallets from shelf A to Truck 1")
        await s.say("yes")
        assert not s.fleet.s.tasks
        await s.say("Move 4 pallets from shelf A to Truck 1")
        assert "no Truck 77" in await s.say("why is Truck 77 late")
    run(go())


def test_a_pallet_fetched_twice_is_loaded_once():
    """Forklift A breaks down with a pallet on its fork, B is sent for a replacement, A is repaired
    and delivers after all: B's pallet must not count the same order line again."""
    async def go():
        s = make()
        st, o = s.fleet.s, s.fleet
        await s.say("Move 1 pallet from shelf A to Truck 1")
        tid = next(iter(st.tasks))
        a, b = list(st.robots)[:2]
        o._progress({"type": "picked", "robot": a, "task": tid})
        st.tasks[tid].status, st.tasks[tid].robot = "assigned", b      # A broke down, B is sent instead
        st.robots[b].queue = [tid]
        o._progress({"type": "dropped", "robot": a, "task": tid})
        assert tid not in st.robots[b].queue                           # B need not fetch it any more
        o._progress({"type": "picked", "robot": b, "task": tid})       # but it was already lifting it
        o._progress({"type": "dropped", "robot": b, "task": tid})
        t = st.trucks["Truck 1"]
        assert (t.loaded, t.needed, st.kpi["delivered"]) == (1, 1, 1)
    run(go())


def test_one_breakdown_is_not_shown_as_two():
    async def go():
        s = make()
        rid = next(iter(s.world.robots))
        await s.say("Move 8 pallets from shelf A to Truck 2")
        await s.step(12)
        for times in (1, 2):                      # the sweep and the forklift's own report are one breakdown
            s.event("breakdown", robot=rid)
            await s.step(6)
            a = [x for x in s.fleet.s.alerts.alerts.values() if x.rule == "breakdown"]
            assert [x.count for x in a] == [times]
            s.event("repair", robot=rid)
            await s.step(3)
    run(go())


def test_the_digest_after_a_restart_says_so():
    async def go():
        s = make()
        await s.step(5)
        assert "restarted" in s.fleet.advisor.digest(5000)["text"]
        assert "restarted" not in s.fleet.advisor.digest(2)["text"]
    run(go())


@pytest.mark.parametrize("status, after, told", [
    ("picked", "pending", "its 1 pallet to the other forklifts"),      # still wanted: another forklift fetches one
    ("cancelled", "cancelled", "It had no pallets queued"),            # not wanted any more: it stays cancelled
    ("done", "done", "It had no pallets queued")])                     # another forklift already brought it
def test_a_breakdown_with_a_pallet_on_the_fork_and_nothing_queued(status, after, told):
    async def go():
        s = make()
        st = s.fleet.s
        await s.say("Move 1 pallet from shelf A to Truck 1")
        for _ in range(200):
            await s.step()
            r = next((x for x in st.robots.values() if x.load), None)
            if r:
                break
        task = st.tasks[r.load["taskId"]]
        task.status, r.queue = status, []
        out = {"headline": [], "counted": 0, "alerts": [], "post": []}
        s.fleet._apply_incident({"type": "breakdown", "robot": r.id, "error": "Drive motor fault"}, out, 1)
        assert task.status == after
        assert told in " ".join(out["headline"]) and "0 pallets" not in " ".join(out["headline"])
    run(go())


def test_a_breakdown_gives_one_pallet_count_in_the_thought_and_the_chat():
    """Preview finding: the thought said "Give its 6 pallets" while the chat said "I gave its 5 pallets"."""
    async def go():
        s = make()
        st = s.fleet.s
        await s.say("Move 8 pallets from shelf A to Truck 1")
        for _ in range(300):
            await s.step()
            carrying = [r for r in st.robots.values() if r.load and len(r.queue) > 1]
            if carrying:
                break
        import re
        r = carrying[0]
        had = len(set(r.queue) | {r.load["taskId"]})     # its queue, the pallet on its fork counted once
        s.event("breakdown", robot=r.id)
        await s.step(2)
        chat = next(m["text"] for m in reversed(st.chat) if "has broken down" in m["text"])
        said = int(re.search(r"gave its (\d+) pallet", chat).group(1))
        rows = list(st.timeline)
        thought = next(int(m.group(1)) for x in rows
                       if (m := re.search(r"Give its (\d+) pallet", (x.get("thought") or {}).get("say") or "")))
        fact = next(f["value"] for x in rows for f in ((x.get("thought") or {}).get("facts") or [])
                    if f["label"] == "Pallets it had")
        alert = next(a for a in st.alerts.alerts.values() if a.rule == "breakdown")
        assert said == thought == int(fact) == had
        m = re.search(r"(\d+) pallet", alert.detail)
        assert m is None or int(m.group(1)) == had, "the alert never shows a different count"
    run(go())


# ---------------------------------------------------------------- final pass
async def until_inside_an_aisle(s, status):
    """Step until a forklift with this status has an aisle's squares on both sides of it."""
    st = s.fleet.s
    aisles = {a["name"]: {tuple(c) for c in a["cells"]} for a in st.layout["aisles"]}
    for _ in range(300):
        await s.step()
        for r in st.robots.values():
            for name, cells in aisles.items():
                if r.status == status and r.pos in cells and sum(n in cells for n in st.grid.neighbours(r.pos)) == 2:
                    return r, name, cells
    raise AssertionError("no forklift came to stand inside an aisle")


@pytest.mark.parametrize("status", ["moving", "loading"])
@pytest.mark.parametrize("layout, order", [
    ("crossdock", "Move 8 pallets from shelf C to Truck 2"), ("compact", "Move 6 pallets from shelf C to Truck 1"),
    ("megahub", "Move 12 pallets from shelf B to Truck 2")])
def test_an_aisle_a_person_closed_stays_closed_while_a_forklift_drives_out_of_it(layout, order, status):
    async def go():
        s = make(layout)
        st = s.fleet.s
        await s.say(order)
        _, name, cells = await until_inside_an_aisle(s, status)
        said = st.chat.last_id
        await s.say(f"{name} is blocked")
        was = {r.id: r.pos for r in st.robots.values()}
        for _ in range(120):
            await s.step()
            assert cells <= st.known_obstacles                 # not one square reopens by itself
            for r in st.robots.values():
                assert not (r.pos in cells and was[r.id] not in cells), f"{r.name} drove into the closed {name}"
                was[r.id] = r.pos
        assert not any(r.pos in cells for r in st.robots.values())      # and whoever was inside has left
        assert not any("clear again" in m["text"] for m in st.chat.since(said))
        await s.say(f"{name} is clear")
        assert not cells & st.known_obstacles
    run(go())


def test_a_spot_reported_clear_does_not_reopen_an_aisle_a_person_closed():
    async def go():
        s = make()
        st = s.fleet.s
        aisle = st.layout["aisles"][2]
        cells = {tuple(c) for c in aisle["cells"]}
        s.event("toggle_obstacle", cell=aisle["cells"][3])
        await s.say(f"{aisle['name']} is blocked")
        s.event("clear_obstacles")
        await s.step(3)
        assert cells <= st.known_obstacles
    run(go())


def test_a_forklift_leaving_a_closed_aisle_turns_back_at_something_it_senses():
    async def go():
        s = make()
        st = s.fleet.s
        await s.say("Move 8 pallets from shelf C to Truck 2")
        inside, name, cells = await until_inside_an_aisle(s, "moving")
        await s.say(f"{name} is blocked")
        way = st.way_out(inside.pos)
        assert way[-1] == inside.pos and set(way) <= cells and len(way) > 1
        s.world.add_obstacle(way[-2])                  # the thing that blocks it stands on that side
        await s.step(120)
        assert not any(r.pos in cells for r in st.robots.values())
    run(go())


def test_a_long_message_is_refused_whole_not_cut(client):
    order = "Move 3 pallets from shelf A to Truck 1. "
    long = order * 40 + "Cancel nothing."
    with client.websocket_connect("/ws") as ws:
        ws.send_json({"type": "command", "text": long, "req": "r1"})
        a = ack(ws)
        assert (a["ok"], a["req"], a["limit"]) == (False, "r1", 1000) and f"{len(long):,}" in a["error"]
        assert not client.get("/api/state").json()["chat"]                  # nothing was read or done
        text = "Move 3 pallets from shelf A to Truck 1" + " please" * 60    # past the old silent cut at 400
        assert 400 < len(text) < 1000
        ws.send_json({"type": "command", "text": text})
        assert ack(ws)["ok"]
    for _ in range(100):
        chat = client.get("/api/state").json()["chat"]
        if chat:
            break
    assert chat[0]["text"] == text


@pytest.mark.parametrize("req", [{"a": 1}, "x" * 5000, [1], 7])
def test_an_odd_request_id_is_not_passed_on_to_every_page(client, req):
    assert client.post("/api/action", json={"type": "command", "text": "Status", "req": req}).json()["ok"]
    for _ in range(100):
        chat = client.get("/api/state").json()["chat"]
        if chat:
            break
    assert not (chat[0].get("meta") or {}).get("req")


def test_a_suggestion_does_not_repeat_the_title_of_its_alert():
    async def go():
        seen = {}
        for layout, orders, steps, ev in (
                ("crossdock", ["Move 8 pallets from shelf A to Truck 1", "Move 9 pallets from shelf B to Truck 2 with 1 forklift",
                               "Prioritise Truck 1", "Truck 2 leaves at 13:36"], 120, None),
                ("crossdock", ["Move 8 pallets from shelf A to Truck 2"], 20, "drain"),
                ("crossdock", ["Move 8 pallets from shelf A to Truck 2"], 500, "block")):
            s = make(layout)
            for o in orders:
                await s.say(o)
            if ev == "drain":
                s.event("drain", robot="forkliftC", level=round(s.fleet.s.low_battery) + 3)
            if ev == "block":
                s.event("toggle_obstacle", cell=[7, 4])
            for _ in range(steps):
                await s.step()
                for a in s.fleet.s.alerts.visible():
                    if a["suggestion"]:
                        seen.setdefault(a["rule"], (a["title"], a["suggestion"]))
                    if a["rule"] == "battery":
                        assert a["detail"].count("harg") <= 2 and "is sent to" not in a["detail"]
        assert len(seen) >= 2, seen
        for title, sg in seen.values():
            assert title.split(" for ")[0].lower() not in sg["ask"].lower() and sg["ask"].count("?") == 1
            assert sg["text"].endswith(sg["ask"])                      # on its own (in the chat) it still says all of it
    run(go())


def test_closing_an_aisle_withdraws_the_offer_to_reopen_one_spot_in_it():
    async def go():
        s = make()
        st = s.fleet.s
        s.event("toggle_obstacle", cell=[7, 4])
        await s.say("Move 8 pallets from shelf C to Truck 2")
        for _ in range(900):
            await s.step()
            offer = [x for x in st.alerts.open_suggestions() if "checked and clear" in x["label"]]
            if offer:
                break
        await s.say("Aisle 3 is blocked")
        await s.step(1)
        assert st.alerts.take(offer[0]["id"], True) is None
    run(go())


def test_a_reply_between_two_steps_names_the_ready_times_the_trucks_show():
    """At 1x a step takes seconds, and on pause none comes: an order must not leave old times on the board."""
    async def go():
        s = make()
        await s.step(2)
        for order in ("Move 8 pallets from shelf A to Truck 2", "Load 9 pallets from shelf B onto Truck 1",
                      "Truck 1 leaves at 13:33", "hold Truck 2", "undo", "Forklift A to charge"):
            said = await s.say(order)
            shown = {t["id"]: t for t in s.snapshot()["fleet"]["trucks"]}
            named = re.findall(r"(Truck \d) will be fully loaded by (\d\d:\d\d)", said)
            assert named or order.startswith("Forklift")
            for truck, at in named:
                assert shown[truck]["forecast_eta"] == at, (order, said)
        assert shown["Truck 1"]["risk"] == "late" and shown["Truck 1"]["margin_min"] < 0
    run(go())


def test_a_pallet_half_way_onto_the_forks_when_everything_stops_is_not_lost():
    """Stop all while a forklift loads, hold its truck, resume: it was sent for another pallet, which took the
    place of the first on its forks. The first then belonged to nobody and its truck was never full."""
    async def go():
        s = make()
        st = s.fleet.s
        await s.say("Move 2 pallets from shelf A to Truck 1 with 1 forklift")
        for _ in range(200):
            await s.step()
            who = next((r for r in st.robots.values() if r.status == "loading"), None)
            if who:
                break
        await s.say("stop all")
        await s.step(3)
        await s.say("hold Truck 1")
        await s.say("Move 14 pallets from shelf A to Truck 2")
        await s.say("resume all")
        for i in range(1500):
            await s.step()
            if i == 60:
                await s.say("resume Truck 1")
            on_forks = {(r.load or {}).get("taskId") for r in s.world.robots.values()}
            lost = [t.id for t in st.tasks.values() if t.status == "picked" and t.id not in on_forks]
            assert not lost, (st.tick, lost)
            if i > 60 and not st.open_tasks():
                break
        assert st.trucks["Truck 1"].loaded == 2 and st.trucks["Truck 2"].loaded == 14
    run(go())


def test_a_pallet_being_loaded_stays_with_its_forklift_when_the_battery_runs_low():
    async def go():
        s = make()
        st = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 1")
        for _ in range(200):
            await s.step()
            who = next((r for r in st.robots.values() if r.status == "loading"), None)
            if who:
                break
        pallet = who.order_key.split(":")[1]
        s.event("drain", robot=who.id, level=st.low_battery - 2)
        for _ in range(60):
            await s.step()
            t = st.tasks[pallet]
            assert t.robot == who.id and not any(pallet in r.queue for r in st.robots.values() if r is not who), st.tick
            if t.status == "done":
                break
        assert t.status == "done"
    run(go())


def test_half_an_emoji_or_a_number_too_big_does_not_break_the_state_and_the_log():
    from fastapi.testclient import TestClient

    from fleetmind.server.app import app
    head = {"content-type": "application/json"}
    with TestClient(app) as c:
        assert c.post("/api/action", content='{"type":"command","text":"hello \\ud83d there"}', headers=head).json()["ok"]
        assert c.post("/api/action", content='{"type":"alert","action":"ack","id":"\\ud800"}', headers=head).status_code == 200
        r = c.post("/api/action", content='{"type":"event","kind":"toggle_obstacle","cell":[1e999,1]}', headers=head)
        assert r.status_code == 200 and r.json()["ok"] is False
        for _ in range(100):
            if any("hello" in m["text"] for m in c.get("/api/state").json()["chat"]):
                break
        else:
            raise AssertionError("the message never arrived")
        assert c.get("/api/log").status_code == 200
        with c.websocket_connect("/ws") as ws:                # nested so deep that it cannot be read
            ws.send_text("[" * 100_000 + "]" * 100_000)
            while (m := ws.receive_json())["type"] != "ack":
                pass
            assert m["ok"] is False


def test_a_square_edited_inside_a_closed_aisle_is_still_closed():
    async def go():
        s = make()
        st = s.fleet.s
        await s.say("Aisle 3 is blocked")
        cell = sorted(tuple(c) for c in s.fleet.closed_aisles["Aisle 3"])[2]
        assert s.edit(cell, "shelf")["ok"]
        await s.step(2)
        assert s.edit(cell, "aisle")["ok"]
        await s.step(2)
        assert cell in st.known_obstacles and st.grid.drivable(cell)
        await s.say("Aisle 3 is clear")
        assert cell not in st.known_obstacles
    run(go())


def test_a_square_cleared_right_after_it_was_found_blocked_is_not_marked_again():
    async def go():
        s = make()
        st = s.fleet.s
        await s.say("Move 6 pallets from shelf A to Truck 2")
        await s.step(12)
        assert s.event("block_route")["ok"]
        for _ in range(80):
            await s.step()
            if st.known_obstacles:
                break
        s.event("clear_obstacles")
        await s.step(4)
        assert not st.known_obstacles and not [a for a in st.alerts.visible() if a["state"] != "resolved"]
    run(go())


def test_a_plan_does_not_leave_its_solver_model_behind_in_memory(monkeypatch):
    """Each plan kept 2.5 MB for ever: over half a gigabyte after two hours of fleet time."""
    pywrapcp = pytest.importorskip("ortools.constraint_solver.pywrapcp")
    import gc
    import weakref

    from fleetmind.planning import assignment as A
    from fleetmind.planning.record import Recording
    made, real = [], pywrapcp.RoutingModel

    def model(*a, **kw):
        m = real(*a, **kw)
        made.append(weakref.ref(m))
        return m
    monkeypatch.setattr(pywrapcp, "RoutingModel", model)
    rec = Recording()
    A.solve([A.Vehicle("a", (0, 0), 0), A.Vehicle("b", (9, 0), 0)],
            [A.Work(f"T{j}", (j, 3), (j, 9), 1) for j in range(6)],
            lambda a, b: abs(a[0] - b[0]) + abs(a[1] - b[1]), 4, 30, solver="ortools", rec=rec)
    gc.collect()
    assert made and rec.ort                                   # it ran, and its plans were still written down
    assert all(m() is None for m in made)
