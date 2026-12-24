"""Shift handover: the whole warehouse on one page, for the supervisor who takes over.

`build()` reads FleetMind's own picture (FleetState, the same one behind /api/state) and turns it into
plain lists, problems first, with one or two sentences on top. Rules only, no language model, and
nothing is guessed: what the system does not know is None and the page leaves it out or says so.

`Handover` adds what people bring: notes, the outgoing supervisor's "ready", and the incoming
supervisor's "I have read this", which freezes a dated copy. `HandoverStore` keeps notes and copies as
small JSON files, one folder per site, outside git (FLEETMIND_HANDOVER_DIR, default var/handover).

Names are typed, not checked: a copy records what people said, it is not a signature.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import time
import uuid
from datetime import datetime
from pathlib import Path

from ..layout import list_layouts
from .alerts import SEVERITY
from .reporter import _join as join
from .state import plural

VERSION = 1
NOTE_MAX = 1500          # characters in the general note
NOTE_LINES = 30
PIN_MAX = 200            # characters in a note pinned to a truck, an aisle or a forklift
NAME_MAX = 60
COPIES_KEEP = 1000       # accepted handovers kept per site, about 11 months at three a day
COPIES_LISTED = 60
DECISIONS_SHOWN = 6
COPY_ID = re.compile(r"([a-z0-9_-]{1,40})-(\d{4,6})")
_CONTROL = re.compile("[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]")


def default_dir() -> Path:
    here = os.environ.get("FLEETMIND_HANDOVER_DIR")
    return Path(here) if here else Path(__file__).resolve().parent.parent.parent / "var" / "handover"


# ====================================================================== facts
def _span(m: float) -> str:
    """Minutes as the alerts round them, never "0 min late"; hours once there is more than one."""
    n = max(1, round(abs(m)))
    return f"{n} min" if n < 60 else f"{n // 60} h" + (f" {n % 60} min" if n % 60 else "")


def _truck_facts(o, rank: int, t) -> dict:
    s = o.s
    left = t.remaining
    eta = t.forecast_eta if t.forecast_eta is not None else t.eta
    ready = s.clock.at(max(eta, s.tick)) if eta is not None and left and not t.hold else None
    margin = t.margin_min if left and not t.hold else None
    overdue = bool(left) and s.tick > t.departs_tick
    state = ("none" if not t.needed else "done" if not left else "hold" if t.hold else
             "late" if t.risk == "late" else "at_risk" if t.risk == "at_risk" else
             "unknown" if margin is None else "tight" if t.risk == "tight" else "ok")
    if state == "done":
        text = f"Loaded at {s.clock.at(t.done_tick)}" if t.done_tick is not None else "Loaded"
    else:
        text = {"none": "Nothing ordered", "hold": "On hold", "late": f"{_span(margin or 0)} late",
                "at_risk": "Under 1 min to spare", "unknown": "Not known yet",
                }.get(state) or f"{_span(margin)} to spare"
    shelves: dict[str, dict] = {}
    for x in s.open_tasks(t.id):
        d = shelves.setdefault(x.shelf, {"shelf": x.shelf, "waiting": 0, "carried": 0, "unreachable": 0})
        d["carried" if x.status == "picked" else "waiting"] += 1
        d["unreachable"] += int(x.unreachable and x.status != "picked")
    return {"id": t.id, "dock": t.dock, "loaded": t.loaded, "needed": t.needed, "left": left, "departs": t.departs,
            "ready": ready, "margin_min": margin, "risk": t.risk, "state": state, "text": text,
            "problem": state in ("late", "at_risk", "hold"), "overdue": overdue,
            "done_late_min": (s.clock.minutes(t.done_tick - t.departs_tick) or None)
            if state == "done" and t.done_tick is not None and t.done_tick > t.departs_tick else None,
            "team": [s.robots[r].short for r in s.robots
                     if any(q in s.tasks and s.tasks[q].truck == t.id for q in s.robots[r].queue)],
            "priority": rank, "work": [shelves[k] for k in sorted(shelves)]}


_TRUCK_ORDER = {"late": 0, "at_risk": 1, "hold": 2, "tight": 3, "unknown": 4, "ok": 4, "done": 5, "none": 6}


def _place_facts(o) -> list[dict]:
    s, out = o.s, []
    left = set(s.known_obstacles)

    def reporter(cells) -> dict:
        known = [s.blocks[c] for c in cells if c in s.blocks]
        first = min(known, key=lambda b: b["tick"], default=None)
        if first is None:
            return {"since": None, "since_tick": None, "by": None}
        r = s.robots.get(first["robot"] or "")
        return {"since": s.clock.at(first["tick"]), "since_tick": first["tick"],
                "by": f"{r.name}'s sensor" if r else "A supervisor"}

    for name, cells in o.closed_aisles.items():          # closed by a person
        mine = {tuple(c) for c in cells} & left
        if mine:
            left -= mine
            out.append({"key": f"aisle:{name}", "kind": "closed", "aisle": name, "where": name,
                        "squares": len(mine), **reporter(mine)})
    groups: dict[str, list] = {}
    for c in sorted(left):                                # squares a forklift found blocked
        name = s.aisle_of(c)
        groups.setdefault(f"aisle:{name}" if name else f"cell:{c[0]},{c[1]}", []).append(c)
    for key, cells in groups.items():
        name = s.aisle_of(cells[0])
        at = join([f"({x},{y})" for x, y in cells])
        out.append({"key": key, "kind": "blocked", "aisle": name, "where": f"{name} {at}" if name else f"Square {at}",
                    "squares": len(cells), **reporter(cells)})
    out.sort(key=lambda p: (p["kind"] != "closed", p["since_tick"] if p["since_tick"] is not None else 0, p["key"]))
    return out


def _robot_facts(o, r) -> dict:
    s = o.s
    warn = s.low_battery + s.rules["battery_warn_margin"]
    low = r.battery < warn or r.battery <= s.rules["battery_critical"]
    state = ("broken" if r.broken else "offline" if not r.online else "stuck" if r.stalled else
             "charging" if r.status == "charging" else "stopped" if r.paused or s.frozen else
             "to_charge" if r.wants_charge else "low" if low else "working" if r.load or r.queue else "idle")
    word = {"broken": "Broken down", "offline": "Offline", "stuck": "Not moving", "charging": "Charging",
            "stopped": "Stopped", "to_charge": "Going to charge", "low": "Low battery", "working": "Working",
            "idle": "Idle"}[state]
    entity = {"kind": "robot", "id": r.id}
    since = None
    if state in ("broken", "offline", "stuck"):
        rule = {"broken": "breakdown", "offline": "offline", "stuck": "stalled"}[state]
        a = s.alerts.get(rule, entity) or s.alerts.alerts.get(s.alerts.recent.get(s.alerts.key(rule, entity), ""))
        since = s.clock.at(a.first_tick) if a is not None else None
    carries = (r.load or {}).get("truck")
    door = next((t.id for t in s.trucks.values() if tuple(r.pos) in s.grid.drop_cells(t.dock)), None)
    job = None
    if state not in ("broken", "offline"):
        head = s.tasks.get(r.queue[0]) if r.queue else None
        k = f"pallet {r.job_text.split(' for ')[0]}" if r.job_text else "a pallet"
        if carries:
            job = f"Taking {k} to {carries}"
        elif head:
            job = f"Fetching {k} for {head.truck}, shelf {head.shelf}"
    detail = []
    if state == "broken" and r.fault:
        detail.append(r.fault)
    if state in ("broken", "offline"):
        if carries:
            detail.append(f"has a pallet for {carries} on its forks")
        detail.append("is in the way at the door" if door else "the others drive round it")
    text = ", ".join(detail)
    x, y = r.pos
    where = (f"{door}'s door ({x},{y})" if door else f"Charger ({x},{y})" if s.grid.at(tuple(r.pos)) == "c" else
             f"Its parking place ({x},{y})" if tuple(r.pos) == tuple(r.home) else s.place(r.pos))
    return {"id": r.id, "name": r.name, "short": r.short, "state": state, "word": word, "since": since,
            "problem": state in ("broken", "offline", "stuck", "low"), "low": low and state != "charging",
            "battery": int(r.battery + 0.5),   # half up, as the control room shows it
            "last_report": s.clock.at(r.last_seen) if not r.online else None,
            "where": where[:1].upper() + where[1:], "carries": carries, "job": job,
            "detail": text[:1].upper() + text[1:] if text else None}


_ROBOT_ORDER = {k: i for i, k in enumerate(
    ("broken", "offline", "stuck", "low", "stopped", "to_charge", "charging", "working", "idle"))}


def _alert_facts(s) -> tuple[list[dict], list[dict]]:
    alerts = []
    for aid in s.alerts.open.values():
        a = s.alerts.alerts[aid]
        sg = s.alerts.suggestions.get(a.suggestion or "")
        alerts.append({"id": a.id, "rule": a.rule, "severity": a.severity, "title": a.title, "detail": a.detail,
                       "entity": {"kind": a.entity.get("kind"), "id": a.entity.get("id")},
                       "since": s.clock.at(a.first_tick), "since_tick": a.first_tick, "seen": a.state == "acked",
                       "suggestion": {"id": sg.id, "label": sg.label} if sg and sg.state == "open" else None})
    alerts.sort(key=lambda a: (-SEVERITY[a["severity"]], a["seen"], a["since_tick"], a["id"]))
    shown = {a["suggestion"]["id"] for a in alerts if a["suggestion"]}
    loose = [{"id": sg.id, "label": sg.label, "text": sg.text, "since": s.clock.at(sg.created)}
             for sg in s.alerts.suggestions.values() if sg.state == "open" and sg.id not in shown]
    return alerts, loose


# decisions worth telling the next person: timeline title -> sentence from the row's detail
DECISIONS = {
    "Aisle closed by supervisor": lambda d: f"{d} closed", "Aisle reopened": lambda d: f"{d} reopened",
    "Square reopened": lambda d: f"{d[:1].upper() + d[1:]} reopened",
    "Priority changed": lambda d: f"Loading order changed: {d}",
    "Truck on hold": lambda d: f"{d} put on hold", "Truck resumed": lambda d: f"{d} loading again",
    "Departure set": lambda d: d.replace(" leaves at", " now leaves at"), "Truck delayed": lambda d: f"{d}",
    "Order cancelled": lambda d: f"Cancelled {d}", "Team widened": lambda d: f"More forklifts on {d}",
    "Fleet stop": lambda d: "Every forklift stopped", "Fleet resumed": lambda d: "Forklifts started again",
    "Charge requested": lambda d: f"{d} sent to charge", "Pallets reassigned": lambda d: f"Pallets given to others: {d}",
    "Autonomy changed": lambda d: f"What FleetMind does on its own: {d}", "Undone": lambda d: f"Undone: {d}",
    "Map edited": lambda d: f"Floor map edited: {d}",
}
HAPPENED = (re.compile(r"(.+ broke down)"), re.compile(r"(.+) went silent"), re.compile(r"(.+ is (?:repaired|back online))"),
            re.compile(r"Obstacle detected at (.+)"), re.compile(r"(.+ fully loaded)"))


class _Log:
    """Reads the decision history once, row by row, and keeps what a handover needs from it."""

    def __init__(self):
        self.pos = 0
        self.by: dict[int, str] = {}           # run -> who asked for it
        self.rows: list[dict] = []
        self.first: dict[str, str] = {}        # truck -> who last put it first

    def read(self, s) -> None:
        hist = s.history["timeline"]
        for row in hist[self.pos:]:
            title, run, agent = row["title"], row["run"], row["agent"]
            detail = row.get("detail") or ""
            if run is not None:
                if title in ("Understood instruction", "Supervisor accepted a suggestion"):
                    self.by[run] = "A supervisor"
                elif agent == "advisor" and title.startswith("Acted"):
                    self.by[run] = "FleetMind"
            by = self.by.get(run, "FleetMind") if run is not None else "A supervisor"
            if title == "Priority changed":
                self.first[detail.split(" first")[0]] = by
            elif title == "New loading job":
                self.first.setdefault(detail.split(" to ")[-1].split(",")[0], by)
            if title in DECISIONS and agent != "advisor":
                self.rows.append({"tick": row["tick"], "time": row["time"], "text": DECISIONS[title](detail),
                                  "by": by if title != "Map edited" else None})
                continue
            if title.startswith("Alert"):                  # the alert about it, not the thing itself
                continue
            for i, rx in enumerate(HAPPENED):
                m = rx.fullmatch(title)
                if m and agent in ("monitor", "reporter"):
                    text = m[1] + (" went offline" if i == 1 else " found blocked" if i == 3 else "")
                    self.rows.append({"tick": row["tick"], "time": row["time"],
                                      "text": text[:1].upper() + text[1:], "by": None})
                    break
        self.pos = len(hist)


def _settings(o, log: _Log, running: bool = True) -> list[dict]:
    """Only what differs from normal. An empty list means everything is as usual."""
    s, out = o.s, []
    if s.frozen:
        out.append({"key": "frozen", "text": "Every forklift is stopped until someone says \"resume all\"."})
    for family, level in s.autonomy.items():
        if level != "suggest":
            what = {"deadline": "loading order and team sizes", "charging": "charging"}.get(family, family)
            out.append({"key": f"autonomy:{family}", "text": f"FleetMind decides {what} on its own "
                        + ("and tells you." if level == "notify" else "without a message.")})
    planned = {t["id"]: t["departs"] for t in s.layout["trucks"]}
    for t in s.trucks_by_priority():
        if t.departs != planned.get(t.id):
            out.append({"key": f"departs:{t.id}", "text": f"{t.id} leaves at {t.departs}, not {planned.get(t.id)} as planned."})
        if not t.remaining:
            continue
        if t.pinned:
            who = log.first.get(t.id)
            out.append({"key": f"first:{t.id}", "text": f"{t.id} was moved to the front of the loading order"
                        + (f" by {'FleetMind' if who == 'FleetMind' else 'a supervisor'}." if who else ".")})
        if t.late:
            out.append({"key": f"last:{t.id}", "text": f"{t.id} was marked late, so it loads last."})
        team = [s.jobs[j].forklifts for j in {x.job for x in s.open_tasks(t.id)} if j in s.jobs and s.jobs[j].forklifts]
        if team and o.team_limit(t):
            out.append({"key": f"team:{t.id}", "text": f"{t.id} uses at most {plural(max(team), 'forklift')}, as ordered."})
    if s.grid.version:
        out.append({"key": "map", "text": f"The floor map was edited ({plural(s.grid.version, 'change')})."})
    if not running:
        out.append({"key": "paused", "text": "The simulation is paused, so the warehouse clock stands still."})
    return out


def _shift(o, log: _Log, since_tick: int, busy_before: int) -> dict:
    s = o.s
    span = s.tick - since_tick
    busy = sum(r.busy_ticks for r in s.robots.values()) - busy_before
    after = lambda tick: tick > since_tick or since_tick == 0      # what the last handover counted is not counted twice
    raised = [a for a in s.alerts.alerts.values() if after(a.first_tick) and SEVERITY[a.severity] >= 1]
    cleared = sum(1 for a in raised if a.state == "resolved")
    ordered = [t for t in s.trucks.values() if t.needed]
    done = [t for t in ordered if not t.remaining and t.done_tick is not None and after(t.done_tick)]
    figures = [{"key": "loaded", "value": sum(1 for d in s.deliveries if after(d)), "label": "pallets loaded"},
               {"key": "trucks", "value": len(done), "of": len(ordered), "label": "trucks finished"},
               {"key": "problems", "value": len(raised), "cleared": cleared, "label": "warnings raised"}]
    if span > 0:
        figures.append({"key": "busy", "value": round(100 * busy / (span * len(s.robots))), "unit": "%",
                        "label": "of forklift time in use"})
    rows = [r for r in log.rows if after(r["tick"])]
    return {"since": s.clock.at(since_tick), "since_tick": since_tick, "whole": since_tick == 0, "figures": figures,
            "decisions": [{k: r[k] for k in ("time", "text", "by")} for r in rows[-DECISIONS_SHOWN:]],
            "decisions_total": len(rows)}


def build(o, site: dict | None = None, log: _Log | None = None, since_tick: int = 0, busy_before: int = 0,
          running: bool = True) -> dict:
    """The whole warehouse as lists, problems first, from FleetMind's own state."""
    s = o.s
    log = log or _Log()
    log.read(s)
    trucks = [_truck_facts(o, i + 1, t) for i, t in enumerate(s.trucks_by_priority())]
    trucks.sort(key=lambda t: (_TRUCK_ORDER[t["state"]], t["margin_min"] if t["state"] in ("late", "at_risk") else 0,
                               t["priority"]))
    robots = sorted((_robot_facts(o, r) for r in s.robots.values()), key=lambda r: (_ROBOT_ORDER[r["state"]], r["name"]))
    alerts, loose = _alert_facts(s)
    facts = {"v": VERSION, "site": site or {"id": s.layout.get("id"), "name": s.layout.get("name")},
             "tick": s.tick, "time": s.now(), "frozen": s.frozen, "bus_ok": bool(getattr(o.bus, "ok", True)),
             "trucks": trucks, "places": _place_facts(o), "robots": robots, "alerts": alerts, "suggestions": loose,
             "settings": _settings(o, log, running), "shift": _shift(o, log, since_tick, busy_before),
             "aisles": [a["name"] for a in s.layout.get("aisles", [])]}
    facts["summary"] = summarise(facts)
    return facts


