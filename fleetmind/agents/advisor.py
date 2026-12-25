"""Advisor Agent: looks ahead and speaks up before things go wrong.

It runs beside the command loop, once per simulation step, never on the message drain: the
cheap rules every step (battery, stalls, silence, blocked aisles, backlog, anomalies) and the
forecast every few steps (a dry run of the planner's queueing model: no plan is committed).
Detection is plain Python rules; the language model is never asked whether something is wrong.

What it finds becomes an alert (alerts.py), often with a one-click suggestion. Whether FleetMind
then only suggests, acts and says so, or acts quietly, follows the supervisor's autonomy level for
that family of moves (deadline, charging). Breakdowns and offline forklifts keep their automatic
handling in the Orchestrator.
"""
from __future__ import annotations

import time
from collections import deque

from .alerts import SEVERITY, Alert, AlertManager
from . import whatif
from .state import plural
from .trace import th

FAMILIES = ("deadline", "charging")
LEVELS = ("suggest", "notify", "auto")


def robot_entity(r) -> dict:
    return {"kind": "robot", "id": r.id, "name": r.name, "cell": list(r.pos)}


def place_entity(s, cell) -> dict:
    """An obstacle's alert is about its named aisle when it has one, else about the square."""
    name = s.aisle_of(tuple(cell))
    return ({"kind": "aisle", "id": name, "cell": list(cell)} if name else
            {"kind": "cell", "id": f"{cell[0]},{cell[1]}", "cell": list(cell)})


