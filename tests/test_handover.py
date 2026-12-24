"""The shift handover: sentences on top, lists that match the state, notes, sign-off, storage."""
import asyncio
import json
import math
import re

import pytest

from fleetmind.agents.command import ACTIONS, Intent, _strict_schema, parse_rules
from fleetmind.agents.handover import (NOTE_MAX, PIN_MAX, Handover, HandoverStore, build, changes_key, compare, one_line,
                                       summarise)
from fleetmind.simulation import Simulation

LAYOUTS = ["crossdock", "compact", "megahub", "footwear"]


def run(coro):
    return asyncio.run(coro)


def make(layout="crossdock"):
    return Simulation(layout, use_llm=False, delays=False, time_limit_ms=30)


@pytest.fixture
def store(tmp_path):
    return HandoverStore(tmp_path / "hd")


def post(h, kind, **kw):
    return h.act({"type": kind, "site": h.site["id"], **kw})


async def bad_shift(layout="crossdock"):
    """Orders running, an aisle closed, a square blocked, a forklift broken, one drained, a truck late, one held."""
    s = make(layout)
    st, trucks, shelves = s.fleet.s, list(s.fleet.s.trucks), s.fleet.s.grid.shelf_names()
    ids = list(st.robots)
    await s.say(f"Move 16 pallets from shelves {shelves[0]} and {shelves[1]} to {trucks[1]}")
    await s.say("yes")
    await s.say(f"Move 6 pallets from shelf {shelves[2]} to {trucks[0]}")
    await s.say("yes")
    await s.step(90)
    s.event("block_route")
    await s.step(30)
    await s.say(f"{st.layout['aisles'][-1]['name']} is blocked")
    s.event("breakdown", robot=ids[0])
    await s.step(3)
    s.event("drain", robot=ids[1], level=st.low_battery + 2)
    await s.say(f"{trucks[1]} leaves in 3 minutes")
    await s.say("yes")
    await s.say(f"hold {trucks[0]}")
    await s.step(12)
    return s


# ------------------------------------------------------------------ the sentences on top
def facts(**kw):
    base = {"bus_ok": True, "frozen": False, "trucks": [], "places": [], "alerts": [], "robots": [
        {"id": x, "name": f"Forklift {x}", "state": "idle", "problem": False, "battery": 90} for x in "ABC"]}
    return {**base, **kw}


def truck(i, state="ok", margin=20.0, left=5, overdue=False):
    return {"id": f"Truck {i}", "state": state, "margin_min": margin, "left": left, "needed": 8, "overdue": overdue,
            "departs": "14:00", "problem": state in ("late", "at_risk", "hold")}


def robot(x, state):
    return {"id": x, "name": f"Forklift {x}", "state": state, "problem": True, "battery": 12}


def place(name, kind):
    return {"key": f"aisle:{name}", "aisle": name, "where": name, "kind": kind}


def test_a_calm_shift_says_so_and_what_that_rests_on():
    s = summarise(facts())
    assert s == {"level": "ok", "lines": ["Nothing is wrong right now.", "No pallets are ordered. All aisles are open and all "
                                          "3 forklifts are in service."]}
    assert "2 trucks are still loading, all on time." in summarise(facts(trucks=[truck(1), truck(2)]))["lines"][1]
    assert "Every ordered pallet is loaded." in summarise(facts(trucks=[truck(1, "done", None, 0)]))["lines"][1]
    # a truck without a forecast is not called "on time"
    calm = summarise(facts(trucks=[truck(1, "unknown", None)]))
    assert calm["level"] == "ok" and "Truck 1 has no expected time yet." in calm["lines"][1]


def test_the_worst_comes_first():
    s = summarise(facts(trucks=[truck(2, "late", -4.2)], places=[place("Aisle 3", "closed")],
                        robots=[robot("C", "broken"), *facts()["robots"][:2]]))
    assert s == {"level": "bad", "lines": ["Truck 2 will leave 4 min late unless you act.", "Forklift C is broken down.",
                                           "Aisle 3 is closed."]}