# ====================================================================== the sentences on top
def _names(items: list[str], kind: str) -> str:
    """["Truck 2", "Truck 4"] -> "Trucks 2 and 4"."""
    if len(items) > 1 and all(x.startswith(kind + " ") for x in items):
        return f"{kind}s {join([x[len(kind) + 1:] for x in items])}"
    return join(items)


def summarise(f: dict) -> dict:
    """What the next supervisor needs to know, in one lead sentence and at most three short ones.

    {"level": bad | warn | ok, "lines": [...]}. Worst first: what stops the whole site, then trucks
    that miss their departure, then places and forklifts that are out, then what waits for an answer."""
    bad: list[str] = []
    warn: list[str] = []
    robots, trucks = f["robots"], f["trucks"]
    out = [r for r in robots if r["state"] in ("broken", "offline")]
    if not f["bus_ok"]:
        bad.append("Forklifts get no new orders: the message broker is not answering.")
    if f["frozen"]:
        bad.append("Every forklift is stopped.")
    if robots and len(out) == len(robots):
        bad.append("No forklift can work: every one is broken down or offline.")
        out = []
    late = [t for t in trucks if t["state"] == "late"]
    gone = [t for t in late if t["overdue"]]
    soon = [t for t in late if not t["overdue"]]
    if gone:
        t = gone[0]
        bad.append(f"{t['id']} should have left at {t['departs']} and still needs {plural(t['left'], 'pallet')}."
                   if len(gone) == 1 else f"{_names([x['id'] for x in gone], 'Truck')} should have left and are not loaded yet.")
    if len(soon) == 1:
        bad.append(f"{soon[0]['id']} will leave {_span(soon[0]['margin_min'])} late unless you act.")
    elif len(soon) == 2:
        bad.append(f"{soon[0]['id']} will leave {_span(soon[0]['margin_min'])} late and {soon[1]['id']} "
                   f"{_span(soon[1]['margin_min'])} late unless you act.")
    elif soon:
        bad.append(f"{len(soon)} trucks will leave late unless you act, {soon[0]['id']} by {_span(soon[0]['margin_min'])}.")
    if len(out) == 1:
        bad.append(f"{out[0]['name']} is {'broken down' if out[0]['state'] == 'broken' else 'offline'}.")
    elif out:
        bad.append(f"{_names([r['name'] for r in out], 'Forklift')} are out." if len(out) <= 3 else
                    f"{len(out)} of {len(robots)} forklifts are out.")
    shut = []
    for kind in ("closed", "blocked"):
        named = sorted({p["aisle"] or p["where"] for p in f["places"] if p["kind"] == kind}, key=lambda x: (len(x), x))
        if named:
            shut.append(f"{_names(named, 'Aisle')} {'is' if len(named) == 1 else 'are'} {kind}" if len(named) <= 3 else
                        f"{len(named)} places are {kind}")
    if shut:
        warn.append(join(shut).replace(" and Square", " and square") + ".")
    tight = [t["id"] for t in trucks if t["state"] == "at_risk"]
    if tight:
        warn.append(f"{_names(tight, 'Truck')} {'has' if len(tight) == 1 else 'have'} less than a minute to spare.")
    for t in (t for t in trucks if t["state"] == "hold"):
        warn.append(f"{t['id']} is on hold with {plural(t['left'], 'pallet')} to load.")
    stuck = [r["name"] for r in robots if r["state"] == "stuck"]
    if stuck:
        warn.append(f"{_names(stuck, 'Forklift')} {'has' if len(stuck) == 1 else 'have'} stopped moving.")
    for r in (r for r in robots if r["state"] == "low"):
        warn.append(f"{r['name']} is at {r['battery']}% battery and not sent to charge.")
    told = {("truck", t["id"]) for t in trucks if t["problem"]} | {("robot", r["id"]) for r in robots if r["problem"]}
    other = [a for a in f["alerts"] if SEVERITY[a["severity"]] >= 1 and not a["seen"] and a["rule"] != "bus_down"
             and a["rule"] != "aisle_blocked" and (a["entity"]["kind"], a["entity"]["id"]) not in told
             and not (a["rule"] == "backlog" and (f["frozen"] or bad))]
    warn += [f"{a['title']}." for a in other]
    lines = bad + warn
    if lines:
        if len(lines) > 4:
            n = len(lines) - 3
            lines = lines[:3] + [f"{n} more in the lists below."]
        return {"level": "bad" if bad else "warn", "lines": lines}
    # nothing is wrong: say so, and what that rests on
    left = [t for t in trucks if t["left"]]
    unsure = [t for t in left if t["state"] == "unknown"]
    ordered = [t for t in trucks if t["needed"]]
    if unsure:
        second = f"{_names([t['id'] for t in unsure], 'Truck')} {'has' if len(unsure) == 1 else 'have'} no expected time yet."
    elif left:
        second = (f"{left[0]['id']} is still loading and on time." if len(left) == 1 else
                  f"{len(left)} trucks are still loading, all on time.")
    elif ordered:
        second = "Every ordered pallet is loaded."
    else:
        second = "No pallets are ordered."
    return {"level": "ok", "lines": ["Nothing is wrong right now.",
                                     f"{second} All aisles are open and all {len(robots)} forklifts are in service."]}


