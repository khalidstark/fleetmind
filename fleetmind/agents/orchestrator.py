"""Orchestrator: the loop Understand -> Decide -> Plan -> Act -> Report, as a LangGraph graph.

It owns no intelligence of its own; it decides which agent runs next. A supervisor command
enters at `understand`; an incident raised by the Monitor enters at `decide`. Either can lead
to a re-plan, new orders for the forklifts, and a plain-language report.

FleetMind talks to the warehouse only through the message bus.
"""
from __future__ import annotations

import asyncio
import math
import time
from collections import deque
from typing import TypedDict

from langgraph.graph import END, START, StateGraph

from ..bus.base import MessageBus
from ..bus.topics import Topics
from .command import CommandAgent, clock_time
from .monitor import MonitorAgent
from .planner import PlannerAgent
from .reporter import ReporterAgent
from .state import FleetState, Job, Task

QUIET_INCIDENTS = {"traffic", "reroute", "order_rejected", "charged"}


class Run(TypedDict, total=False):
    run: int
    trigger: dict
    replan: bool
    commit: bool
    act: bool
    quiet: bool
    kind: str
    headline: list[str]
    post: list[tuple]
    plan: dict
    sent: list[dict]
    counted: int


class Orchestrator:
    def __init__(self, layout: dict, bus: MessageBus, topics: Topics | None = None,
                 use_llm: bool | None = None, time_limit_ms: int | None = None):
        self.bus = bus
        self.topics = topics or Topics()
        self.s = FleetState(layout)
        self.monitor = MonitorAgent(self.s)
        self.planner = PlannerAgent(self.s, bus, self.topics, time_limit_ms)
        self.command = CommandAgent(use_llm=use_llm)
        self.reporter = ReporterAgent(self.s)
        self.pending: dict | None = None      # clarification / confirmation in progress
        self.closed_aisles: dict[str, set] = {}
        self._incidents: list[dict] = []
        self._queue: deque[dict] = deque()
        self._runs = 0
        self._last_plan_tick = 0
        self._last_rebalance = 0
        self._cmd_lock = asyncio.Lock()       # commands are understood and applied one at a time
        self._cmd_done: asyncio.Event | None = None
        self.graph = self._build_graph()

        t = self.topics
        bus.subscribe(f"{t.ns}/+/state", self._on_state)
        bus.subscribe(f"{t.ns}/+/connection", self._on_connection)
        bus.subscribe(t.clock, self._on_clock)
        bus.subscribe(t.map, self._on_map)
        bus.subscribe(t.report, self._on_site_report)

    # ================================================================ graph
    def _build_graph(self):
        g = StateGraph(Run)
        g.add_node("understand", self._n_understand)
        g.add_node("decide", self._n_decide)
        g.add_node("plan", self._n_plan)
        g.add_node("act", self._n_act)
        g.add_node("report", self._n_report)
        g.add_conditional_edges(
            START, lambda r: "understand" if r["trigger"]["kind"] == "command" else "decide",
            {"understand": "understand", "decide": "decide"})
        g.add_edge("understand", "decide")
        g.add_conditional_edges(
            "decide", lambda r: "plan" if r.get("replan") else ("act" if r.get("act") else "report"),
            {"plan": "plan", "act": "act", "report": "report"})
        g.add_edge("plan", "act")
        g.add_edge("act", "report")
        g.add_edge("report", END)
        return g.compile()

    # ================================================================ bus handlers
    def _on_state(self, topic: str, msg: dict) -> None:
        progress, incidents = self.monitor.on_state(msg)
        for p in progress:
            self._progress(p)
        self._incidents += incidents

    def _on_connection(self, topic: str, msg: dict) -> None:
        self._incidents += self.monitor.on_connection(msg)

    def _on_clock(self, topic: str, msg: dict) -> None:
        s = self.s
        s.tick = msg["tick"]
        # a forklift standing on a square proves it is not blocked: drop obstacles it disproves
        stood_on = {r.pos for r in self.s.robots.values() if r.online} & self.s.known_obstacles
        if stood_on:
            self.s.known_obstacles.difference_update(stood_on)
            self.s.nav.invalidate()
            for cell in stood_on:
                self._incidents.append({"type": "cleared", "cell": cell})
        self._incidents += self.monitor.on_tick()
        if self._incidents:
            self._queue.append({"kind": "incident", "incidents": self._incidents})
            self._incidents = []
        elif self._needs_refresh():
            self._queue.append({"kind": "refresh"})
        else:
            self._routine_dispatch()

    def _on_map(self, topic: str, msg: dict) -> None:
        cell = tuple(msg["cell"])
        self.s.grid.set(cell, msg["char"])
        self.s.known_obstacles.discard(cell)
        self.s.nav.invalidate()
        self._incidents.append({"type": "map_changed", "cell": cell, "char": msg["char"]})

    def _on_site_report(self, topic: str, msg: dict) -> None:
        cell = tuple(msg["cell"])
        if msg.get("type") == "cleared" and cell in self.s.known_obstacles:
            self.s.known_obstacles.discard(cell)
            self.s.nav.invalidate()
            self._incidents.append({"type": "cleared", "cell": cell})

    def _needs_refresh(self) -> bool:
        s = self.s
        open_ = [t for t in s.tasks.values() if t.status in ("pending", "assigned") and not s.trucks[t.truck].hold]
        if not open_ or s.frozen:
            return False
        if s.tick - self._last_plan_tick >= self._refresh_ticks():
            return True
        idle = any(r.usable and not r.queue and not r.load and not r.wants_charge for r in s.robots.values())
        waiting = any(t.status == "pending" and not t.unreachable for t in open_)
        if idle and waiting and s.tick - self._last_rebalance >= s.phys.handle_ticks:
            self._last_rebalance = s.tick
            return True
        return False

    def _routine_dispatch(self) -> None:
        for o in self.planner.dispatch():
            self._log_order(o, None)

    def _log_order(self, o: dict, run: int | None) -> None:
        s = self.s
        r = s.robots[o["robot"]]
        key = o["key"]
        if key.startswith("task:"):
            t = s.tasks[key.split(":", 1)[1]]
            what = f"shelf {t.shelf} -> {t.truck}"
        elif key.startswith("yield:"):
            what = "wait at parking until the aisle is clear"
        else:
            what = {"home": "return to parking", "charge": "go to charger"}[key]
        if o["was"] is not None:
            s.log("planner", f"{r.name} rerouted", f"{what}: new route of {o['steps']} squares "
                  f"(was {o['was'] - 1})", "action", run)
        else:
            s.log("planner", f"Route to {r.name}", f"{what}, {o['steps']} squares", "routine", run)

    # ================================================================ progress
    def _progress(self, p: dict) -> None:
        s = self.s
        r = s.robots[p["robot"]]
        task = s.tasks.get(p.get("task") or "")
        if p["type"] == "picked" and task:
            task.status = "picked"
        elif p["type"] == "dropped" and task and task.status != "done":
            task.status, task.robot = "done", r.id
            truck = s.trucks[task.truck]
            truck.loaded += 1
            s.kpi["delivered"] += 1
            if task.id in r.queue:
                r.queue.remove(task.id)
            if truck.remaining == 0:
                truck.done_tick, truck.eta = s.tick, None
                nxt = [t for t in s.active_trucks() if not t.hold]
                tail = f" {nxt[0].id} is next." if nxt else " All ordered trucks are loaded."
                s.log("reporter", f"{truck.id} fully loaded", f"{truck.loaded}/{truck.needed} at {s.now()}", "good")
                s.say("fleetmind", f"{truck.id} is fully loaded at {s.now()} ({truck.loaded} pallets).{tail}", "good")
        elif p["type"] == "charged":
            r.wants_charge, r.charge_cell = False, None
            self._incidents.append({"type": "charged", "robot": r.id})

    # ================================================================ entry points
    async def handle_command(self, text: str, req: str | None = None, about_run: int | None = None) -> None:
        """Parse a supervisor message (may call the LLM) and queue it for the graph.

        Commands are taken one at a time: a second message waits until the first has been applied,
        so it is read against the right pending question ("cancel Truck 2" then a quick "yes")."""
        async with self._cmd_lock:
            prev = self._cmd_done
            if prev is not None and not prev.is_set():
                try:
                    await asyncio.wait_for(prev.wait(), timeout=30)
                except asyncio.TimeoutError:
                    pass
            s = self.s
            s.kpi["commands"] += 1
            s.say("supervisor", text, "command", {"req": req} if req else None)
            ctx = {"shelves": s.grid.shelf_names(), "trucks": list(s.trucks),
                   "robots": [r.name for r in s.robots.values()],
                   "aisles": [a["name"] for a in s.layout.get("aisles", [])],
                   "pending": self.pending,
                   "history": [{"role": m["role"], "text": m["text"]} for m in s.chat[-7:-1]]}
            try:
                parsed = await self.command.parse(text, ctx)
            except Exception as e:
                s.say("fleetmind", "Sorry, I could not read that message. Please try again.", "error",
                      {"req": req, "error": True})
                s.log("command", "Could not read the message", f"{type(e).__name__}: {e}"[:200], "warn")
                raise
            done = asyncio.Event()
            self._cmd_done = done
            self._queue.append({"kind": "command", "text": text, "parsed": parsed, "req": req,
                                "about_run": about_run, "_done": done})

    async def command_and_wait(self, text: str) -> None:
        await self.handle_command(text)
        await self.drain()

    async def drain(self) -> int:
        n = 0
        while self._queue:
            trigger = self._queue.popleft()
            done = trigger.pop("_done", None)
            self._runs += 1
            try:
                await self.graph.ainvoke({"run": self._runs, "trigger": trigger})
            except Exception as e:
                self.s.log("orchestrator", "Run failed", f"{type(e).__name__}: {e}"[:200], "warn", self._runs)
                if trigger["kind"] == "command":
                    self.s.say("fleetmind", "Sorry, that did not work. Nothing was changed on the floor.", "error",
                               {"req": trigger.get("req"), "error": True, "run": self._runs})
                raise
            finally:
                if done is not None:
                    done.set()
            n += 1
        return n

    # ================================================================ nodes
    async def _n_understand(self, run: Run) -> dict:
        s = self.s
        parsed = run["trigger"]["parsed"]
        src = {"claude": "Claude", "muse": "Muse Spark"}.get(parsed["source"], "rule parser")
        if parsed.get("error"):
            s.log("command", "LLM unavailable, using rule parser", parsed["error"], "warn", run["run"])
        s.log("command", "Understood instruction", f"\"{run['trigger']['text']}\" ({src}, {parsed['ms']} ms)",
              "info", run["run"], {"intents": parsed["intents"]})
        return {}

    async def _n_decide(self, run: Run) -> dict:
        out: Run = {"replan": False, "commit": True, "act": False, "quiet": False, "kind": "reply",
                    "headline": [], "post": [], "counted": 0}
        trig = run["trigger"]
        if trig["kind"] == "command":
            for intent in trig["parsed"]["intents"]:
                self._apply_intent(intent, out, run["run"])
        elif trig["kind"] == "refresh":
            out.update(replan=True, quiet=True)
        else:
            out["kind"] = "alert"
            for inc in trig["incidents"]:
                self._apply_incident(inc, out, run["run"])
            if all(i["type"] in QUIET_INCIDENTS for i in trig["incidents"]):
                out["quiet"] = True
        return out

    async def _n_plan(self, run: Run) -> dict:
        s = self.s
        plan = self.planner.assign(commit=run.get("commit", True))
        self._last_plan_tick = s.tick
        if not run.get("quiet"):
            s.kpi["replans"] += 1
            routes = "; ".join(f"{s.robots[rid].short}: {len(q)}" for rid, q in plan["routes"].items()) or "none"
            if plan["note"]:
                s.log("planner", "Solver fallback", plan["note"], "warn", run["run"])
            if plan["tasks"]:
                s.log("planner", f"Plan solved with {plan['solver']} in {plan['ms']} ms",
                      f"{plan['tasks']} pallets over {plan['vehicles']} forklifts: about {plan['options']} possible "
                      f"plans. Searched until the time limit and kept the best found. {_tried(plan)}"
                      f"Queue sizes: {routes}",
                      "action", run["run"])
            else:
                s.log("planner", "Plan checked", "No unassigned pallets; forklifts keep their current jobs",
                      "action", run["run"])
        return {"plan": plan}

    async def _n_act(self, run: Run) -> dict:
        t0 = time.perf_counter()
        sent = self.planner.dispatch()
        route_ms = (time.perf_counter() - t0) * 1000
        for o in sent:
            self._log_order(o, run["run"])
        if sent and not run.get("quiet"):
            # Stopwatch for this decision, in real milliseconds: what the supervisor waited for, and for how long.
            trig, plan = run["trigger"], run.get("plan") or {}
            trace = {"trigger": trig["kind"],
                     "understand_ms": trig["parsed"]["ms"] if trig["kind"] == "command" else None,
                     "understand_by": trig["parsed"]["source"] if trig["kind"] == "command" else None,
                     "assign_ms": plan.get("ms") if plan.get("tasks") else None,
                     "solver": plan.get("solver"), "options": plan.get("options"),
                     "tasks": plan.get("tasks"), "vehicles": plan.get("vehicles"),
                     "routes_ms": round(route_ms, 1), "orders": len(sent), "tick": self.s.tick}
            parts = [f"understanding {trace['understand_ms']} ms"] if trace["understand_ms"] is not None else []
            if trace["assign_ms"] is not None:
                parts.append(f"assignment {trace['assign_ms']} ms")
            parts.append(f"routes {trace['routes_ms']} ms")
            self.s.log("orchestrator", f"{len(sent)} order(s) sent over the bus",
                       ", ".join(self.s.robots[o["robot"]].name for o in sent) + ". Time spent: " + ", ".join(parts)
                       + ". Forklifts start on the next clock step.", "action", run["run"], {"trace": trace})
        self.s.kpi["plan_ms"].append(route_ms)
        return {"sent": sent}

    async def _n_report(self, run: Run) -> dict:
        s = self.s
        if run.get("counted") and run["trigger"]["kind"] == "incident":
            s.kpi["auto_resolved"] += run["counted"]
        if run.get("quiet"):
            return {}
        rep = self.reporter
        facts: list[str] = []
        etas: list[str] = []
        sent = run.get("sent") or []
        for item in run.get("post", []):
            kind = item[0]
            if kind == "team":
                team = rep.team_for(item[1])
                if team:
                    facts.append(f"{rep.join(team)} {'is' if len(team) == 1 else 'are'} on it.")
                else:
                    facts.append("No forklift is free for it yet; it is queued.")
            elif kind == "switch":
                facts += rep.switch_lines(item[1])
            elif kind == "eta":
                etas += [l for l in rep.eta_lines(item[1]) if l not in etas]
            elif kind == "rerouted":
                re_ = [o for o in sent if o["was"] is not None]
                if re_:
                    facts.append("New route for " + rep.join([s.robots[o["robot"]].name for o in re_]) + ".")
            elif kind == "text":
                facts.append(item[1])
            elif kind == "raw":
                etas.append(item[1])
        text = rep.compose(" ".join(run.get("headline", [])), facts, etas)
        if text:
            kind = run.get("kind", "reply")
            s.log("reporter", "Reported to supervisor", text.split("\n")[0][:140], "info", run["run"])
            meta = {"run": run["run"]}
            if run["trigger"].get("req"):
                meta["req"] = run["trigger"]["req"]
            s.say("fleetmind", text, kind, meta)
        return {}

    # ================================================================ intents
    def _apply_intent(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        action = i.get("action", "unknown")
        if self.pending and action == self.pending["intent"].get("action") and self.pending["kind"] == "clarify":
            i = {**self.pending["intent"], **{k: v for k, v in i.items() if v is not None}}
        if action == "confirm":
            if self.pending and self.pending["kind"] == "confirm":
                more = self.pending.get("more", [])
                i, self.pending = {**self.pending["intent"], "_confirmed": True}, None
                action = i["action"]
                getattr(self, f"_do_{action}", self._do_unknown)(i, out, run)
                for extra in more:
                    extra = {**extra, "_confirmed": True}
                    getattr(self, f"_do_{extra['action']}", self._do_unknown)(extra, out, run)
                return
            else:
                out["headline"].append("There is nothing waiting for confirmation.")
                return
        elif action == "deny":
            self.pending = None
            out["headline"].append("Okay, nothing changed.")
            return
        handler = getattr(self, f"_do_{action}", self._do_unknown)
        handler(i, out, run)

    def _ask(self, kind: str, intent: dict, question: str, out: Run, run: int) -> None:
        same = self.pending and self.pending.get("run") == run and self.pending["kind"] == kind == "confirm"
        if same:           # a second order of the same message also needs a yes: one answer covers both
            self.pending["more"].append(intent)
        else:
            self.pending = {"kind": kind, "intent": intent, "question": question, "run": run, "more": []}
        self.s.log("command", "Asked the supervisor" if kind == "clarify" else "Asked for confirmation",
                   question, "warn", run)
        out["headline"].append(question)

    def _truck(self, i: dict, out: Run, key: str = "truck"):
        t = self.s.find_truck(i.get(key))
        if t is None and i.get(key):
            out["headline"].append(f"There is no {i[key]} on this site (trucks: {', '.join(self.s.trucks)}).")
        return t

    def _resolve_departure(self, i: dict) -> None:
        """Turn "leaves in N minutes" into a clock time once, so a later "yes" keeps the same time."""
        s = self.s
        if i.get("departs_in_minutes") and not i.get("departs"):
            i["departs"] = s.clock.after(s.tick, int(i["departs_in_minutes"]))

    def _do_move(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        known = s.grid.shelf_names()
        names: list[str] = []
        for x in (i.get("shelves") or [i.get("shelf")]):
            x = (x or "").strip().upper().replace("SHELF ", "")
            if x and x not in names:
                names.append(x)
        missing = []
        if not i.get("pallets"):
            missing.append("how many pallets")
        if not names:
            missing.append("which shelf")
        if not i.get("truck"):
            missing.append("which truck")
        if missing:
            self._ask("clarify", i, f"To set that up I still need to know {' and '.join(missing)}.", out, run)
            return
        truck = s.find_truck(i["truck"])
        unknown = [x for x in names if x not in known]
        if truck is None or unknown:
            bad = f"{i['truck']}" if truck is None else f"shelf {', '.join(unknown)}"
            self._ask("clarify", i, f"I can't find {bad} on this site. Shelves: {', '.join(known)}. "
                      f"Trucks: {', '.join(s.trucks)}. Which one did you mean?", out, run)
            return
        n = int(i["pallets"])
        where = ("shelf " + names[0]) if len(names) == 1 else "shelves " + self.reporter.join(names)
        self._resolve_departure(i)
        if i.get("departs") and not i.get("_confirmed"):
            self._set_departure(truck, i["departs"])
        widened = None if i.get("_confirmed") else self._widen_team(truck, names, n, i.get("forklifts"))
        if widened:
            # a team size is a wish, a departure is a deadline: free forklifts join when they help
            i["forklifts"], i["_team_note"] = widened[0], widened[1]
        late = None if i.get("_confirmed") else self._late_by(truck, names, n, i.get("forklifts"))
        if late:
            mins, k = late
            self._ask("confirm", i, f"{n} pallets from {where} need about {s.clock.minutes(self._order_ticks(truck, names, n, k))} "
                      f"min with {k} forklift{'s' if k != 1 else ''}, so {truck.id} would leave about {mins} min after its "
                      f"{truck.departs} departure. Go ahead? (yes / no)", out, run)
            return
        if not (self.pending and self.pending.get("run") == run):
            self.pending = None
        picks = self._picks_for(names, n)
        names = [x for x in names if any(p[0] == x for p in picks)]
        if not picks:
            out["headline"].append(f"{where.capitalize()} cannot be reached right now, so I did not create the order.")
            return
        k = i.get("forklifts")
        job = Job(s.next_id("job-"), truck.id, ", ".join(names), n, k if k and k < len(s.robots) else None,
                  bool(i.get("urgent")), created=s.tick)
        s.jobs[job.id] = job
        for name, slot, access in picks:
            tid = s.next_id("T")
            s.tasks[tid] = Task(tid, job.id, truck.id, name, slot, access, created=s.tick)
        truck.needed += n
        truck.done_tick = None
        if job.urgent:
            truck.rank, truck.pinned = -float(s.tick + 1), True
        where = ("shelf " + names[0]) if len(names) == 1 else "shelves " + self.reporter.join(names)
        using = f", using {k} forklift{'s' if k != 1 else ''}" if job.forklifts else ""
        urgent = " (urgent, moved to the front)" if job.urgent else ""
        out["headline"].append(f"Understood: {n} pallet{'s' if n != 1 else ''} from {where} to "
                               f"{truck.id}{using}{urgent}.")
        if i.get("departs"):
            said = self._set_departure(truck, i["departs"])
            if said:
                out["headline"].append(said)
        if i.get("_team_note"):
            out["headline"].append(i["_team_note"])
        s.log("orchestrator", "New loading job", f"{n} x {where} -> {truck.id}{using}", "action", run)
        out["post"] += [("team", truck.id), ("eta", truck.id)]
        out["replan"] = True
        if job.urgent:
            out["commit"] = False

    def _refresh_ticks(self) -> int:
        """Re-plan at least once per pallet cycle: two handlings and a crossing of the site."""
        if getattr(self, "_refresh", None) is None:
            self._refresh = 2 * self.s.phys.handle_ticks + self.s.nav.diameter()
        return self._refresh

    def _picks_for(self, names: list[str], n: int) -> list[tuple[str, Cell, Cell]]:
        """The pallet positions an order of n pallets takes: shared in turn between the named
        shelves, spread along each shelf. (shelf, slot, pick square) per pallet."""
        s = self.s
        slots: dict[str, list] = {}
        for name in names:
            seen = set()
            for slot, access in sorted(s.grid.shelf_slots(name)):
                if slot not in seen and s.nav.passable(access):
                    seen.add(slot)
                    slots.setdefault(name, []).append((slot, access))
        names = [x for x in names if x in slots]
        if not names:
            return []
        offset = len(s.jobs) + 1
        out = []
        for j in range(n):
            name = names[j % len(names)]
            own = slots[name]
            slot, access = own[(offset + (j // len(names)) * 3) % len(own)]
            out.append((name, slot, access))
        return out

    def _order_ticks(self, truck, shelves, n: int, k: int) -> int:
        """Forecast of the steps until this truck is loaded if n pallets from these shelves are added
        for a team of k forklifts (planner.forecast: forklifts, truck door and rack aisles)."""
        shelves = [shelves] if isinstance(shelves, str) else list(shelves)
        usable = sum(1 for r in self.s.robots.values() if r.usable)
        team = k if k < usable else None
        extra = [(truck.id, pick, team) for _, _, pick in self._picks_for(shelves, n)]
        return self.planner.forecast(extra).get(truck.id, 0)

    def _widen_team(self, truck, shelf, n: int, team: int | None):
        """If the asked team would make the truck late and more forklifts are free, return the
        smallest team that loads it on time (or everyone, if none can) and a sentence about it."""
        s = self.s
        usable = sum(1 for r in s.robots.values() if r.usable)
        if not team or team >= usable:
            return None
        need = lambda k: s.tick + self._order_ticks(truck, shelf, n, k)
        if need(team) <= truck.departs_tick:
            return None
        best = next((k for k in range(team + 1, usable + 1) if need(k) <= truck.departs_tick), usable)
        if need(best) >= need(team):
            return None                                    # more forklifts would not help: the aisle is the limit
        on_time = need(best) <= truck.departs_tick
        note = (f"With {team} forklift{'s' if team != 1 else ''} {truck.id} would leave about "
                f"{s.clock.minutes(need(team) - truck.departs_tick)} min late, so I am using {best}"
                + (" and it leaves on time." if on_time else " to cut the delay."))
        return (None if best >= usable else best), note

    def _late_by(self, truck, shelf, n: int, team: int | None):
        """(minutes late, forklifts) if the order cannot be loaded before the truck leaves, else None."""
        s = self.s
        usable = sum(1 for r in s.robots.values() if r.usable)
        k = min(team, usable) if team else usable
        if k < 1:
            return None
        finish = s.tick + self._order_ticks(truck, shelf, n, k)
        if finish <= truck.departs_tick:
            return None
        return s.clock.minutes(finish - truck.departs_tick), k

    def _do_prioritize(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        truck = self._truck(i, out)
        if truck is None:
            if not i.get("truck"):
                self._ask("clarify", i, "Which truck should be prioritized?", out, run)
            return
        self.pending = None
        truck.rank, truck.pinned, truck.hold, truck.late = -float(s.tick + 1), True, False, False
        head = f"Understood: {truck.id} is now first."
        late = s.find_truck(i.get("late_truck"))
        if late and late.id != truck.id:
            late.late, late.rank = True, 1e6 + s.tick
            head = f"Understood: {truck.id} is now first; {late.id} is late and can wait."
        out["headline"].append(head)
        s.log("orchestrator", "Priority changed", f"{truck.id} first" + (f", {late.id} last" if late else ""),
              "action", run)
        if truck.remaining == 0:
            out["post"].append(("text", f"{truck.id} has nothing left to load, so nothing changes on the floor."))
        out["post"] += [("switch", truck.id), ("eta", None)]
        out.update(replan=True, commit=False)

    def _set_departure(self, truck, text) -> str | None:
        """Set when a truck leaves. Returns a sentence about it, or None if the time was not usable."""
        s = self.s
        when = clock_time(str(text))
        if when is None:
            return None
        tick = s.clock.tick_of(when)
        if tick <= s.tick:
            return f"{when} has already passed (it is {s.clock.at(s.tick)}), so {truck.id} keeps its {truck.departs} departure."
        truck.departs, truck.departs_tick, truck.risk_warned = when, tick, False
        if not truck.pinned and not truck.late:
            truck.rank = float(tick)                 # trucks are loaded in order of departure
        s.log("orchestrator", "Departure set", f"{truck.id} leaves at {when}", "action", None)
        return f"{truck.id} now leaves at {when}."

    def _do_depart(self, i: dict, out: Run, run: int) -> None:
        truck = self._truck(i, out)
        if truck is None:
            if not i.get("truck"):
                self._ask("clarify", i, "Which truck's departure time should I set?", out, run)
            return
        self._resolve_departure(i)
        said = self._set_departure(truck, i.get("departs")) if i.get("departs") else None
        if said is None:
            self._ask("clarify", i, f"What time does {truck.id} leave? Say it like \"{truck.id} leaves at 16:00\".", out, run)
            return
        self.pending = None
        out["headline"].append(said if "already passed" in said else "Understood: " + said)
        out["post"].append(("eta", truck.id if truck.remaining else None))
        out.update(replan=True, commit=False)

    def _do_delay(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        truck = self._truck(i, out)
        if truck is None:
            return
        self.pending = None
        truck.late, truck.rank = True, 1e6 + s.tick
        mins = i.get("delay_minutes")
        if mins:
            truck.departs_tick += round(int(mins) * 60 / s.phys.tick_s)
            truck.departs = s.clock.at(truck.departs_tick)
        out["headline"].append(f"Understood: {truck.id} is late" + (f" by {mins} min" if mins else "")
                               + ". The other trucks go first; it resumes after.")
        s.log("orchestrator", "Truck delayed", f"{truck.id} moved to the back of the queue", "action", run)
        out["post"].append(("eta", None))
        out.update(replan=True, commit=False)

    def _do_hold(self, i: dict, out: Run, run: int) -> None:
        truck = self._truck(i, out)
        if truck is None:
            return
        self.pending = None
        truck.hold = True
        out["headline"].append(f"Understood: loading of {truck.id} is on hold. Forklifts already carrying a "
                               "pallet for it finish their drop.")
        self.s.log("orchestrator", "Truck on hold", truck.id, "action", run)
        out["post"].append(("eta", None))
        out.update(replan=True, commit=False)

    def _do_resume(self, i: dict, out: Run, run: int) -> None:
        truck = self._truck(i, out)
        if truck is None:
            if i.get("truck"):
                return                  # a truck was named but does not exist: _truck said so
            return self._do_resume_all(i, out, run)
        self.pending = None
        truck.hold = False
        out["headline"].append(f"Understood: {truck.id} resumes loading.")
        out["post"] += [("team", truck.id), ("eta", truck.id)]
        out["replan"] = True

    def _do_cancel(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        truck = self._truck(i, out)
        if truck is None:
            return
        open_ = [t for t in s.open_tasks(truck.id) if t.status != "picked"]
        if not open_:
            out["headline"].append(f"{truck.id} has nothing left to cancel.")
            return
        if not i.get("_confirmed"):
            self._ask("confirm", i, f"Cancel the remaining {len(open_)} pallets for {truck.id}? (yes / no)", out, run)
            return
        for t in open_:
            t.status = "cancelled"
        for r in s.robots.values():
            r.queue = [q for q in r.queue if s.tasks[q].status != "cancelled"]
        truck.needed = truck.loaded + len([t for t in s.open_tasks(truck.id)])
        out["headline"].append(f"Done: cancelled {len(open_)} pallets for {truck.id}.")
        s.log("orchestrator", "Order cancelled", f"{len(open_)} pallets for {truck.id}", "action", run)
        out["post"].append(("eta", None))
        out.update(replan=True, commit=False)

    def _do_eta(self, i: dict, out: Run, run: int) -> None:
        truck = self.s.find_truck(i.get("truck"))
        if i.get("truck") and truck is None:
            self._truck(i, out)
            return
        if not any(t.needed for t in self.s.trucks.values()):
            out["headline"].append("No trucks have pallets ordered yet.")
            return
        out["post"].append(("eta", truck.id if truck else None))
        out["replan"] = bool(self.s.open_tasks())
        out["quiet"] = False

    def _do_status(self, i: dict, out: Run, run: int) -> None:
        out["post"].append(("raw", self.reporter.status()))

    def _do_help(self, i: dict, out: Run, run: int) -> None:
        out["post"].append(("raw", self.reporter.help()))

    def _do_thanks(self, i: dict, out: Run, run: int) -> None:
        open_ = len(self.s.open_tasks())
        out["headline"].append("You're welcome. " + (f"{open_} pallet{'s' if open_ != 1 else ''} still to move; "
                               "I'm watching the floor." if open_ else "Nothing is waiting; the fleet is parked."))

    def _do_unknown(self, i: dict, out: Run, run: int) -> None:
        q = i.get("question") or "I did not understand that. Could you rephrase it?"
        self.s.log("command", "Needs clarification", q, "warn", run)
        out["headline"].append(q)

    def _do_report_obstacle(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        cells = s.grid.aisle(i.get("aisle") or "")
        if not cells:
            names = ", ".join(a["name"] for a in s.layout.get("aisles", []))
            out["headline"].append(f"I don't know that aisle. Aisles here: {names}.")
            return
        name = i["aisle"]
        self.closed_aisles[name] = set(cells)
        s.known_obstacles.update(cells)
        s.nav.invalidate()
        for r in s.robots.values():
            if any(c in s.known_obstacles for c in r.remaining_cells()[1:]):
                r.reroute = True
        out["headline"].append(f"Understood: {name} is closed. I will keep every forklift out of it.")
        s.log("orchestrator", "Aisle closed by supervisor", name, "action", run)
        out["post"] += [("rerouted",), ("eta", None)]
        out["replan"] = True

    def _do_clear_obstacle(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        cells = s.grid.aisle(i.get("aisle") or "")
        if not cells:
            out["headline"].append("I don't know that aisle.")
            return
        s.known_obstacles.difference_update(cells)
        self.closed_aisles.pop(i["aisle"], None)
        s.nav.invalidate()
        out["headline"].append(f"Understood: {i['aisle']} is open again. Routes may use it from now on.")
        s.log("orchestrator", "Aisle reopened", i["aisle"], "action", run)
        out["post"].append(("eta", None))
        out["replan"] = True

    def _do_charge(self, i: dict, out: Run, run: int) -> None:
        r = self.s.find_robot(i.get("robot"))
        if r is None:
            if i.get("robot"):
                out["headline"].append(f"There is no {i['robot']} here (forklifts: "
                                       f"{', '.join(x.name for x in self.s.robots.values())}).")
            else:
                out["headline"].append("Which forklift should charge? " + ", ".join(x.name for x in self.s.robots.values()))
            return
        self.pending = None
        why = ("is offline, so it cannot receive the order. Check its radio first" if not r.online else
               "has broken down and cannot drive to a charger. It needs a technician first" if r.broken else None)
        if why:
            out["headline"].append(f"{r.name} {why}.")
            self.s.log("orchestrator", "Charge not sent", f"{r.name} {why}", "warn", run)
            return
        if r.status == "charging":
            out["headline"].append(f"{r.name} is already charging ({round(r.battery)}%).")
            return
        if r.wants_charge:
            out["headline"].append(f"{r.name} is already on its way to a charger ({round(r.battery)}%).")
            return
        r.wants_charge = True
        tail = " after it drops its pallet" if r.load else ""
        out["headline"].append(f"Understood: {r.name} goes to charge{tail} ({round(r.battery)}% now). "
                               "Its tasks are shared out to the others.")
        self.s.log("orchestrator", "Charge requested", r.name, "action", run)
        out["post"].append(("eta", None))
        out.update(replan=True, commit=True)

    def _do_pause_all(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        s.frozen = True
        for r in s.robots.values():
            self.bus.publish(self.topics.instant(r.id), {"actions": [{"type": "pause"}]})
        out["headline"].append("All forklifts are stopping now. Say \"resume all\" to continue.")
        s.log("orchestrator", "Fleet stop", "pause sent to every forklift", "warn", run)

    def _do_resume_all(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        s.frozen = False
        for r in s.robots.values():
            self.bus.publish(self.topics.instant(r.id), {"actions": [{"type": "resume"}]})
            r.paused = False
            r.reroute = True
        out["headline"].append("Fleet resumed.")
        s.log("orchestrator", "Fleet resumed", "", "action", run)
        out["post"].append(("eta", None))
        out["replan"] = True

    # ================================================================ incidents
    def _release(self, rid: str, keep_carried: bool = True) -> int:
        """Give a robot's queued pallets back to the pool."""
        s = self.s
        r = s.robots[rid]
        n = 0
        carried = (r.load or {}).get("taskId")
        for tid in list(r.queue):
            t = s.tasks.get(tid)
            if t is None or (keep_carried and tid == carried):
                continue
            if t.status in ("assigned", "picked"):
                t.status, t.robot = "pending", None
                n += 1
            r.queue.remove(tid)
        return n

    def _apply_incident(self, inc: dict, out: Run, run: int) -> None:
        s = self.s
        kind = inc["type"]
        r = s.robots.get(inc.get("robot", ""))
        if kind == "obstacle":
            cell = inc["cell"]
            s.kpi["incidents"] += 1
            out["counted"] += 1
            s.known_obstacles.add(cell)
            s.nav.invalidate()
            hit = [q for q in s.robots.values() if cell in q.remaining_cells()[1:]]
            for q in hit:
                q.reroute = True
            s.log("monitor", f"Obstacle detected at {s.place(cell)}",
                  f"{r.name} reported its next square blocked. Routes invalid: "
                  f"{', '.join(q.name for q in hit) or 'none'}", "alert", run)
            s.log("orchestrator", "Monitor -> Planner", "obstacle added to the master map, re-planning", "action", run)
            out["headline"].append(f"{r.name} found {s.place(cell)} blocked. I marked it on the map and re-planned "
                                   "without stopping the fleet.")
            out["post"] += [("rerouted",), ("eta", None)]
            out["replan"] = True
        elif kind in ("traffic", "reroute"):
            if kind == "traffic":
                other = s.robots[inc["other"]]
                s.log("monitor", "Traffic conflict" + (" (head-on)" if inc.get("mutual") else ""),
                      f"{r.name} has been waiting for {other.name} at {s.place(inc['cell'])}", "warn", run)
                s.kpi["incidents"] += 1
                out["counted"] += 1
            r.reroute = True
            out["act"] = True
        elif kind == "order_rejected":
            s.log("monitor", "Order rejected", f"{r.name}: {inc.get('reason', '')}", "warn", run)
            out["act"] = True
        elif kind == "breakdown":
            s.kpi["incidents"] += 1
            out["counted"] += 1
            carried = (r.load or {}).get("taskId")
            n = self._release(r.id, keep_carried=False)
            if carried and carried in s.tasks:
                # the pallet is stuck on the broken forklift: a replacement is picked from the shelf
                s.tasks[carried].status, s.tasks[carried].robot = "pending", None
            r.clear_order()
            s.log("monitor", f"{r.name} broke down", f"{inc.get('error')} at {s.place(r.pos)}", "alert", run)
            s.log("orchestrator", "Monitor -> Planner", f"{n} pallet(s) released for reassignment", "action", run)
            out["headline"].append(f"{r.name} has broken down ({inc.get('error')}) at {s.place(r.pos)}. "
                                   + (f"I gave its {n} pallet{'s' if n != 1 else ''} to the other forklifts and "
                                      "they route around it." if n or carried else
                                      "It had no pallets queued; the others route around it."))
            out["post"].append(("eta", None))
            out.update(replan=True, commit=True)
        elif kind == "offline":
            s.kpi["incidents"] += 1
            out["counted"] += 1
            n = self._release(r.id)
            r.clear_order()
            s.log("monitor", f"{r.name} went silent", f"no report for {inc['silent_for']} ticks "
                  f"(last seen at {s.place(r.pos)})", "alert", run)
            s.log("orchestrator", "Monitor -> Planner", f"tasks paused, {n} reassigned", "action", run)
            gone = (f"{r.name} lost its connection (the broker reported it, last seen at {s.place(r.pos)})"
                    if inc.get("will") else
                    f"{r.name} has gone silent (no report for {round(inc['silent_for'] * s.clock.seconds)} s, last seen at "
                    f"{s.place(r.pos)})")
            out["headline"].append(f"{gone}. I paused its tasks"
                                   + (f", reassigned {n} pallet{'s' if n != 1 else ''}" if n else "")
                                   + " and keep the others clear of it. Please check it.")
            out["post"].append(("eta", None))
            out.update(replan=True, commit=True)
        elif kind in ("online", "recovered"):
            r.reroute = True
            word = "is back online" if kind == "online" else "is repaired"
            s.log("monitor", f"{r.name} {word}", "", "good", run)
            out["headline"].append(f"{r.name} {word} and rejoins the plan.")
            out["post"].append(("eta", None))
            out.update(replan=True, commit=True)
        elif kind == "low_battery":
            s.kpi["incidents"] += 1
            out["counted"] += 1
            n = self._release(r.id)
            s.log("monitor", f"{r.name} battery low", f"{round(inc['battery'])}%", "warn", run)
            s.log("orchestrator", "Monitor -> Planner", f"send to charger, {n} pallet(s) reassigned", "action", run)
            tail = " after it drops its pallet" if r.load else ""
            out["headline"].append(f"{r.name} is down to {round(inc['battery'])}% battery: it goes to charge{tail}"
                                   + (f" and I reassigned {n} pallet{'s' if n != 1 else ''}." if n else "."))
            out["post"].append(("eta", None))
            out.update(replan=True, commit=True)
        elif kind == "charged":
            s.log("monitor", f"{r.name} charged", f"{round(r.battery)}%, back in rotation", "good", run)
            out["replan"] = True
        elif kind == "deadline_risk":
            t = s.trucks[inc["truck"]]
            eta = t.forecast_eta if t.forecast_eta is not None else t.eta
            when = s.clock.at(max(eta, s.tick)) if eta is not None else "later than planned"
            margin = inc.get("margin")
            gap = (f"about {max(1, round(-margin))} min after its {t.departs} departure" if margin is not None and margin < 0
                   else f"with less than a minute to spare before its {t.departs} departure")
            s.log("monitor", f"{t.id} at risk", f"expected {when}, departs {t.departs}", "warn", run)
            out["headline"].append(f"Heads up: {t.id} is now expected at {when}, {gap}. "
                                   f"Say \"prioritize {t.id}\" if it must leave on time.")
        elif kind == "map_changed":
            cell = inc["cell"]
            for q in s.robots.values():
                if cell in q.remaining_cells()[1:]:
                    q.reroute = True
            s.log("monitor", "Map edited", f"{s.place(cell)} is now "
                  f"{'an aisle' if inc['char'] in '.c' else 'a shelf'}", "info", run)
            out.update(replan=True, quiet=False)
            out["headline"].append(f"Map updated at {s.place(cell)}; routes re-checked.")
        elif kind == "cleared":
            s.log("monitor", "Obstacle cleared", f"staff report: {s.place(inc['cell'])} is free again", "good", run)
            out["headline"].append(f"{s.place(inc['cell'])} is clear again; routes may use it.")
            out["replan"] = True


def _tried(plan: dict) -> str:
    """One sentence on the solvers that competed for this plan, when more than one did."""
    tried = plan.get("tried") or {}
    if len(tried) < 2:
        return ""
    names = {"ortools": "OR-Tools", "fleetmind": "FleetMind LNS"}
    parts = ", ".join(f"{names.get(k, k)} cost {v:,}" for k, v in tried.items())
    return f"Two solvers ran on the same cost ({parts}); the cheaper plan was used. "