@pytest.mark.parametrize("kw,want", [
    ({"trucks": [truck(1, "late", -9), truck(2, "late", -0.2)]},
     "Truck 1 will leave 9 min late and Truck 2 1 min late unless you act."),
    ({"trucks": [truck(1, "late", -510.4)]}, "Truck 1 will leave 8 h 30 min late unless you act."),
    ({"trucks": [truck(i, "late", -9 + i) for i in (1, 2, 3)]}, "3 trucks will leave late unless you act, Truck 1 by 8 min."),
    ({"trucks": [truck(1, "late", -3, 1, True)]}, "Truck 1 should have left at 14:00 and still needs 1 pallet."),
    ({"places": [place("Aisle 2", "blocked"), place("Aisle 4", "blocked"), place("Aisle 1", "closed")]},
     "Aisle 1 is closed and Aisles 2 and 4 are blocked."),
    ({"robots": [robot("A", "offline"), robot("B", "broken"), *facts()["robots"][2:]]}, "Forklifts A and B are out."),
    ({"robots": [robot("A", "offline"), robot("B", "broken")]}, "No forklift can work: every one is broken down or offline."),
    ({"frozen": True}, "Every forklift is stopped."),
    ({"bus_ok": False}, "Forklifts get no new orders: the message broker is not answering."),
    ({"trucks": [truck(1, "hold", None)]}, "Truck 1 is on hold with 5 pallets to load."),
    ({"robots": [robot("A", "low")]}, "Forklift A is at 12% battery and not sent to charge."),
])
def test_each_problem_has_its_sentence(kw, want):
    s = summarise(facts(**kw))
    assert s["lines"][0] == want and s["level"] != "ok"


def test_never_more_than_four_sentences():
    s = summarise(facts(frozen=True, bus_ok=False, trucks=[truck(1, "late", -3), truck(2, "hold", None)],
                        places=[place("Aisle 1", "closed")], robots=[robot("A", "broken"), *facts()["robots"]]))
    assert len(s["lines"]) == 4 and s["lines"][3] == "3 more in the lists below."


# ------------------------------------------------------------------ the lists against the state
@pytest.mark.parametrize("layout", LAYOUTS)
def test_every_figure_matches_the_state(layout):
    async def go():
        s = await bad_shift(layout)
        f, snap = build(s.fleet), s.fleet.s.snapshot()
        st = s.fleet.s
        assert f["time"] == snap["time"]
        assert {t["id"] for t in f["trucks"]} == {t["id"] for t in snap["trucks"]}
        for t in snap["trucks"]:
            x = next(q for q in f["trucks"] if q["id"] == t["id"])
            assert (x["loaded"], x["needed"], x["departs"], x["priority"], x["risk"]) == \
                (t["loaded"], t["needed"], t["departs"], t["priority"], t["risk"])
            assert (x["state"] == "hold") == (t["hold"] and t["needed"] > t["loaded"])
            if x["state"] not in ("hold", "done", "none"):
                assert x["margin_min"] == t["margin_min"]
                assert x["ready"] == (t["forecast_eta"] or t["eta"])
            open_ = [q for q in snap["tasks"] if q["truck"] == t["id"]]
            assert sum(w["waiting"] + w["carried"] for w in x["work"]) == len(open_) == x["left"]
            assert sum(w["carried"] for w in x["work"]) == sum(q["status"] == "picked" for q in open_)
            assert {w["shelf"] for w in x["work"]} == {q["shelf"] for q in open_}
        assert {r["id"] for r in f["robots"]} == {r["id"] for r in snap["robots"]}
        for r in snap["robots"]:
            x = next(q for q in f["robots"] if q["id"] == r["id"])
            assert x["battery"] == math.floor(r["battery"] + 0.5) and f"({r['pos'][0]},{r['pos'][1]})" in x["where"]
            assert (x["state"] == "broken") == r["broken"]
            assert x["carries"] == ((r["load"] or {}).get("truck"))
        assert sum(p["squares"] for p in f["places"]) == len(snap["known_obstacles"])
        assert len(f["alerts"]) == snap["kpi"]["alerts_open"]
        listed = {a["suggestion"]["id"] for a in f["alerts"] if a["suggestion"]} | {g["id"] for g in f["suggestions"]}
        assert listed == {g["id"] for g in snap["suggestions"]}
        fig = {x["key"]: x for x in f["shift"]["figures"]}
        assert fig["loaded"]["value"] == snap["kpi"]["delivered"] and fig["busy"]["value"] == snap["kpi"]["utilisation"]
        # what was done to the site is on the page
        closed = st.layout["aisles"][-1]["name"]
        assert any(p["where"] == closed and p["kind"] == "closed" and p["by"] == "A supervisor" and p["since"] for p in f["places"])
        assert f["robots"][0]["state"] == "broken" and "Drive motor fault" in f["robots"][0]["detail"] and f["robots"][0]["since"]
        assert f["summary"]["level"] == "bad"
        json.dumps(f, allow_nan=False)
    run(go())