def one_line(f: dict) -> str:
    return " ".join(f["summary"]["lines"])


# ====================================================================== what changed since it was prepared
def compare(a: dict, b: dict, notes_a: dict | None = None, notes_b: dict | None = None) -> list[dict]:
    """Differences between two handovers that the incoming person should hear about: [{key, text}].
    Pallets being loaded are normal and come last as one line, without a say in `changes_key`."""
    out: list[dict] = []
    add = lambda key, text: out.append({"key": key, "text": text})
    if a["frozen"] != b["frozen"]:
        add(f"frozen:{b['frozen']}", "Every forklift was stopped." if b["frozen"] else "The forklifts started again.")
    old = {t["id"]: t for t in a["trucks"]}
    for t in b["trucks"]:
        p = old.get(t["id"])
        if p is None:
            continue
        i, was, now = t["id"], p["state"], t["state"]
        if t["departs"] != p["departs"]:
            add(f"departs:{i}:{t['departs']}", f"{i} now leaves at {t['departs']}, it was {p['departs']}.")
        if t["needed"] != p["needed"]:
            d = t["needed"] - p["needed"]
            add(f"needed:{i}:{t['needed']}", f"{plural(abs(d), 'pallet')} {'added to' if d > 0 else 'taken off'} {i}.")
        if was != now:
            text = {"late": f"{i} is now {t['text']}.", "at_risk": f"{i} now has less than a minute to spare.",
                    "hold": f"{i} was put on hold.", "done": f"{i} is fully loaded."}.get(now)
            if text is None and was in ("late", "at_risk", "hold") and now in ("ok", "tight"):
                text = f"{i} is loading again." if was == "hold" else f"{i} is back on time, {t['text']}."
            if text:
                add(f"truck:{i}:{now}", text)
        elif now == "late" and abs(t["margin_min"] - p["margin_min"]) >= 5:
            add(f"truck:{i}:late:{round(t['margin_min'] / 5)}", f"{i} is now {t['text']}, it was {p['text']}.")
    oldp, newp = {p["key"]: p for p in a["places"]}, {p["key"]: p for p in b["places"]}
    for k, p in newp.items():
        q = oldp.get(k)
        if q is None or q["kind"] != p["kind"]:
            add(f"place:{k}:{p['kind']}", f"{p['where']} is now {p['kind']}.")
        elif q["squares"] < p["squares"]:
            add(f"place:{k}:{p['squares']}", f"More of {p['aisle'] or p['where']} is blocked: {p['where']}.")
    for k, p in oldp.items():
        if k not in newp:
            add(f"place:{k}:open", f"{p['where']} is open again.")
    oldr = {r["id"]: r for r in a["robots"]}
    for r in b["robots"]:
        was = oldr.get(r["id"], {}).get("state")
        if was == r["state"]:
            continue
        if r["problem"]:
            add(f"robot:{r['id']}:{r['state']}", f"{r['name']} is now {r['word'].lower()}." if r["state"] != "low" else
                f"{r['name']} is now low on battery, {r['battery']}%.")
        elif was in ("broken", "offline", "stuck"):
            add(f"robot:{r['id']}:back", f"{r['name']} is back in service.")
    told = {("truck", t["id"]) for t in b["trucks"] if t["problem"]} | {("robot", r["id"]) for r in b["robots"] if r["problem"]}
    olda = {x["id"] for x in a["alerts"]}
    for x in b["alerts"]:
        if x["id"] not in olda and SEVERITY[x["severity"]] >= 1 and x["rule"] != "aisle_blocked" and \
                (x["entity"]["kind"], x["entity"]["id"]) not in told:
            add(f"alert:{x['id']}", f"New alert: {x['title']}.")
    olds, news = {x["key"]: x["text"] for x in a["settings"]}, {x["key"]: x["text"] for x in b["settings"]}
    for k, text in news.items():
        if olds.get(k) != text and k not in ("frozen", "paused") and not k.startswith("departs:"):
            add(f"setting:{k}:{text}", text)
    for k, text in olds.items():
        if k not in news and k.startswith(("autonomy:", "first:", "last:")):
            t = next((t for t in b["trucks"] if k.endswith(":" + t["id"])), None)
            if t is None or t["left"]:                     # a loaded truck needs no place in the order
                add(f"setting:{k}:gone", f"No longer true: {text}")
    if notes_a is not None and notes_b is not None:
        for k in sorted(set(notes_a) | set(notes_b)):
            x, y = (notes_a.get(k) or {}).get("text"), (notes_b.get(k) or {}).get("text")
            if x != y:
                about = "The notes" if k == "general" else f"The note on {note_name(k, b)}"
                add(f"note:{k}:{hashlib.sha256((y or '').encode()).hexdigest()[:8]}",
                    f"{about} {'was' if k != 'general' else 'were'} {'removed' if not y else 'changed' if x else 'added'}.")
    before, now = sum(t["loaded"] for t in a["trucks"]), sum(t["loaded"] for t in b["trucks"])
    if now > before:
        add("loaded", f"{plural(now - before, 'pallet')} loaded.")
    return out