class AdvisorAgent:
    def __init__(self, orch):
        self.o = orch
        self.s = orch.s
        self.alerts: AlertManager = orch.s.alerts
        self.rules = self.alerts.rules
        self.last_tick = -1
        self.last_forecast = -10 ** 9
        self.every = max(1, int(self.rules["advisor_every_ticks"]))
        self.times: deque[float] = deque(maxlen=300)          # ms per advisor run
        self.forecast_times: deque[float] = deque(maxlen=300)  # ms per forecast
        self.last_auto_act = -10 ** 9
        self.last_summary_tick = 0
        self.last_summary_delivered = 0
        self.last_nudge = -10 ** 9
        self.busy_marks: deque[tuple[int, int]] = deque(maxlen=400)   # (tick, total busy ticks)
        self.near: dict[tuple, deque] = {}                     # cell -> ticks of head-on meetings
        self._job_index: dict[str, tuple[int, int]] = {}
        self._job_index_n = -1
        self._told: set[str] = set()                           # alerts already announced in the chat
        self._dl: dict[str, dict] = {}                         # truck -> deadline moves being played out
        self._asked_closed: dict[str, int] = {}                # aisle -> closure already asked about
        self.whatif_times: list[float] = []
        self.dirty = True                                      # a plan changed: forecast soon

    # ================================================================ scheduling
    def ticks(self, minutes: float) -> int:
        return max(1, round(minutes * 60 / self.s.phys.tick_s))

    def run(self) -> None:
        """Called by the server loop and the test harness after the drain. Cheap when nothing changed."""
        s = self.s
        self.bus_rule()
        if s.tick == self.last_tick:
            if self.dirty:
                # a new plan between two steps (at 1x a step takes seconds, on pause it never comes):
                # Trucks must show the ready times the reply just named. The rules wait for the step.
                self.forecast()
                self.dirty = False
                for t in s.trucks.values():
                    s.update_risk(t)
                self.robot_extras()
                s.chips = self.chips()
            return
        self.last_tick = s.tick
        t0 = time.perf_counter()
        if self.dirty or s.tick - self.last_forecast >= self.every:
            f0 = time.perf_counter()
            self.forecast()
            ms = (time.perf_counter() - f0) * 1000
            self.forecast_times.append(ms)
            self.last_forecast, self.dirty = s.tick, False
            # time-box: if the forecast gets expensive (a huge backlog), run it less often
            budget = self.rules["advisor_budget_ms"]
            base = max(1, int(self.rules["advisor_every_ticks"]))
            if ms > budget:
                self.every = min(self.o._refresh_ticks(), self.every * 2)
            elif ms < budget / 3 and self.every > base:
                self.every = max(base, self.every // 2)
        for t in s.trucks.values():
            s.update_risk(t)
        self.deadline_rule()
        self.battery_rule()
        self.robot_rules()
        self.aisle_rule()
        self.work_rules()
        self.near_miss_rule()
        self.anomaly_rules()
        if s.tick % 5 == 0:
            self.congestion_rule()
        for a in self.alerts.tick():
            self.say_alert(a, escalated=True)
        self.robot_extras()
        s.chips = self.chips()
        self.summary()
        self.nudge()
        self.times.append((time.perf_counter() - t0) * 1000)

    def stats(self) -> dict:
        def pct(xs, q):
            xs = sorted(xs)
            return round(xs[min(len(xs) - 1, int(q * len(xs)))], 2) if xs else None
        return {"runs": len(self.times), "ms_p50": pct(self.times, 0.5), "ms_p95": pct(self.times, 0.95),
                "ms_max": round(max(self.times), 2) if self.times else None,
                "forecast_ms_p50": pct(self.forecast_times, 0.5), "forecast_ms_p95": pct(self.forecast_times, 0.95),
                "forecast_ms_max": round(max(self.forecast_times), 2) if self.forecast_times else None,
                "forecast_every_ticks": self.every,
                "whatif_runs": len(self.whatif_times), "whatif_ms_p50": pct(self.whatif_times, 0.5),
                "whatif_ms_p95": pct(self.whatif_times, 0.95),
                "whatif_ms_max": round(max(self.whatif_times), 2) if self.whatif_times else None}

    # ================================================================ forecast (dry run)
    def forecast(self) -> None:
        """When will each truck be loaded at the current pace? When every pallet of it is planned, the
        plan played out (planner.rollout); otherwise the queueing model, which also covers a backlog
        the solver has not assigned yet and waits for charging."""
        s = self.s
        try:
            ahead = self.o.planner.forecast()
        except Exception:
            ahead = {}
        for t in s.trucks.values():
            if not t.remaining:
                t.forecast_eta = None
                continue
            cands = []
            if t.eta is not None:
                cands.append(t.eta)                        # every pallet is planned: the plan, played out
            elif t.id in ahead:
                cands.append(s.tick + ahead[t.id])         # a backlog, or a wait for charging
            fin = [x.finish for x in s.open_tasks(t.id) if x.finish is not None]
            if fin and t.id not in ahead:                  # only pallets already on a fork are left
                cands.append(max(fin))
            t.forecast_eta = max(cands) if cands else None

    # ================================================================ rules
    def _act_or_suggest(self, a: Alert, family: str | None, label: str, text: str, accept: str,
                        intents: list[dict], done_text: str, ask: str = "") -> None:
        """Offer the move, or make it, by the autonomy level of its family. text stands alone (chat);
        ask is what is left to say under the alert's own title and detail."""
        s = self.s
        if a.suggestion_done:
            return
        level = s.autonomy.get(family, "suggest") if family else "suggest"
        if any(i.get("action") == "clear_obstacle" for i in intents):
            level = "suggest"                               # reopening a blocked spot is a person's call, always
        if level != "suggest" and family == "deadline" and s.tick - self.last_auto_act < self.ticks(
                self.rules["auto_act_every_min"]):
            level = "suggest"                               # do not flip trucks back and forth on its own
        cur = self.alerts.suggestions.get(a.suggestion or "")
        fresh = not (cur and cur.state == "open")
        sg = self.alerts.suggest(a, label, text, accept, intents, family, done_text, ask)
        if sg is None:
            return
        if level == "suggest":
            if fresh and SEVERITY[a.severity] >= 1:
                self.s.say("fleetmind", text, "alert",
                           {"alert": a.id, "suggestion": sg.id,
                            "actions": [{"label": accept, "kind": "suggestion", "suggestion": sg.id, "text": label}]})
            return
        self.alerts.take(sg.id, True, by="fleetmind")
        if family == "deadline":
            self.last_auto_act = s.tick
        self.o.enqueue({"kind": "advice", "intents": [dict(i, _pre=True) for i in intents], "suggestion": sg.id,
                        "alert": a.id, "level": level, "text": done_text})

    def say_alert(self, a: Alert, escalated: bool = False, text: str | None = None) -> None:
        if SEVERITY[a.severity] < 1:
            return
        meta: dict = {"alert": a.id}
        sg = self.alerts.suggestions.get(a.suggestion or "")
        if escalated:
            msg = f"This still needs you: {a.title[:1].lower() + a.title[1:]}."
            if sg and sg.state == "open":
                msg += f" {sg.ask or sg.label + '?'}"
        else:
            msg = text or f"{a.title}. {a.detail}".strip()
        if sg and sg.state == "open":
            meta["suggestion"] = sg.id
            meta["actions"] = [{"label": sg.accept, "kind": "suggestion", "suggestion": sg.id, "text": sg.label}]
        self.s.say("fleetmind", msg, "alert", meta)

    def deadline_rule(self) -> None:
        s, cur = self.s, {}
        for t in s.trucks.values():
            if not t.remaining or t.hold or t.risk not in ("tight", "at_risk", "late"):
                continue
            sev = {"tight": "info", "at_risk": "warning", "late": "critical"}[t.risk]
            m = t.margin_min if t.margin_min is not None else 0
            charge = self.charge_reason(t)
            title = (f"{t.id} will be late: {charge}" if t.risk == "late" and charge else
                     f"{t.id} will be about {self.span(-m)} late" if t.risk == "late" else
                     f"{t.id} has less than a minute to spare" if t.risk == "at_risk" else
                     f"{t.id} has only {round(m)} min to spare")
            eta = s.clock.at(t.forecast_eta) if t.forecast_eta is not None else "unknown"
            drops = s.grid.drop_cells(t.dock)
            cur[("truck", t.id)] = {"entity": {"kind": "truck", "id": t.id, "dock": t.dock,
                                               **({"cell": list(drops[0])} if drops else {})},
                                    "title": title, "severity": sev,
                                    "detail": f"Ready about {eta}, leaves {t.departs}. {t.remaining} pallets to go."}
        self.alerts.sync("deadline", cur)
        busy = False                                       # one move played out per advisor step
        for tid in [x for x in self._dl if ("truck", x) not in cur]:
            del self._dl[tid]
        for (kind, tid), spec in cur.items():
            if spec["severity"] == "info":
                continue
            a = self.alerts.get("deadline", spec["entity"])
            if a is None or a.suggestion_done:
                continue
            t = s.trucks[tid]
            ev = self._dl.get(tid)
            if ev is None or ev["alert"] != a.id or (ev["verdict"] is not None and s.tick - ev["tick"] >= self.ticks(
                    self.rules["deadline_recheck_min"])):
                todo = whatif.candidates(self.o, t)
                ev = self._dl[tid] = {"alert": a.id, "tick": s.tick, "todo": todo if len(todo) > 1 else [],
                                      "res": {}, "verdict": None, "ms": 0.0}
            if ev["verdict"] is not None:
                continue
            if ev["todo"] and not busy:
                busy = True
                k = ev["todo"].pop(0)
                t0 = time.perf_counter()
                ev["res"][k] = whatif.trial(self.o, tid, k, self.rules["whatif_ms"])
                ms = (time.perf_counter() - t0) * 1000
                ev["ms"] += ms
                self.whatif_times.append(ms)
            if not ev["todo"]:
                ev["tick"] = s.tick
                ev["verdict"] = whatif.judge(self.o, tid, ev["res"]) if len(ev["res"]) > 1 else \
                    {"best": None, "rows": [], "gain_need": 0}
                self._offer_deadline(a, t, ev)

    @staticmethod
    def span(minutes: float) -> str:
        """"4 min", "about 2 h" past 90 minutes, "2 h 30 min" never: a person reads hours as hours."""
        m = max(1, round(minutes))
        return f"{m} min" if m < 90 else f"{round(m / 60)} h"

    def charge_reason(self, t) -> str | None:
        """When a truck's forecast waits for forklifts to charge (nobody can work for a while), say
        so instead of a bare number of minutes."""
        s = self.s
        wait = getattr(self.o.planner, "charge_wait", {}).get(t.id)
        if not wait or wait * s.phys.tick_s < 60 * 10:
            return None
        fleet = [r for r in s.robots.values() if r.usable]
        who = f"{fleet[0].name} has to charge" if len(fleet) == 1 else "every working forklift has to charge"
        return f"{who} first, about {self.span(wait * s.phys.tick_s / 60)} on the charger"

    def forget_deadline(self, tid: str) -> None:
        """Weigh this truck's moves again from scratch (after a re-check found things changed)."""
        self._dl.pop(tid, None)
        a = self.alerts.get("deadline", {"kind": "truck", "id": tid})
        if a is not None:
            self._told.discard(a.id)

    def _offer_deadline(self, a: Alert, t, ev: dict) -> None:
        """Offer the move that clearly helps, naming its gain and its cost to other trucks, or say
        plainly that nothing helps. The comparison is a decision of its own, with real options."""
        s = self.s
        v = ev["verdict"]
        m = t.margin_min or 0
        charge = self.charge_reason(t)
        late = (f"will be late: {charge}" if m < 0 and charge else
                f"will be about {self.span(-m)} late at this pace" if m < 0 else "has less than a minute to spare")
        tried = [r["kind"] for r in v["rows"] if r["kind"] != "nothing"]
        if v["rows"]:
            opts = whatif.options(self.o, t.id, v)
            base = next(r["res"] for r in v["rows"] if r["kind"] == "nothing")
            best = next((r for r in v["rows"] if r["kind"] == v["best"]), None)
            eff = whatif.effects(self.o, t.id, base, best["res"]) if best else []
            say = (f"{whatif.LABEL[v['best']].format(t=t.id)} gets it out sooner." if best else
                   f"No move I can make gets {t.id} out sooner.")
            self.o.side_run([
                ("advisor", f"Noticed: {a.title}", a.detail, "info", {"alert": a.id},
                 th("advisor", "notice", a.title, a.detail)),
                ("advisor", "Played out the deadline moves",
                 "; ".join(f"{r['kind']}: gain {r['gain']} steps, lateness {r['net']:+} steps" for r in v["rows"])
                 + f" ({round(ev['ms'], 1)} ms)", "info",
                 {"whatif": [{"kind": r["kind"], "gain": r["gain"], "net": r["net"], "helps": r["helps"]} for r in v["rows"]]},
                 th("advisor", "compare", say, ("; ".join(eff) + ".") if eff else
                    "Each was played out with the planner across all trucks.", opts, ms=ev["ms"]))],
                (f"I suggested: {whatif.LABEL[v['best']].format(t=t.id)}." if best and
                 s.autonomy.get("deadline") == "suggest" else
                 f"I am making the move: {whatif.LABEL[v['best']].format(t=t.id)}." if best else
                 "No move offered: none gets it out sooner."), "info", [t.id], ev["ms"])
        if v["best"]:
            kind = v["best"]
            label = whatif.LABEL[kind].format(t=t.id)
            verb = {"prioritise": "Prioritising it", "widen": "With one more forklift",
                    "both": "Prioritising it with one more forklift"}[kind]
            ask = {"prioritise": "Prioritise it?", "widen": "Add a forklift to it?",
                   "both": "Prioritise it and add a forklift?"}[kind]
            button = {"prioritise": "Prioritise", "widen": "Add a forklift", "both": "Prioritise and add"}[kind]
            self._act_or_suggest(a, "deadline", label, f"Heads up: {t.id} {late}. {verb}: {'; '.join(eff)}. {ask}",
                                 button, whatif.intents_for(kind, t.id),
                                 f"{t.id} {late}. {label} ({'; '.join(eff)}), so I did it.",
                                 f"{verb}: {'; '.join(eff)}. {ask}")
            return
        sg = self.alerts.suggestions.get(a.suggestion or "")
        if sg and sg.state == "open":
            row = next((r for r in v["rows"] if r["kind"] == whatif.kind_of(sg.intents)), None)
            if row is not None and row["why"] == "small" and row["gain"] > 0:
                return                                      # still helps a little: no flip-flop in the chat
            sg.state = "expired"                            # an earlier offer no longer helps
        if a.id in self._told:
            return
        self._told.add(a.id)
        names = {"prioritise": "prioritising it", "widen": "adding a forklift", "both": "doing both"}
        if tried:
            checked = " and ".join(names[k] for k in tried if k != "both")
            whys = {r["why"] for r in v["rows"] if r["kind"] != "nothing"}
            two = len([k for k in tried if k != "both"]) > 1
            gain = round(self.rules["deadline_gain_min"])
            verdict = (("neither helps: other trucks would be late by more than it gains" if two else
                        "other trucks would be late by more than it gains") if "others pay" in whys else
                       (f"neither saves {gain} min or more" if two else f"it saves less than {gain} min")
                       if "small" in whys else
                       ("neither gets it out sooner" if two else "it does not get it out sooner"))
            text = f"Heads up: {t.id} {late}. I checked {checked}: {verdict}. Can its departure move?"
        else:
            text = f"Heads up: {t.id} {late}, even with every free forklift on it. Can its departure move?"
        self.say_alert(a, text=text)

    def battery_rule(self) -> None:
        s, r_ = self.s, self.rules
        warn = s.low_battery + r_["battery_warn_margin"]
        cur, route = {}, {}
        for r in s.robots.values():
            if r.battery >= warn and r.battery > r_["battery_critical"]:
                continue
            handled = r.wants_charge or r.status == "charging"
            sev = "critical" if r.battery <= r_["battery_critical"] else ("info" if handled else "warning")
            what = ("On the charger now." if r.status == "charging" else "On its way to a charger." if r.wants_charge else
                    "Not charging yet.") + f" Forklifts go to charge at {round(s.low_battery)}%."
            cur[("robot", r.id)] = {"entity": robot_entity(r), "severity": sev,
                                    "title": f"{r.name} battery at {round(r.battery)}%",
                                    "detail": what}
        for r in s.robots.values():                         # battery mid-route: predict, do not wait
            if not r.usable or r.wants_charge or r.status == "charging" or r.battery < s.low_battery:
                continue
            left = len(r.remaining_cells())
            fins = [s.tasks[t].finish for t in r.queue if t in s.tasks and s.tasks[t].finish is not None]
            if fins:
                left = max(left, max(fins) - s.tick)
            after = r.battery - left * s.phys.drain_per_tick
            if after < s.phys.recharge_at:
                n = len(r.queue)
                route[("robot", r.id)] = {"entity": robot_entity(r), "severity": "warning",
                                          "title": f"{r.name} will run low before it finishes",
                                          "detail": f"About {round(after)}% left after its "
                                                    f"{n} pallet{'s' if n != 1 else ''} ({round(r.battery)}% now)."}
        self.alerts.sync("battery", cur, "monitor")
        self.alerts.sync("battery_route", route)
        for (kind, rid), spec in cur.items():
            r = s.robots[rid]
            if spec["severity"] == "warning" and r.usable:
                a = self.alerts.get("battery", spec["entity"])
                self._act_or_suggest(a, "charging", f"Send {r.name} to charge",
                                     f"{r.name} is at {round(r.battery)}% battery. Send it to charge before it runs low?",
                                     "Send to charge", [{"action": "charge", "robot": r.name}],
                                     f"{r.name} was at {round(r.battery)}% battery, so I sent it to charge.",
                                     "Send it to charge before it runs low?")
        for (kind, rid), spec in route.items():
            r = s.robots[rid]
            a = self.alerts.get("battery_route", spec["entity"])
            self._act_or_suggest(a, "charging", f"Send {r.name} to charge",
                                 f"{r.name} will drop below {round(s.phys.recharge_at)}% before it finishes its work. "
                                 "Send it to charge first?", "Send to charge", [{"action": "charge", "robot": r.name}],
                                 f"{r.name} would have run low mid-route, so I sent it to charge first.",
                                 "Send it to charge first?")

    def robot_rules(self) -> None:
        s, r_ = self.s, self.rules
        stall, broken, offline = {}, {}, {}
        hb = s.phys.heartbeat_ticks
        for r in s.robots.values():
            if not r.online:
                silent = s.tick - r.last_seen
                sev = "critical" if silent >= r_["offline_critical_heartbeats"] * hb else "warning"
                offline[("robot", r.id)] = {"entity": robot_entity(r), "severity": sev,
                                            "title": f"{r.name} is offline",
                                            "detail": f"No report for {round(silent * s.phys.tick_s)} s, last seen at "
                                                      f"{s.place(r.pos)}. Its pallets went to the others."}
            if r.broken:
                doors = [t for t in s.trucks.values() if r.pos in s.grid.drop_cells(t.dock)]
                blocks = ""
                if doors:
                    t = doors[0]
                    free = [c for c in s.grid.drop_cells(t.dock) if s.nav.passable(c)]
                    blocks = (f" It blocks one of {t.id}'s door squares; drops use the other." if free else
                              f" It blocks {t.id}'s door: no pallet can be dropped there until it is moved.")
                broken[("robot", r.id)] = {"entity": robot_entity(r), "severity": "critical",
                                           "title": f"{r.name} broke down",
                                           "detail": f"At {s.place(r.pos)}. Its pallets went to the others.{blocks}"}
            if not (r.usable and r.order_cells and len(r.remaining_cells()) > 1) or s.frozen \
                    or r.status in ("loading", "unloading", "charging", "idle"):
                r.last_progress_tick = s.tick                # not meant to be driving: the stall clock waits
            since = r.last_progress_tick
            r.stalled = s.tick - since >= r_["stall_ticks"]
            if r.stalled:
                mins = round((s.tick - since) * s.phys.tick_s / 60, 1)
                stall[("robot", r.id)] = {"entity": robot_entity(r), "severity": "warning",
                                          "title": f"{r.name} has not moved for {mins:g} min",
                                          "detail": f"Stuck at {s.place(r.pos)} with {plural(len(r.queue), 'pallet')} queued."}
        self.alerts.sync("offline", offline, "monitor")
        self.alerts.sync("breakdown", broken, "monitor")
        self.alerts.sync("stalled", stall)
        for (kind, rid), spec in stall.items():
            r = s.robots[rid]
            a = self.alerts.get("stalled", spec["entity"])
            if r.queue:
                n = len(r.queue)
                ask = f"Give its {plural(n, 'pallet')} to the other forklifts?"
                self._act_or_suggest(a, None, f"Give {r.short}'s pallets to the others",
                                     f"{r.name} hasn't moved for a while. {ask}", "Reassign",
                                     [{"action": "release", "robot": r.name}], "", ask)
            elif a is not None and a.id not in self._told:
                self._told.add(a.id)
                self.say_alert(a)

    def aisle_rule(self) -> None:
        s = self.s
        cur: dict = {}
        for cell in sorted(s.known_obstacles):
            name = s.aisle_of(cell)
            closed = name in self.o.closed_aisles and cell in self.o.closed_aisles[name]
            ent = place_entity(s, cell)
            k = (ent["kind"], ent["id"])
            if k in cur:
                cur[k].setdefault("data", {})["cells"].append(list(cell))
                continue
            # a person's closure is their decision: shown, never escalated, never pushed to reopen
            cur[k] = {"entity": ent, "severity": "info" if closed else "warning",
                      "title": f"{name or s.place(cell)} {'closed' if closed else 'blocked'}",
                      "detail": "Closed by the supervisor." if closed else
                                f"A forklift sensed an obstacle at {s.place(cell)}. Routes go around it.",
                      "data": {"cells": [list(cell)], "closed": closed}}
        long_ = self.ticks(self.rules["aisle_blocked_min"])
        for k, spec in cur.items():
            a = self.alerts.get("aisle_blocked", spec["entity"])
            if a is not None and s.tick - a.first_tick >= long_:
                mins = round((s.tick - a.first_tick) * s.phys.tick_s / 60)
                # "closed" when a person closed it, "blocked" when a forklift sensed something
                spec["title"] = f"{spec['entity']['id'] if k[0] == 'aisle' else s.place(tuple(spec['entity']['cell']))} " \
                                f"{'closed' if spec['data']['closed'] else 'blocked'} for {mins} min"
        self.alerts.sync("aisle_blocked", cur, "monitor")
        for name in [x for x in self._asked_closed if x not in self.o.closed_since]:
            del self._asked_closed[name]
        for k, spec in cur.items():
            a = self.alerts.get("aisle_blocked", spec["entity"])
            if a is None:
                continue
            if spec["data"]["closed"]:
                sg = self.alerts.suggestions.get(a.suggestion or "")
                if sg and sg.state == "open":
                    sg.state = "expired"                    # "is it clear?" about one spot: a person closed all of it since
                self._ask_still_closed(a, spec)
                continue
            if s.tick - a.first_tick < long_:
                continue
            # sensed, not reported: ask for the spot to be checked; only a person's answer reopens it
            cells = [tuple(c) for c in spec["data"]["cells"]]
            spots = self.o.reporter.join([f"({c[0]},{c[1]})" for c in cells])
            what = (f"square {spots}" if len(cells) == 1 else f"squares {spots}")
            inside = f" in {spec['entity']['id']}" if k[0] == "aisle" else ""
            mins = round((s.tick - a.first_tick) * s.phys.tick_s / 60)
            ask = f"{'Is it' if len(cells) == 1 else 'Are they'} clear? Please have someone look before answering."
            self._act_or_suggest(a, None, f"{what[:1].upper() + what[1:]} checked and clear",
                                 f"A forklift sensed something at {what}{inside} {mins} min ago and routes still go "
                                 f"around it. {ask}", "Checked, it's clear",
                                 [{"action": "clear_obstacle", "cells": [list(c) for c in cells]}], "", ask)

    def _ask_still_closed(self, a: Alert, spec: dict) -> None:
        """An aisle a person closed: after a long while, ask once whether it is still closed. No reopen
        button is recommended; both answers are offered as plain replies, keeping it closed first."""
        s = self.s
        name = spec["entity"]["id"]
        since = self.o.closed_since.get(name)
        if since is None or self._asked_closed.get(name) == since:
            return
        if s.tick - since < self.ticks(self.rules["aisle_closed_ask_min"]):
            return
        self._asked_closed[name] = since
        mins = round((s.tick - since) * s.phys.tick_s / 60)
        s.say("fleetmind", f"{name} has been closed for {mins} min. Is it still closed?", "alert",
              {"alert": a.id, "actions": [{"label": "Still closed", "kind": "say", "text": f"Keep {name} closed"},
                                          {"label": "It's clear now", "kind": "say", "text": f"{name} is clear"}]})

    def work_rules(self) -> None:
        s = self.s
        wait = self.ticks(self.rules["backlog_wait_min"])
        usable = [r for r in s.robots.values() if r.usable]
        idle = [r for r in usable if not r.queue and not r.load and not r.wants_charge and r.status != "charging"]
        backlog, unreach = {}, {}
        open_ = [t for t in s.tasks.values() if t.status in ("pending", "assigned") and not s.trucks[t.truck].hold]
        if open_ and not usable:
            backlog[("system", "fleet")] = {"entity": {"kind": "system", "id": "fleet"}, "severity": "critical",
                                            "title": "No forklift can work",
                                            "detail": f"{len(open_)} pallets wait; every forklift is broken, offline or paused."}
        elif idle and not s.frozen:
            # pallets nobody has started on (unassigned, or queued behind another job) while forklifts are free
            heads = {r.queue[0] for r in s.robots.values() if r.queue}
            old = [t for t in open_ if t.id not in heads and not t.unreachable and s.tick - t.created >= wait]
            by_truck: dict[str, int] = {}
            for t in old:
                by_truck[t.truck] = by_truck.get(t.truck, 0) + 1
            for tid, n in by_truck.items():
                if n < 2:
                    continue                                # the last pallet of a job: normal
                tr = s.trucks[tid]
                drops = s.grid.drop_cells(tr.dock)
                backlog[("truck", tid)] = {"entity": {"kind": "truck", "id": tid, "dock": tr.dock,
                                                      **({"cell": list(drops[0])} if drops else {})},
                                           "severity": "warning",
                                           "title": f"{n} pallet{'s' if n != 1 else ''} for {tid} waiting",
                                           "detail": f"Waiting over {self.rules['backlog_wait_min']:g} min while "
                                                     f"{self.o.reporter.join([r.name for r in idle])} "
                                                     f"{'is' if len(idle) == 1 else 'are'} free."}
        for t in open_:
            if t.unreachable:
                k = ("cell", f"shelf {t.shelf}")
                spec = unreach.setdefault(k, {"entity": {"kind": "cell", "id": f"shelf {t.shelf}", "cell": list(t.pick)},
                                              "severity": "warning", "title": f"Shelf {t.shelf} can't be reached",
                                              "n": 0, "trucks": set()})
                spec["n"] += 1
                spec["trucks"].add(t.truck)
        for spec in unreach.values():
            spec["detail"] = (f"{plural(spec.pop('n'), 'pallet')} for {self.o.reporter.join(sorted(spec.pop('trucks')))} wait. "
                              "Is something blocking it?")
        self.alerts.sync("backlog", backlog, "planner")
        self.alerts.sync("unreachable", unreach, "planner")
        for k, spec in backlog.items():
            a = self.alerts.get("backlog", spec["entity"])
            if k[0] == "truck" and a is not None:
                t = s.trucks[k[1]]
                if self.o.team_limit(t):
                    ask = f"Add a forklift to {t.id}?"
                    self._act_or_suggest(a, None, f"Add a forklift to {t.id}",
                                         f"{spec['title'].replace(' waiting', ' are waiting')} while forklifts are free. {ask}",
                                         "Add a forklift", [{"action": "widen", "truck": t.id, "forklifts": 1}], "", ask)
                elif a.id not in self._told:
                    self._told.add(a.id)
                    self.say_alert(a)
            elif a is not None and a.id not in self._told:
                self._told.add(a.id)
                self.say_alert(a)
        for k, spec in unreach.items():
            a = self.alerts.get("unreachable", spec["entity"])
            if a is not None and a.id not in self._told:
                self._told.add(a.id)
                self.say_alert(a, text=f"{spec['title']} right now. {spec['detail']}")

    def note_head_on(self, cell, robots: list[str]) -> None:
        """Called by the Orchestrator for every head-on traffic conflict."""
        q = self.near.setdefault(tuple(cell), deque(maxlen=20))
        q.append((self.s.tick, tuple(sorted(robots))))

    def near_miss_rule(self) -> None:
        s = self.s
        window = self.ticks(self.rules["near_miss_window_min"])
        cur = {}
        for cell, q in list(self.near.items()):
            while q and s.tick - q[0][0] > window:
                q.popleft()
            if not q:
                del self.near[cell]
                continue
            if len(q) >= self.rules["near_miss_count"]:
                names = sorted({s.robots[r].short for _, pair in q for r in pair if r in s.robots})
                ent = {"kind": "cell", "id": f"{cell[0]},{cell[1]}", "cell": list(cell)}
                cur[("cell", ent["id"])] = {"entity": ent, "severity": "warning",
                                            "title": f"Repeated head-on meetings at {s.place(cell)}",
                                            "detail": f"Forklifts {self.o.reporter.join(names)} met head-on {len(q)} times "
                                                      f"in {self.rules['near_miss_window_min']:g} min."}
        new = self.alerts.sync("near_miss", cur)
        for a in new:
            self.say_alert(a)

    def anomaly_rules(self) -> None:
        s, r_ = self.s, self.rules
        slow, stops = {}, {}
        window = self.ticks(r_["sensor_window_min"])
        paces = sorted(r.pace_short for r in s.robots.values() if r.pace_n >= r_["slow_min_samples"])
        fleet = paces[len(paces) // 2] if paces else 0.0       # the fleet's pace now: traffic slows everyone
        for r in s.robots.values():
            was = self.alerts.get("slow_forklift", robot_entity(r)) is not None
            factor = r_["slow_factor"] - (0.1 if was else 0.0)          # hysteresis: no flapping
            usual = max(r.pace_long, fleet)
            if r.pace_n >= r_["slow_min_samples"] and usual and r.pace_short > usual * factor:
                pct = round((r.pace_short / usual - 1) * 100)
                slow[("robot", r.id)] = {"entity": robot_entity(r), "severity": "info",
                                         "title": f"{r.name} is {pct}% slower than usual",
                                         "detail": "Its recent time per square is above its own average and the fleet's."}
            n = sum(1 for t in r.stops if s.tick - t <= window)
            if n >= r_["sensor_stops"]:
                stops[("robot", r.id)] = {"entity": robot_entity(r), "severity": "warning",
                                          "title": f"{r.name}: {n} sensor stops in {r_['sensor_window_min']:g} min",
                                          "detail": "Worth a check of its sensor or its route."}
        self.alerts.sync("slow_forklift", slow)
        for a in self.alerts.sync("sensor_stops", stops):
            self.say_alert(a)

    def congestion_rule(self) -> None:
        s = self.s
        horizon = int(self.rules["congestion_horizon_ticks"])
        need = int(self.rules["congestion_robots"])
        lines = []
        for r in s.robots.values():
            if r.usable and r.order_cells:
                tl, _ = self.o.planner.timeline_of(r)
                lines.append((r, tl[:horizon]))
        cur = {}
        if len(lines) >= need:
            for aisle in s.layout.get("aisles", []):
                cells = {tuple(c) for c in aisle["cells"]}
                spans = []
                for r, tl in lines:
                    ks = [k for k, c in enumerate(tl) if c in cells]
                    if ks:
                        spans.append((ks[0], ks[-1], r))
                if len(spans) < need:
                    continue
                for a0, a1, r in spans:                   # the most forklifts inside at one time
                    inside = [q for b0, b1, q in spans if b0 <= a1 and b1 >= a0]
                    if len(inside) >= need:
                        names = sorted(q.short for q in inside)
                        mid = sorted(cells)[len(cells) // 2]
                        cur[("aisle", aisle["name"])] = {
                            "entity": {"kind": "aisle", "id": aisle["name"], "cell": list(mid)}, "severity": "info",
                            "title": f"{aisle['name']} will be busy",
                            "detail": f"Forklifts {self.o.reporter.join(names)} are planned through it at the same "
                                      f"time in the next {round(horizon * s.phys.tick_s / 60)} min."}
                        break
        self.alerts.sync("congestion", cur, "planner")

    def bus_rule(self) -> None:
        bus = self.o.bus
        ent = {"kind": "system", "id": "bus"}
        if not getattr(bus, "ok", True):
            a, new = self.alerts.raise_("bus_down", ent, "Message broker not answering",
                                        (bus.last_error or "") + ". Forklifts get no new orders until it is back.",
                                        "critical", "bus")
            if new:
                self.say_alert(a, text="The message broker is not answering. Forklifts can't get new orders until "
                                       "it's back. I keep trying.")
        elif self.alerts.get("bus_down", ent):
            self.alerts.resolve_key("bus_down", ent)
            self.s.say("fleetmind", "The message broker is back. Orders flow again.", "good")

    # ================================================================ page extras
    def robot_extras(self) -> None:
        s = self.s
        if len(s.tasks) != self._job_index_n:
            self._job_index, by_job = {}, {}
            for t in s.tasks.values():
                by_job.setdefault(t.job, []).append(t.id)
            for job, ids in by_job.items():
                for k, tid in enumerate(ids):
                    self._job_index[tid] = (k + 1, len(ids))
            self._job_index_n = len(s.tasks)
        for r in s.robots.values():
            r.eta_drop_tick = None
            tid = (r.load or {}).get("taskId") or (r.queue[0] if r.queue else None)
            r.job_text = None
            if tid in s.tasks:
                k, n = self._job_index.get(tid, (1, 1))
                r.job_text = f"{k} of {n} for {s.tasks[tid].truck}"
            if r.usable and (r.order_key or "").startswith("task:") and r.order_cells:
                tl, _ = self.o.planner.timeline_of(r)
                r.eta_drop_tick = s.tick + len(tl) - 1

    def chips(self) -> list[str]:
        s = self.s
        out: list[str] = []
        warn = s.low_battery + self.rules["battery_warn_margin"]
        for t in s.trucks_by_priority():
            ev = self._dl.get(t.id)
            if t.remaining and not t.hold and t.risk in ("at_risk", "late") and ev and ev["verdict"] \
                    and ev["verdict"]["best"]:                # only a move that was played out and helps
                out.append(whatif.LABEL[ev["verdict"]["best"]].format(t=t.id))
        for r in s.robots.values():
            if r.usable and r.battery < warn and not r.wants_charge and r.status != "charging":
                out.append(f"Send {r.name} to charge")
        if s.frozen:
            out.append("Resume all")
        for t in s.trucks_by_priority():
            if t.hold and t.remaining:
                out.append(f"Resume {t.id}")
        active = s.active_trucks()
        if active:
            out.append(f"When will {active[0].id} be ready?")
        if self.o.last_reply_run:
            out.append("Why?")
        if not any(t.needed for t in s.trucks.values()):
            shelves, trucks = s.grid.shelf_names(), list(s.trucks)
            if shelves and trucks:
                out.append(f"Move 6 pallets from shelf {shelves[0]} to {trucks[min(1, len(trucks) - 1)]}")
        out += ["Status", "What can you do?"]
        seen, chips = set(), []
        for c in out:
            if c not in seen:
                seen.add(c)
                chips.append(c)
        return chips[:4]

    # ================================================================ assistant messages
    def summary_text(self, since_tick: int, final: bool = False) -> str:
        s = self.s
        rep = self.o.reporter
        delivered = s.kpi["delivered"] - self.last_summary_delivered
        done = [t for t in s.trucks.values() if t.done_tick is not None and t.done_tick >= since_tick and t.needed]
        late = [t for t in done if t.done_tick > t.departs_tick]
        hist = [a for a in self.alerts.alerts.values() if a.last_tick >= since_tick and a.rule in
                ("aisle_blocked", "breakdown", "offline", "battery", "near_miss", "stalled")]
        cleared = [a for a in hist if a.state == "resolved" and a.resolved_by == "auto"]
        busy = sum(r.busy_ticks for r in s.robots.values())
        util = round(100 * busy / max(1, s.tick * len(s.robots)))
        head = "Shift complete" if final else f"Shift summary {s.clock.at(since_tick)}–{s.now()}"
        parts = [f"{delivered} pallet{'s' if delivered != 1 else ''} loaded"]
        if done:
            parts.append(f"{rep.join([t.id for t in done])} {'is' if len(done) == 1 else 'are'} done"
                         + (f" ({rep.join([t.id for t in late])} after departure)" if late else ""))
        if hist:
            parts.append(f"{len(hist)} incident{'s' if len(hist) != 1 else ''}, {len(cleared)} cleared by "
                         f"{'itself' if len(cleared) == 1 else 'themselves'}")
        parts.append(f"forklifts busy {util}% of the time")
        return f"{head}: " + "; ".join(parts) + "."

    def summary(self) -> None:
        s = self.s
        every = self.ticks(self.rules["summary_every_min"])
        if s.tick - self.last_summary_tick >= every and s.kpi["delivered"] > self.last_summary_delivered:
            s.say("fleetmind", self.summary_text(self.last_summary_tick), "summary")
            self.last_summary_tick, self.last_summary_delivered = s.tick, s.kpi["delivered"]

    def shift_complete(self) -> None:
        """All ordered trucks are loaded: a closing summary."""
        s = self.s
        if s.kpi["delivered"] > self.last_summary_delivered:
            s.say("fleetmind", self.summary_text(self.last_summary_tick, final=True), "summary")
            self.last_summary_tick, self.last_summary_delivered = s.tick, s.kpi["delivered"]

    def nudge(self) -> None:
        s = self.s
        busy = sum(r.busy_ticks for r in s.robots.values())
        self.busy_marks.append((s.tick, busy))
        window = self.ticks(self.rules["idle_window_min"])
        if s.tick < window or s.tick - self.last_nudge < self.ticks(self.rules["nudge_every_min"]):
            return
        old = next(((t, b) for t, b in self.busy_marks if s.tick - t <= window), None)
        if old is None or s.tick - old[0] < window // 2:
            return
        usable = [r for r in s.robots.values() if r.usable]
        util = 100 * (busy - old[1]) / max(1, (s.tick - old[0]) * max(1, len(s.robots)))
        work = s.open_tasks()
        idle = [r for r in usable if not r.queue and not r.load and r.status != "charging"]
        if util >= self.rules["idle_util_pct"] or not work or not idle:
            return
        self.last_nudge = s.tick
        held = [t for t in s.trucks_by_priority() if t.hold and t.remaining]
        unreach = {t.shelf for t in work if t.unreachable}
        n = len(work)
        lead = (f"{self.o.reporter.join([r.short for r in idle])} {'is' if len(idle) == 1 else 'are'} idle "
                f"while {n} pallet{'s wait' if n != 1 else ' waits'}")
        actions = []
        if s.frozen:
            text = f"{lead}: the fleet is stopped. Resume all?"
            actions.append({"label": "Resume all", "kind": "command", "text": "resume all"})
        elif held:
            text = f"{lead}: {held[0].id} is on hold. Resume it?"
            actions.append({"label": f"Resume {held[0].id}", "kind": "command", "text": f"resume {held[0].id}"})
        elif unreach:
            text = f"{lead}: shelf {self.o.reporter.join(sorted(unreach))} can't be reached."
        else:
            limited = next((t for t in s.active_trucks() if self.o.team_limit(t)), None)
            if limited:
                text = f"{lead}: {limited.id} is limited to a small team. Add a forklift?"
                actions.append({"label": f"Add a forklift to {limited.id}", "kind": "command",
                                "text": f"add a forklift to {limited.id}"})
            else:
                text = f"{lead}. The fleet is only {round(util)}% busy."
        s.say("fleetmind", text, "nudge", {"actions": actions} if actions else None)

    def digest(self, since_tick: int) -> dict:
        """'While you were away': what happened since a tick, for a page that comes back."""
        s = self.s
        restarted = int(since_tick) > s.tick                   # a tick from before a restart or a reset
        since_tick = min(s.tick, max(0, int(since_tick)))
        rep = self.o.reporter
        items = []
        for m in s.history["chat"]:
            if m["tick"] > since_tick and m["role"] == "fleetmind" and m["kind"] in ("alert", "good", "summary", "nudge"):
                items.append({"time": m["time"], "kind": m["kind"], "text": m["text"]})
        delivered = sum(1 for t in s.tasks.values() if t.status == "done")
        loaded = [t for t in s.trucks.values() if t.done_tick is not None and t.done_tick > since_tick]
        raised = [a for a in self.alerts.alerts.values() if a.first_tick > since_tick and SEVERITY[a.severity] >= 1]
        need = [a for a in self.alerts.alerts.values() if a.state == "raised" and SEVERITY[a.severity] >= 1]
        mins = round((s.tick - since_tick) * s.phys.tick_s / 60)
        parts: list[str] = []
        moved = sum(1 for d in s.deliveries if d > since_tick)
        parts.append(f"{moved} pallet{'s' if moved != 1 else ''} loaded")
        if loaded:
            parts.append(f"{rep.join([t.id for t in loaded])} fully loaded")
        if raised:
            parts.append(f"{len(raised)} alert{'s' if len(raised) != 1 else ''}, "
                         f"{sum(1 for a in raised if a.state == 'resolved')} already cleared")
        if restarted:
            text = "The warehouse was restarted while you were away. Orders from before that are gone: give them again."
        elif not moved and not loaded and not raised:
            text = f"Nothing new happened in the last {mins} min."
        else:
            text = f"In the last {mins} min: " + ", ".join(parts) + "."
        if need:
            text += f" {len(need)} alert{'s' if len(need) != 1 else ''} need{'s' if len(need) == 1 else ''} you: " \
                    + "; ".join(a.title for a in need[:3]) + "."
        return {"ok": True, "text": text, "items": items[-20:], "since_tick": since_tick, "tick": s.tick,
                "minutes": mins, "delivered_total": delivered,
                "alerts": [self.alerts.view(a) for a in need]}