def test_blocked_square_says_which_forklift_found_it():
    async def go():
        s = make()
        await s.say("Move 6 pallets from shelf A to Truck 2")
        for _ in range(60):
            await s.step()
            if s.event("block_route")["ok"]:
                break
        for _ in range(60):
            await s.step()
            if s.fleet.s.known_obstacles:
                break
        p = build(s.fleet)["places"][0]
        assert p["kind"] == "blocked" and re.fullmatch(r"Forklift [A-C]'s sensor", p["by"]) and p["since"]
    run(go())


def test_problems_come_first_in_every_list():
    async def go():
        s = await bad_shift("footwear")
        f = build(s.fleet)
        for xs in (f["trucks"], f["robots"]):
            flags = [x["problem"] for x in xs]
            assert flags == sorted(flags, reverse=True)
        sev = [{"info": 0, "warning": 1, "critical": 2}[a["severity"]] for a in f["alerts"]]
        assert sev == sorted(sev, reverse=True)
    run(go())


def test_unknown_facts_stay_unknown():
    async def go():
        s = make()
        st = s.fleet.s
        st.known_obstacles.add((5, 5))                   # nobody recorded who saw it
        p = build(s.fleet)["places"][0]
        assert p["by"] is None and p["since"] is None
        st.trucks["Truck 1"].needed = 3
        t = next(t for t in build(s.fleet)["trucks"] if t["id"] == "Truck 1")
        assert t["ready"] is None and t["margin_min"] is None and t["text"] == "Not known yet"
    run(go())


def test_settings_list_only_what_differs():
    async def go():
        s = make()
        assert build(s.fleet)["settings"] == []
        await s.say("Move 8 pallets from shelf A to Truck 2 with 1 forklift")
        await s.say("yes")
        await s.say("Move 4 pallets from shelf B to Truck 3")
        await s.say("prioritise truck 3")
        await s.say("handle charging yourself")
        await s.say("truck 3 leaves at 15:30")
        await s.say("stop all")
        text = " ".join(x["text"] for x in build(s.fleet, running=False)["settings"])
        for want in ("Every forklift is stopped", "FleetMind decides charging on its own and tells you.",
                     "Truck 3 was moved to the front of the loading order by a supervisor.",
                     "Truck 3 leaves at 15:30, not 15:00 as planned.", "simulation is paused"):
            assert want in text
        await s.say("undo")
        shift = build(s.fleet)["shift"]
        assert any(d["text"] == "Every forklift stopped" and d["by"] == "A supervisor" for d in shift["decisions"])
    run(go())


def test_a_move_fleetmind_made_itself_is_not_put_on_a_person():
    async def go():
        s = make()
        s.fleet.set_autonomy("charging", "notify")
        await s.step(3)
        rid = next(iter(s.fleet.s.robots))
        s.event("drain", robot=rid, level=s.fleet.s.low_battery + 2)
        await s.step(4)
        rows = build(s.fleet)["shift"]["decisions"]
        assert any(d["text"].endswith("sent to charge") and d["by"] == "FleetMind" for d in rows)
    run(go())


# ------------------------------------------------------------------ notes
def test_notes_survive_a_restart_and_stay_with_their_site(store):
    s = make()
    h = Handover(s, store)
    assert post(h, "note", about="general", text="Film is low\n<script>alert(1)</script>", base=0)["ok"]
    assert post(h, "note", about="truck:Truck 2", text="  Driver   waits ", base=0)["note"]["text"] == "Driver waits"
    again = Handover(make(), HandoverStore(store.root)).view()
    assert again["notes"]["general"]["text"] == "Film is low\n<script>alert(1)</script>"       # kept as typed, escaped by the page
    assert again["notes"]["truck:Truck 2"]["text"] == "Driver waits"
    assert Handover(make("compact"), HandoverStore(store.root)).view()["notes"] == {}