def changes_key(changes: list[dict]) -> str:
    """Names the set of changes a person has seen, so nobody accepts one they have not."""
    keys = sorted(c["key"] for c in changes if c["key"] != "loaded")
    return hashlib.sha256("\n".join(keys).encode()).hexdigest()[:12] if keys else "none"


def note_name(key: str, f: dict) -> str:
    kind, _, ref = key.partition(":")
    return next((r["name"] for r in f["robots"] if r["id"] == ref), ref) if kind == "robot" else ref


# ====================================================================== files
def clean_text(value, limit: int, what: str, lines: int = 1) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{what} must be text")
    text = value.replace("\r\n", "\n").replace("\r", "\n").encode("utf-8", "ignore").decode("utf-8")
    text = _CONTROL.sub("", text)
    if lines == 1:
        text = re.sub(r"\s+", " ", text)
    text = text.strip()
    if len(text) > limit:
        raise ValueError(f"{what} can have {limit} characters at most, this has {len(text)}")
    if text.count("\n") >= lines:
        raise ValueError(f"{what} can have {lines} lines at most")
    return text


def _digest(rec: dict) -> str:
    body = json.dumps({k: v for k, v in rec.items() if k != "digest"}, sort_keys=True, ensure_ascii=True)
    return hashlib.sha256(body.encode()).hexdigest()


class HandoverStore:
    """One folder per site: draft.json (notes, "ready") and one numbered file per accepted handover.
    File names are made here from a known site id and a number, never from what someone typed."""

    def __init__(self, root: Path | str | None = None):
        self.root = Path(root) if root else default_dir()
        self._lists: dict[str, list[dict]] = {}

    def folder(self, site: str) -> Path:
        if site not in {l["id"] for l in list_layouts()}:
            raise ValueError("unknown warehouse")
        return self.root / site

    def _write(self, path: Path, data: dict) -> None:
        """Whole or not at all: a crash or a full disk leaves the previous file as it was."""
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.stem}-{uuid.uuid4().hex[:8]}.tmp")
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(data, fh, ensure_ascii=True, indent=1)
                fh.flush()
                os.fsync(fh.fileno())
            for wait in (0.02, 0.05, 0.1, None):           # Windows: a virus scanner may hold the old file a moment
                try:
                    os.replace(tmp, path)
                    return
                except PermissionError:
                    if wait is None:
                        raise
                    time.sleep(wait)
        finally:
            tmp.unlink(missing_ok=True)

    # ---- draft
    def draft(self, site: str) -> dict:
        path = self.folder(site) / "draft.json"
        try:
            d = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(d, dict) and isinstance(d.get("notes"), dict):
                return {"notes": {k: v for k, v in d["notes"].items() if isinstance(v, dict) and isinstance(v.get("text"), str)},
                        "prepared": d["prepared"] if isinstance(d.get("prepared"), dict) else None}
            raise ValueError("not a handover draft")
        except FileNotFoundError:
            pass
        except (ValueError, OSError) as e:                 # damaged by hand: set it aside, never overwrite it
            print("handover draft unreadable:", repr(e))
            try:
                os.replace(path, path.with_name(f"draft-unreadable-{uuid.uuid4().hex[:8]}.json"))
            except OSError:
                pass
        return {"notes": {}, "prepared": None}

    def save_draft(self, site: str, draft: dict) -> None:
        self._write(self.folder(site) / "draft.json", {"v": VERSION, **draft})

    # ---- accepted copies
    def _files(self, site: str) -> list[tuple[int, Path]]:
        out = []
        for p in self.folder(site).glob(f"{site}-*.json"):
            m = COPY_ID.fullmatch(p.stem)
            if m and m[1] == site:
                out.append((int(m[2]), p))
        return sorted(out)

    def copies(self, site: str) -> list[dict]:
        """Newest first: {id, time, at, outgoing, incoming, lead}."""
        if site not in self._lists:
            rows = []
            for _, p in self._files(site)[-COPIES_LISTED:]:
                try:
                    rows.append(self._row(json.loads(p.read_text(encoding="utf-8"))))
                except (ValueError, KeyError, TypeError, OSError) as e:
                    print("handover copy unreadable:", p.name, repr(e))
            self._lists[site] = rows[::-1]
        return self._lists[site]

    @staticmethod
    def _row(rec: dict) -> dict:
        return {"id": rec["id"], "time": rec["accepted"]["time"], "at": rec["accepted"]["at"],
                "outgoing": rec["prepared"]["by"], "incoming": rec["accepted"]["by"],
                "lead": rec["facts"]["summary"]["lines"][0]}

    def freeze(self, site: str, rec: dict) -> dict:
        files = self._files(site)
        n = (files[-1][0] if files else 0) + 1
        rec = {"id": f"{site}-{n:04d}", **rec}
        rec["digest"] = _digest(rec)
        path = self.folder(site) / f"{rec['id']}.json"
        if path.exists():
            raise FileExistsError(path.name)
        self._write(path, rec)
        for _, old in files[:max(0, len(files) + 1 - COPIES_KEEP)]:
            old.unlink(missing_ok=True)
        rows = self.copies(site)
        if not rows or rows[0]["id"] != rec["id"]:
            rows.insert(0, self._row(rec))
        del rows[COPIES_LISTED:]
        return rec

    def copy(self, cid) -> dict | None:
        m = COPY_ID.fullmatch(cid) if isinstance(cid, str) else None
        if not m:
            return None
        try:
            rec = json.loads((self.folder(m[1]) / f"{cid}.json").read_text(encoding="utf-8"))
        except (ValueError, OSError):
            return None
        return {**rec, "intact": rec.get("digest") == _digest(rec)}