@pytest.mark.parametrize("msg", [
    {"about": "truck:Truck 99", "text": "x"}, {"about": "../../evil", "text": "x"}, {"about": None, "text": "x"},
    {"about": ["general"], "text": "x"}, {"about": "general", "text": 7}, {"about": "general"},
    {"about": "general", "text": "x" * (NOTE_MAX + 1)}, {"about": "robot:forkliftA", "text": "x" * (PIN_MAX + 1)},
    {"about": "general", "text": "x\n" * 40 + "x"}])
def test_bad_notes_are_refused(store, msg):
    h = Handover(make(), store)
    r = post(h, "note", **msg)
    assert r["ok"] is False and r["error"] and h.draft["notes"] == {}


def test_control_characters_and_broken_unicode_are_dropped(store):
    h = Handover(make(), store)
    r = post(h, "note", about="general", text="a\x00b\u202ec\ud800d\r\ne", base=0)
    assert r["note"]["text"] == "abcd\ne"
    json.dumps(h.view(), ensure_ascii=False).encode("utf-8")


def test_two_screens_do_not_overwrite_each_other(store):
    h = Handover(make(), store)
    assert post(h, "note", about="general", text="mine", base=0)["note"]["rev"] == 1
    r = post(h, "note", about="general", text="theirs", base=0)
    assert (r["ok"], r["code"], r["note"]["text"]) == (False, "conflict", "mine")
    assert post(h, "note", about="general", text="both", base=1)["ok"]


def test_a_page_left_on_another_warehouse_saves_nothing(store):
    h = Handover(make(), store)
    r = h.act({"type": "note", "site": "megahub", "about": "general", "text": "x"})
    assert r["code"] == "site" and h.draft["notes"] == {}


@pytest.mark.parametrize("msg", [None, 3, [], {}, {"type": "accept"}, {"site": "crossdock", "type": ["note"]},
                                 {"site": "crossdock", "type": "nope"}, {"site": "crossdock", "type": "prepare"},
                                 {"site": "crossdock", "type": "prepare", "name": "  "},
                                 {"site": "crossdock", "type": "prepare", "name": "x" * 61},
                                 {"site": "crossdock", "type": "accept", "name": "Ben", "read": True}])
def test_bad_actions_get_a_plain_error(store, msg):
    r = Handover(make(), store).act(msg)
    assert r["ok"] is False and isinstance(r["error"], str)


# ------------------------------------------------------------------ signing off
def accept(h, name="Ben"):
    return post(h, "accept", name=name, read=True, changes_key=h.view()["changes_key"])


def test_accepting_freezes_a_copy_that_never_changes(store):
    async def go():
        s = make()
        h = Handover(s, store)
        await s.say("Move 4 pallets from shelf A to Truck 2")
        await s.step(60)
        post(h, "note", about="general", text="Film is low", base=0)
        assert post(h, "prepare", name=" Ana  Ruiz ")["prepared"]["by"] == "Ana Ruiz"
        assert post(h, "accept", name="Ben", changes_key="none")["ok"] is False       # "I have read this" is needed
        rec = accept(h)["copy"]
        cid, before = rec["id"], (store.folder("crossdock") / f"{rec['id']}.json").read_bytes()
        loaded = {t["id"]: t["loaded"] for t in rec["facts"]["trucks"]}
        await s.step(200)
        post(h, "note", about="general", text="Something else")
        got = HandoverStore(store.root).copy(cid)
        assert got["intact"] and {t["id"]: t["loaded"] for t in got["facts"]["trucks"]} == loaded
        assert (got["prepared"]["by"], got["accepted"]["by"], got["notes"]["general"]["text"]) == ("Ana Ruiz", "Ben", "Film is low")
        assert (store.folder("crossdock") / f"{cid}.json").read_bytes() == before
        assert got["accepted"]["at"][:4].isdigit()
    run(go())