# ====================================================================== the live handover of one warehouse
class Handover:
    """One running warehouse's handover: live facts, notes, sign-off. Made anew with every Simulation."""

    def __init__(self, sim, store: HandoverStore | None = None):
        self.sim = sim
        self.store = store or HandoverStore()
        self.site = {"id": sim.layout_id, "name": sim.layout["name"]}
        self.session = uuid.uuid4().hex[:12]
        self.log = _Log()
        self.since = (0, 0)                         # tick and busy ticks when the running shift began
        self.draft = self.store.draft(sim.layout_id)

    # ---- views
    def facts(self, running: bool = True) -> dict:
        f = build(self.sim.fleet, self.site, self.log, *self.since, running=running)
        f["at"] = datetime.now().astimezone().isoformat(timespec="seconds")
        return f

    def view(self, running: bool = True) -> dict:
        f = self.facts(running)
        p = self.draft["prepared"]
        out = {"ok": True, "session": self.session, "facts": f, "notes": self.draft["notes"], "prepared": None,
               "stale": None, "changes": [], "changes_key": "none", "copies": self.store.copies(self.site["id"]),
               "limits": {"note": NOTE_MAX, "lines": NOTE_LINES, "pin": PIN_MAX, "name": NAME_MAX}}
        if p and p.get("session") != self.session:
            out["stale"] = {"by": p.get("by"), "time": p.get("time"), "at": p.get("at")}
        elif p:
            out["prepared"] = {k: p[k] for k in ("by", "time", "at")}
            out["changes"] = compare(p["facts"], f, p["notes"], self.draft["notes"])
            out["changes_key"] = changes_key(out["changes"])
        return out

    # ---- actions
    def targets(self) -> set[str]:
        s = self.sim.fleet.s
        return ({"general"} | {f"truck:{t}" for t in s.trucks} | {f"robot:{r}" for r in s.robots}
                | {f"aisle:{a['name']}" for a in s.layout.get("aisles", [])})

    def act(self, msg: dict, running: bool = True) -> dict:
        """One entry point: {"type": note|last_notes|prepare|unprepare|accept, "site": ..., ...}."""
        if not isinstance(msg, dict):
            return {"ok": False, "error": "a message must be a JSON object with a type"}
        if msg.get("site") != self.site["id"]:
            return {"ok": False, "code": "site", "error": f"The control room now shows {self.site['name']}. Nothing was saved."}
        do = {"note": self._note, "last_notes": self._last_notes, "prepare": self._prepare,
              "unprepare": self._unprepare, "accept": self._accept}.get(msg.get("type") if isinstance(msg.get("type"), str) else "")
        if do is None:
            return {"ok": False, "error": "unknown action"}
        before = self.draft
        try:
            return do(msg, running)
        except ValueError as e:
            return {"ok": False, "error": str(e)[:1].upper() + str(e)[1:] + "."}
        except OSError as e:
            self.draft = before                            # what is shown is what is on disk
            print("handover not saved:", repr(e))
            return {"ok": False, "code": "disk", "error": "The computer could not save this. Nothing was changed."}

    def _save(self, **change) -> None:
        draft = {**self.draft, **change}
        self.store.save_draft(self.site["id"], draft)
        self.draft = draft

    def _note(self, msg: dict, running: bool) -> dict:
        key = msg.get("about")
        if not isinstance(key, str) or key not in self.targets():
            raise ValueError("there is no such truck, aisle or forklift here")
        text = (clean_text(msg.get("text"), NOTE_MAX, "the notes", NOTE_LINES) if key == "general" else
                clean_text(msg.get("text"), PIN_MAX, "a note on one line"))
        cur = self.draft["notes"].get(key) or {"text": "", "rev": 0}
        base = msg.get("base")
        if text == cur["text"]:
            return {"ok": True, "about": key, "note": cur}
        if isinstance(base, int) and not isinstance(base, bool) and base != cur["rev"]:
            return {"ok": False, "code": "conflict", "about": key, "note": cur,
                    "error": "Someone changed this note on another screen."}
        note = {"text": text, "rev": cur["rev"] + 1, "time": self.sim.fleet.s.now()}
        notes = {**self.draft["notes"], key: note}          # an emptied note keeps its rev, so an old page can't undo it
        self._save(notes=notes)
        return {"ok": True, "about": key, "note": note}

    def _last_notes(self, msg: dict, running: bool) -> dict:
        rows = self.store.copies(self.site["id"])
        last = self.store.copy(rows[0]["id"]) if rows else None
        if last is None:
            raise ValueError("there is no earlier handover here")
        if any(n["text"] for n in self.draft["notes"].values()):
            raise ValueError("there are already new notes")
        now, known = self.sim.fleet.s.now(), self.targets()
        revs = {k: n["rev"] for k, n in self.draft["notes"].items()}
        notes = {k: {"text": n["text"], "rev": revs.get(k, 0) + 1, "time": now}
                 for k, n in last["notes"].items() if k in known and n["text"]}
        self._save(notes={**self.draft["notes"], **notes})
        return self.view(running)

    def _stamp(self, name) -> dict:
        by = clean_text(name, NAME_MAX, "a name")
        if not by:
            raise ValueError("type a name first")
        return {"by": by, "time": self.sim.fleet.s.now(), "at": datetime.now().astimezone().isoformat(timespec="seconds")}

    def _prepare(self, msg: dict, running: bool) -> dict:
        who = self._stamp(msg.get("name"))
        self._save(prepared={**who, "session": self.session, "facts": self.facts(running), "notes": self.draft["notes"]})
        return self.view(running)

    def _unprepare(self, msg: dict, running: bool) -> dict:
        self._save(prepared=None)
        return self.view(running)

    def _accept(self, msg: dict, running: bool) -> dict:
        p = self.draft["prepared"]
        if not p or p.get("session") != self.session:
            raise ValueError("the outgoing supervisor has to finish it first")
        who = self._stamp(msg.get("name"))
        if msg.get("read") is not True:
            raise ValueError("tick \"I have read this\" first")
        view = self.view(running)
        if msg.get("changes_key") != view["changes_key"]:
            return {**view, "ok": False, "code": "changed",
                    "error": "Something changed while you were reading. Look at the changes, then accept again."}
        rec = self.store.freeze(self.site["id"], {
            "v": VERSION, "site": self.site, "facts": view["facts"], "notes": {k: n for k, n in self.draft["notes"].items() if n["text"]},
            "prepared": {k: p[k] for k in ("by", "time", "at")}, "accepted": who, "changes": view["changes"]})
        s = self.sim.fleet.s
        self.since = (s.tick, sum(r.busy_ticks for r in s.robots.values()))
        # the copy is safe: the next shift starts clean (revs go on, so a page left open can't bring old notes back)
        self.draft = {"notes": {k: {**n, "text": "", "rev": n["rev"] + 1} for k, n in self.draft["notes"].items()},
                      "prepared": None}
        try:
            self.store.save_draft(self.site["id"], self.draft)
        except OSError as e:
            print("handover draft not cleared:", repr(e))
        s.log("reporter", "Shift handed over", f"{p['by']} to {who['by']}, copy {rec['id']}", "good")
        return {"ok": True, "copy": {**rec, "intact": True}}