def test_the_next_shift_starts_clean_and_counts_from_the_handover(store):
    async def go():
        s = make()
        h = Handover(s, store)
        await s.say("Move 6 pallets from shelf A to Truck 2")
        await s.step(150)
        first = s.fleet.s.kpi["delivered"]
        assert first
        post(h, "note", about="aisle:Aisle 3", text="Oil", base=0)
        post(h, "prepare", name="Ana")
        assert accept(h)["ok"]
        v = h.view()
        assert v["prepared"] is None and not any(n["text"] for n in v["notes"].values())
        assert len(v["copies"]) == 1 and v["copies"][0]["incoming"] == "Ben"
        await s.step(150)
        fig = {x["key"]: x["value"] for x in h.view()["facts"]["shift"]["figures"]}
        assert fig["loaded"] == s.fleet.s.kpi["delivered"] - first and 0 <= fig["busy"] <= 100
        # yesterday's page can't bring the old note back, but the supervisor can
        assert post(h, "note", about="aisle:Aisle 3", text="Oil!", base=1)["code"] == "conflict"
        assert post(h, "last_notes")["notes"]["aisle:Aisle 3"]["text"] == "Oil"
        assert post(h, "last_notes")["ok"] is False
    run(go())


def test_changes_since_it_was_prepared_must_be_seen(store):
    async def go():
        s = make()
        h = Handover(s, store)
        await s.say("Move 6 pallets from shelf A to Truck 2")
        await s.step(20)
        seen = post(h, "prepare", name="Ana")["changes_key"]
        assert seen == "none"
        await s.say("Aisle 3 is blocked")
        s.event("breakdown", robot="forkliftC")
        await s.say("Truck 2 leaves at 14:20")
        await s.step(5)
        post(h, "note", about="general", text="One more thing", base=0)
        r = post(h, "accept", name="Ben", read=True, changes_key=seen)
        assert (r["ok"], r["code"]) == (False, "changed") and not store.copies("crossdock")
        text = " ".join(c["text"] for c in r["changes"])
        for want in ("Aisle 3 is now closed.", "Forklift C is now broken down.", "Truck 2 now leaves at 14:20, it was 14:00.",
                     "The notes were added."):
            assert want in text
        assert len([c for c in r["changes"] if "Aisle 3" in c["text"]]) == 1        # each thing is told once
        rec = accept(h)["copy"]
        assert {c["text"] for c in r["changes"]} <= {c["text"] for c in rec["changes"]}
    run(go())


def test_loading_pallets_alone_does_not_hold_up_the_handover():
    async def go():
        s = make()
        await s.say("Move 6 pallets from shelf A to Truck 2")
        await s.step(20)
        a = build(s.fleet)
        while s.fleet.s.kpi["delivered"] < 2:
            await s.step()
        ch = compare(a, build(s.fleet))
        assert [c["key"] for c in ch] == ["loaded"] and changes_key(ch) == "none"
        s.event("breakdown", robot="forkliftA")
        await s.step(3)
        b = build(s.fleet)
        s.event("repair", robot="forkliftA")
        await s.step(3)
        assert any(c["text"] == "Forklift A is back in service." for c in compare(b, build(s.fleet)))
    run(go())


def test_after_a_restart_it_must_be_prepared_again(store):
    h = Handover(make(), store)
    post(h, "note", about="general", text="Still here", base=0)
    post(h, "prepare", name="Ana")
    h2 = Handover(make(), HandoverStore(store.root))
    v = h2.view()
    assert v["prepared"] is None and v["stale"]["by"] == "Ana" and v["notes"]["general"]["text"] == "Still here"
    assert post(h2, "accept", name="Ben", read=True, changes_key="none")["ok"] is False


# ------------------------------------------------------------------ files
def test_copy_ids_never_become_paths(store):
    (store.root).mkdir(parents=True, exist_ok=True)
    (store.root / "secret.json").write_text('{"facts": 1}')
    for cid in ("../secret", "..", "secret", "crossdock-0001/../../secret", "crossdock-1", "nosite-0001", "", None, 5,
                "crossdock-0001\n", "CROSSDOCK-0001", "crossdock-0001"):
        assert store.copy(cid) is None
    with pytest.raises(ValueError):
        store.folder("../x")


def test_an_edited_copy_is_noticed_and_a_damaged_draft_is_set_aside(store):
    h = Handover(make(), store)
    post(h, "prepare", name="Ana")
    cid = accept(h)["copy"]["id"]
    p = store.folder("crossdock") / f"{cid}.json"
    p.write_text(p.read_text().replace('"Ben"', '"Eve"'))
    assert store.copy(cid)["intact"] is False
    d = store.folder("crossdock") / "draft.json"
    d.write_text("{ half a fi")
    assert Handover(make(), HandoverStore(store.root)).view()["notes"] == {}
    assert [q.read_text() for q in d.parent.glob("draft-unreadable-*.json")] == ["{ half a fi"]


def test_a_full_disk_changes_nothing(store, monkeypatch):
    h = Handover(make(), store)
    post(h, "note", about="general", text="first", base=0)
    monkeypatch.setattr("fleetmind.agents.handover.os.replace", lambda *a: (_ for _ in ()).throw(OSError("disk full")))
    assert post(h, "note", about="general", text="second", base=1)["code"] == "disk"
    assert h.view()["notes"]["general"]["text"] == "first"
    post(h, "prepare", name="Ana")
    assert h.view()["prepared"] is None
    assert not list(store.folder("crossdock").glob("*.tmp")) and not list(store.folder("crossdock").glob(".*.tmp"))


def test_old_copies_are_capped(store, monkeypatch):
    monkeypatch.setattr("fleetmind.agents.handover.COPIES_KEEP", 3)
    h = Handover(make(), store)
    for _ in range(5):
        post(h, "prepare", name="Ana")
        assert accept(h)["ok"]
    assert sorted(p.stem for p in store.folder("crossdock").glob("crossdock-*.json")) == \
        ["crossdock-0003", "crossdock-0004", "crossdock-0005"]
    assert HandoverStore(store.root).copies("crossdock")[0]["id"] == "crossdock-0005"


# ------------------------------------------------------------------ chat and web
@pytest.mark.parametrize("text", ["prepare the handover", "Prepare the shift handover please", "handover", "I'm handing over my shift",
                                  "end of shift report", "hand over", "can you do the shift report?"])
def test_chat_understands_a_handover(text):
    assert parse_rules(text, {"pending": None}) == [{"action": "handover"}]


@pytest.mark.parametrize("text,action", [("Move 3 pallets from shelf A to truck 1", "move"), ("hold truck 2", "hold"),
                                         ("status", "status"), ("why?", "why")])
def test_handover_does_not_steal_other_commands(text, action):
    assert parse_rules(text, {"pending": None})[0]["action"] == action


def test_both_model_schemas_know_it_and_the_chat_answers_with_a_link():
    assert "handover" in ACTIONS and Intent(action="handover").action == "handover"
    props = _strict_schema()["properties"]["intents"]["items"]["properties"]
    assert "handover" in props["action"]["enum"]

    async def go():
        s = make()
        text = await s.say("prepare the handover")
        assert text == "The handover page is ready. " + one_line(build(s.fleet)) and "\n" not in text
        assert s.fleet.s.chat[-1]["meta"]["link"] == {"label": "Open the handover page", "href": "/handover"}
    run(go())


def test_web_routes(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from fleetmind.server.app import app
    monkeypatch.setenv("FLEETMIND_HANDOVER_DIR", str(tmp_path / "hd"))
    monkeypatch.setenv("FLEETMIND_BUS", "memory")
    monkeypatch.setenv("FLEETMIND_LAYOUT", "compact")
    with TestClient(app) as c:
        page = c.get("/handover")
        assert page.status_code == 200 and "handover.js" in page.text
        v = c.get("/api/handover").json()
        assert v["facts"]["site"]["id"] == "compact" and v["copies"] == []
        say = lambda **m: c.post("/api/handover", json={"site": "compact", **m}).json()
        assert say(type="note", about="general", text="<b>x</b>", base=0)["ok"]
        key = say(type="prepare", name="Ana")["changes_key"]
        cid = say(type="accept", name="Ben", read=True, changes_key=key)["copy"]["id"]
        assert c.get(f"/api/handover/{cid}").json()["notes"]["general"]["text"] == "<b>x</b>"
        assert c.get("/api/handover/compact-9999").status_code == 404
        assert c.get("/api/handover/..%2F..%2Fdraft").status_code == 404
        for raw in (b"", b"not json", b"[1]", b"\xff\xfe", b"[" * 5000):
            assert c.post("/api/handover", content=raw).json()["ok"] is False
        assert c.post("/api/handover", content=b"x" * 40000).status_code == 413
