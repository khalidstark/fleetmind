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
from .advisor import FAMILIES, LEVELS, AdvisorAgent, place_entity, robot_entity
from .command import CommandAgent, clock_time
from .monitor import MonitorAgent
from .planner import PlannerAgent
from .reporter import ReporterAgent
from .state import FleetState, Job, Task, plural
from .trace import link, th, truck_effect, trucks_view

MAX_ORDER = 2000        # pallets in one order: a slip of the finger must not create a million tasks
MAX_DELAY_MIN = 480     # "late by N min" beyond a shift is asked about before it moves a departure
QUIET_INCIDENTS = {"traffic", "reroute", "order_rejected", "charged"}
FOLLOW_TICKS = 8      # reroutes this soon after an incident, for the forklifts it touched, join its run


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
    choices: list[dict]
    actions: list[dict]
    link: dict               # a page the reply points to: {"label", "href"}
    alerts: list[str]
    lead: list[str]          # first sentence of the run's outcome (trace)
    focus: list[str]         # trucks the outcome talks about first
    level: str               # outcome level when the run itself sets it
    extra_ms: float          # measured work done for this decision before the run started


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
        self.closed_since: dict[str, int] = {}             # aisle a person closed -> when (asked again later)
        self._passed_told: dict[str, int] = {}             # truck -> passed departure already mentioned
        self.settings_path = None                          # set by the server: autonomy kept across restarts
        self._incidents: list[dict] = []
        self._queue: deque[dict] = deque()
        self._runs = 0
        self._last_plan_tick = 0
        self._last_rebalance = 0
        self._cmd_lock = asyncio.Lock()       # commands are understood and applied one at a time
        self._cmd_done: asyncio.Event | None = None
        self._traffic: dict[str, str] = {}    # forklift -> the one it waits for, until the conflict clears
        self._undo: list[tuple[int, str, list]] = []   # (run, what, [restore functions]) newest last
        self.last_reply_run: int | None = None
        self._stage_until = 0.0
        self._llm_fallback = False
        self._follow: dict | None = None      # the last incident run, which reroutes soon after may join
        self._joined = False                  # the run being made is a follow-up of an earlier one
        self._bus_ok = True
        self.advisor = AdvisorAgent(self)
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
        # a forklift standing on a square proves it is not blocked: drop obstacles it disproves. An
        # aisle a person closed stays closed: a forklift caught inside it proves nothing about the rest
        stood_on = {r.pos for r in s.robots.values() if r.online and not s.closed(r.pos)} & s.known_obstacles
        if stood_on:
            self.s.known_obstacles.difference_update(stood_on)
            self.s.nav.invalidate()
            for cell in stood_on:
                self._incidents.append({"type": "cleared", "cell": cell, "by": "forklift"})
        self._incidents += self.monitor.on_tick()
        self._repeat_stop()
        self.s.refresh_standing()                # broken or silent forklifts block their square
        if self._incidents:
            self._queue.append({"kind": "incident", "incidents": self._incidents})
            self._incidents = []
        elif self._needs_refresh():
            self._queue.append({"kind": "refresh"})
        else:
            self._routine_dispatch()

    def _repeat_stop(self) -> None:
        """A stop or a resume sent while a forklift's radio was down never arrived: if a forklift that
        reports again does not match the fleet (running during a stop, paused after it), say it again."""
        s = self.s
        for r in s.robots.values():
            if r.online and not r.broken and r.status != "charging" and s.tick - r.last_seen <= 1 \
                    and (r.status == "paused") != s.frozen:
                self.bus.publish(self.topics.instant(r.id),
                                 {"actions": [{"type": "pause" if s.frozen else "resume"}]})

    def _on_map(self, topic: str, msg: dict) -> None:
        cell = tuple(msg["cell"])
        self.s.grid.set(cell, msg["char"])
        if not any(cell in map(tuple, cells) for cells in self.closed_aisles.values()):
            self.s.known_obstacles.discard(cell)       # in a closed aisle it stays closed
        self.s.nav.invalidate()
        self._incidents.append({"type": "map_changed", "cell": cell, "char": msg["char"]})

    def _on_site_report(self, topic: str, msg: dict) -> None:
        cell = tuple(msg["cell"])
        if msg.get("type") == "cleared" and self.s.closed(cell):
            self.s.blocks[cell].pop("sensed", None)        # the spot is clear; the aisle stays the supervisor's call
        elif msg.get("type") == "cleared" and cell in self.s.known_obstacles:
            self.s.known_obstacles.discard(cell)
            self.s.nav.invalidate()
            for r in self.s.robots.values():               # what it saw there a step ago is out of date
                if r.blocked_cell == cell:
                    r.blocked_cell, r.blocked_ticks = None, 0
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
        s = self.s
        sent = self.planner.dispatch()
        f = self._follow
        if sent and f and s.tick <= f["until"] and any(o["robot"] in f["robots"] for o in sent):
            # a forklift touched by the last incident gets its new route a step later: same chain
            t0 = time.perf_counter()
            s.current_run, s.run_rows = f["run"], []
            try:
                for o in sent:
                    self._log_order(o, f["run"] if o["robot"] in f["robots"] else None, think=o["robot"] in f["robots"])
                self._finish_run(f["run"], {"kind": "dispatch"}, {"sent": sent}, f["before"], t0, f)
            finally:
                s.current_run = None
            return
        for o in sent:
            self._log_order(o, None)

    def _log_order(self, o: dict, run: int | None, think: bool = False) -> None:
        s = self.s
        r = s.robots[o["robot"]]
        key = o["key"]
        if key.startswith("task:"):
            t = s.tasks[key.split(":", 1)[1]]
            what = f"shelf {t.shelf} to {t.truck}"
        elif key.startswith("yield:"):
            what = "wait at parking until the aisle is clear"
        else:
            what = {"home": "return to parking", "charge": "go to charger"}[key]
        if o["was"] is not None:
            t = th("planner", "act", f"{r.name} takes a new route of {o['steps']} squares.",
                   f"Its old route had {o['was'] - 1} squares to go.") if think else None
            s.log("planner", f"{r.name} rerouted", f"{what}: new route of {o['steps']} squares "
                  f"(was {o['was'] - 1})", "action", run, thought=t)
        else:
            t = th("planner", "act", f"{r.name} gets a route of {o['steps']} squares to {what}.") if think else None
            s.log("planner", f"Route to {r.name}", f"{what}, {o['steps']} squares", "routine", run, thought=t)

    # ================================================================ progress
    def _progress(self, p: dict) -> None:
        s = self.s
        r = s.robots[p["robot"]]
        task = s.tasks.get(p.get("task") or "")
        if task and task.status == "cancelled" and p["type"] in ("picked", "dropped"):
            # its order was cancelled while the forklift was handling the pallet: it is delivered all
            # the same, so it counts for the truck again (else the truck shows 3 of 0)
            s.trucks[task.truck].needed += 1
        if p["type"] == "picked" and task and task.status != "done":     # done: another forklift brought it
            task.status, task.robot = "picked", r.id
            for x in s.robots.values():            # it was given to another one meanwhile: that one need not come
                if x is not r and task.id in x.queue:
                    x.queue.remove(task.id)
        elif p["type"] == "dropped" and task and task.status != "done":
            task.status, task.robot = "done", r.id
            truck = s.trucks[task.truck]
            truck.loaded += 1
            s.kpi["delivered"] += 1
            s.deliveries.append(s.tick)
            for x in s.robots.values():            # a replacement sent for the same pallet can stop
                if task.id in x.queue:
                    x.queue.remove(task.id)
            if truck.remaining == 0:
                truck.done_tick, truck.eta = s.tick, None
                nxt = [t for t in s.active_trucks() if not t.hold]
                tail = f" {nxt[0].id} is next." if nxt else " All ordered trucks are loaded."
                s.log("reporter", f"{truck.id} fully loaded", f"{truck.loaded}/{truck.needed} at {s.now()}", "good")
                s.say("fleetmind", f"{truck.id} is fully loaded at {s.now()} ({plural(truck.loaded, "pallet")}).{tail}", "good")
                if not nxt and not s.open_tasks():
                    self.advisor.shift_complete()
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
            self.set_stage("understanding", req)
            ctx = {"shelves": s.grid.shelf_names(), "trucks": list(s.trucks),
                   "robots": [r.name for r in s.robots.values()],
                   "aisles": [a["name"] for a in s.layout.get("aisles", [])],
                   "pending": self.pending,
                   "history": [{"role": m["role"], "text": m["text"]} for m in s.chat[-7:-1]]}
            try:
                parsed = await self.command.parse(text, ctx)
            except Exception as e:
                s.stage = None
                s.say("fleetmind", "Sorry, I could not read that message. Please try again.", "error",
                      {"req": req, "error": True})
                s.log("command", "Could not read the message", f"{type(e).__name__}: {e}"[:200], "warn")
                raise
            done = asyncio.Event()
            self._cmd_done = done
            self.set_stage("planning", req)
            self._queue.append({"kind": "command", "text": text, "parsed": parsed, "req": req,
                                "about_run": about_run, "_done": done})

    STAGES = {"understanding": "Understanding…", "planning": "Planning…", "sending": "Sending orders…"}

    def set_stage(self, stage: str | None, req: str | None = None, hold_s: float = 0.0) -> None:
        """The live 'what am I doing' line under the chat, driven by the command pipeline."""
        self.s.stage = {"stage": stage, "text": self.STAGES[stage], "req": req} if stage else None
        self._stage_until = time.monotonic() + hold_s if hold_s else 0.0

    def enqueue(self, trigger: dict) -> None:
        self._queue.append(trigger)

    def advise(self) -> int:
        """Run the Advisor (once per simulation step) and refresh the page-facing extras. Returns how
        many runs it queued. Called after the drain, never inside it."""
        s = self.s
        before = len(self._queue)
        for rid in [rid for rid in self._traffic if s.robots[rid].blocked_cell is None]:
            del self._traffic[rid]                # the jam cleared by itself
            s.kpi["auto_resolved"] += 1
        self.advisor.run()
        ok = bool(getattr(self.bus, "ok", True))
        if ok != self._bus_ok:
            # the Logs window shows bus trouble where it happened, not only in the server console
            self._bus_ok = ok
            err = getattr(self.bus, "last_error", None)
            s.log("orchestrator", "Message bus disconnected" if not ok else "Message bus connected again",
                  (err or "") if not ok else f"{getattr(self.bus, 'disconnects', 0)} disconnects so far",
                  "warn" if not ok else "good")
        if s.stage and self._stage_until and time.monotonic() > self._stage_until:
            s.stage = None
        mode = self.command.mode
        s.health = {"bus": getattr(self.bus, "kind", "memory"), "bus_ok": bool(getattr(self.bus, "ok", True)),
                    "llm": {"muse": "Muse Spark", "claude": "Claude"}.get(mode, "built-in rules"),
                    "llm_model": self.command.model if mode != "rules" else None,
                    "llm_fallback": self._llm_fallback}
        return len(self._queue) - before

    def team_limit(self, truck) -> bool:
        """Is this truck's open work held to a smaller team than the free forklifts?"""
        s = self.s
        usable = sum(1 for r in s.robots.values() if r.usable)
        jobs = {t.job for t in s.open_tasks(truck.id)}
        return any(s.jobs[j].forklifts and s.jobs[j].forklifts < usable for j in jobs if j in s.jobs)

    async def command_and_wait(self, text: str) -> None:
        await self.handle_command(text)
        await self.drain()

    async def drain(self) -> int:
        n = 0
        s = self.s
        while self._queue:
            trigger = self._queue.popleft()
            done = trigger.pop("_done", None)
            run_id, follow = self._run_for(trigger)
            t0 = time.perf_counter()
            before = follow["before"] if follow else trucks_view(s)
            s.current_run, s.run_rows, self._joined = run_id, [], follow is not None
            result: dict = {}
            try:
                result = await self.graph.ainvoke({"run": run_id, "trigger": trigger}) or {}
            except Exception as e:
                s.log("orchestrator", "Run failed", f"{type(e).__name__}: {e}"[:200], "warn", run_id,
                      thought=th("orchestrator", "report", "This decision failed, so nothing more was changed.",
                                 f"{type(e).__name__}: {e}"[:150]))
                if trigger["kind"] == "command":
                    s.say("fleetmind", "Sorry, that did not work. Nothing was changed on the floor.", "error",
                          {"req": trigger.get("req"), "error": True, "run": run_id})
                result = {"level": "warn", "lead": ["The decision failed and nothing more was changed."]}
                raise
            finally:
                try:
                    self._finish_run(run_id, trigger, result, before, t0, follow)
                except Exception as e:  # the chain is a view: never let it break a decision
                    s.log("orchestrator", "Could not write the decision steps", f"{type(e).__name__}: {e}"[:200], "warn")
                s.current_run, self._joined = None, False
                if done is not None:
                    done.set()
            n += 1
        return n

    # ================================================================ deadline moves: check before acting
    def _recheck_deadline(self, sg, trig: dict, out: Run, run: int) -> bool:
        """At the moment a deadline move is accepted (or made on its own), play it out again against
        doing nothing, across all trucks. Act only if it still clearly helps."""
        from . import whatif
        if sg is None or sg.family != "deadline":
            return True
        kind = whatif.kind_of(trig["intents"])
        tid = next((i.get("truck") for i in trig["intents"] if i.get("truck")), None)
        s = self.s
        if kind is None or tid not in s.trucks or not s.trucks[tid].remaining:
            return True
        verdict, ms = whatif.evaluate_all(self, tid, s.rules["whatif_ms"])
        self.advisor.whatif_times.append(ms)
        row = next((r for r in verdict["rows"] if r["kind"] == kind), None)
        ok = row is not None and row["helps"]
        base = next(r["res"] for r in verdict["rows"] if r["kind"] == "nothing")
        eff = whatif.effects(self, tid, base, row["res"]) if row else []
        label = whatif.LABEL[kind].format(t=tid)
        s.log("advisor", "Checked the move again" if ok else "The move no longer helps",
              f"{label}: " + ("; ".join(eff) or "no change") + f" (played out in {round(ms, 1)} ms)", "info" if ok else "warn",
              run, {"whatif": [{"kind": r["kind"], "gain": r["gain"], "net": r["net"], "helps": r["helps"]}
                               for r in verdict["rows"]]},
              thought=th("advisor", "compare", f"I played out {label.lower()} against doing nothing again."
                         if ok else f"{label} no longer gets {tid} out sooner.",
                         ("; ".join(eff) + ".") if (ok and eff) else
                         "Things changed since I suggested it." if not ok else None,
                         whatif.options(self, tid, {**verdict, "best": kind if ok else verdict["best"]}), ms=ms))
        if ok:
            return True
        better = verdict["best"]
        msg = (f"I checked again before acting: {label[:1].lower() + label[1:]} no longer gets {tid} out sooner, "
               "so I left the plan as it is.")
        if better:
            msg += f" {whatif.LABEL[better].format(t=tid)} would help now; it is offered on the alert."
            self.advisor.forget_deadline(tid)
        out["headline"].append(msg)
        out["lead"] = ["Nothing changed on the floor."]
        out["level"] = "info"
        if trig["kind"] == "advice":
            out["quiet"] = False
        return False

    def side_run(self, steps: list[tuple], lead: str, level: str = "info", focus: list[str] | None = None,
                 extra_ms: float = 0.0) -> int:
        """A decision made outside the graph (the Advisor weighing a move before offering it): it
        gets its own run, so its steps read as one chain like any other decision."""
        s = self.s
        self._runs += 1
        run = self._runs
        before, t0 = trucks_view(s), time.perf_counter()
        s.current_run, s.run_rows = run, []
        try:
            for agent, title, detail, lvl, data, thought in steps:
                s.log(agent, title, detail, lvl, run, data, thought=thought)
            self._finish_run(run, {"kind": "advisor"}, {"lead": [lead], "level": level, "focus": focus,
                                                       "extra_ms": extra_ms}, before, t0, None)
        finally:
            s.current_run = None
        return run

    # ================================================================ thought chains (agents/trace.py)
    def _plan_thought(self, plan: dict, owner: dict[str, str]) -> dict:
        """The planner's real comparison: the solvers that ran, their cost and time, and what moved."""
        from ..planning.assignment import PORTFOLIO_MAX
        tried, times = plan.get("tried") or {}, plan.get("times") or {}
        moved = sum(1 for rid, q in plan["routes"].items() for tid in q if owner.get(tid) not in (None, rid))
        new = sum(1 for q in plan["routes"].values() for tid in q if tid not in owner)
        facts = [("Possible plans", f"about {plan['options']}"), ("Pallets moved to another forklift", moved)]
        if new:
            facts.append(("Pallets given out for the first time", new))
        n, k = plan["tasks"], plan["vehicles"]
        if not k:
            return th("planner", "decide", f"No forklift is free, so {plural(n, 'pallet')} {'waits' if n == 1 else 'wait'} for one.", ms=plan["ms"])
        if len(tried) >= 2:
            best = min(tried.values())
            chosen = next(name for name, c in tried.items() if c == best)     # the solver kept (first of equals)
            opts = []
            for name, c in tried.items():
                pick = name == chosen
                opts.append({"label": _SOLVER_NAMES.get(name, name),
                             "result": f"cost {c:,}" + (f" in {times[name]} ms" if name in times else ""),
                             "chosen": pick,
                             "why_not": None if pick else (f"cost {c - best:,} more" if c > best else
                                                           "same cost, the first plan found was kept")})
            why = (f"{_SOLVER_NAMES.get(chosen, chosen)} found the cheaper plan. " if len(set(tried.values())) > 1 else
                   "Both found plans of the same cost. ") + \
                "Cost adds the steps until each pallet is loaded, urgent trucks counting more."
            return th("planner", "compare", f"Two solvers planned {plural(n, 'pallet')} over {plural(k, 'forklift')}.",
                      why, opts, facts, plan["ms"])
        name = next(iter(tried), "")
        why = (plan["note"] or None) if plan.get("note") else (
            f"Only FleetMind LNS runs above {PORTFOLIO_MAX} pallets, to stay inside the time limit."
            if name == "fleetmind" and n > PORTFOLIO_MAX else None)
        return th("planner", "compare", f"{plan['solver']} planned {plural(n, 'pallet')} over {plural(k, 'forklift')}.",
                  why, None, facts, plan["ms"])
    def _run_for(self, trigger: dict) -> tuple[int, dict | None]:
        """Which run a trigger belongs to. A reroute or a traffic hold-up a few steps after an
        incident, for a forklift that incident touched, has the same cause: it joins that run."""
        f = self._follow
        if f and self.s.tick <= f["until"] and trigger["kind"] == "incident" and trigger["incidents"] and \
                all(i["type"] in ("reroute", "traffic") and i.get("robot") in f["robots"] for i in trigger["incidents"]):
            f["until"] = self.s.tick + FOLLOW_TICKS
            return f["run"], f
        self._runs += 1
        return self._runs, None

    def _finish_run(self, run_id: int, trigger: dict, result: dict, before: dict, t0: float,
                    follow: dict | None) -> None:
        """Link the run's steps agent to agent and put the outcome on its last row."""
        s = self.s
        rows = [r for r in s.run_rows if r["run"] == run_id]
        steps = [r for r in rows if r.get("thought")]
        if not steps:
            return
        link(rows, follow["last"] if follow else None)
        ms = (time.perf_counter() - t0) * 1000
        if trigger["kind"] == "command":
            ms += trigger["parsed"]["ms"]
        total = ms + (follow["total_ms"] if follow else 0.0) + float(result.get("extra_ms") or 0.0)
        sent = result.get("sent") or []
        asked = self.pending is not None and self.pending.get("run") == run_id
        if asked:
            text, level, lead, moves = "Waiting for your answer. Nothing changed on the floor yet.", "info", [], []
        else:
            lead = list(result.get("lead") or (follow or {}).get("lead") or [])
            if not lead:
                moved = [s.robots[o["robot"]].name for o in sent if o["was"] is not None]
                if moved:
                    lead = [f"{self.reporter.join(moved)} {'takes' if len(moved) == 1 else 'take'} a new route."]
                elif not sent and not result.get("plan") and trigger["kind"] in ("command", "suggestion", "advice"):
                    lead = ["Nothing changed on the floor."]
            if lead == ["Nothing changed on the floor."]:
                lines, level, moves = [], "info", []
            else:
                lines, level, moves = truck_effect(s, before, result.get("focus") or (follow or {}).get("focus"))
            text = " ".join(lead + lines)
            level = result.get("level") or level
        last = rows[-1]
        last["meta"] = {**(last.get("meta") or {}), "outcome": {"text": text, "level": level, "total_ms": round(total, 1),
                                                           "lead": " ".join(lead), "trucks": moves}}
        if follow:
            follow["last"], follow["total_ms"] = steps[-1], total
        elif trigger["kind"] == "incident" and (result.get("replan") or result.get("act")):
            robots = {o["robot"] for o in sent} | {i["robot"] for i in trigger["incidents"] if i.get("robot")}
            robots |= {r.id for r in s.robots.values() if r.reroute}
            self._follow = {"run": run_id, "until": s.tick + FOLLOW_TICKS, "robots": robots, "before": before,
                            "last": steps[-1], "total_ms": total, "focus": result.get("focus"),
                            "lead": result.get("lead")}

    # ================================================================ nodes
    async def _n_understand(self, run: Run) -> dict:
        s = self.s
        parsed = run["trigger"]["parsed"]
        src = {"claude": "Claude", "muse": "Muse Spark"}.get(parsed["source"], "rule parser")
        if parsed.get("error"):
            s.log("command", "LLM unavailable, using rule parser", parsed["error"], "warn", run["run"])
            self._llm_fallback = True
            s.alerts.raise_("llm_fallback", {"kind": "system", "id": "llm"}, "Language model unavailable",
                            f"Using the built-in rules instead. {parsed['error']}"[:200], "info", "command", once=True)
        elif parsed["source"] != "rules":
            self._llm_fallback = False
            s.alerts.resolve_key("llm_fallback", {"kind": "system", "id": "llm"}, "language model answering again")
        data = {"intents": parsed["intents"]}
        if parsed.get("model"):
            data["model"] = parsed["model"]           # the exact structured reply, for the Logs window
        why = (f"The language model did not answer, so the built-in rules read it." if parsed.get("error") else
               f"Read by {'the ' if parsed['source'] == 'rules' else ''}{src}"
               + (f" ({parsed['model']['name']})." if parsed.get("model") else "."))
        s.log("command", "Understood instruction", f"\"{run['trigger']['text']}\" ({src}, {parsed['ms']} ms)",
              "info", run["run"], data,
              thought=th("command", "understand", _asked_text(parsed["intents"], run["trigger"]["text"]), why,
                         ms=parsed["ms"]))
        return {}

    async def _n_decide(self, run: Run) -> dict:
        out: Run = {"replan": False, "commit": True, "act": False, "quiet": False, "kind": "reply",
                    "headline": [], "post": [], "counted": 0}
        out.update(choices=[], actions=[], alerts=[])
        trig = run["trigger"]
        if trig["kind"] == "command":
            for intent in trig["parsed"]["intents"]:
                if intent.get("action") == "why" and trig.get("about_run") and not intent.get("run"):
                    intent = {**intent, "run": trig["about_run"]}
                self._apply_intent(intent, out, run["run"])
        elif trig["kind"] in ("suggestion", "advice"):
            s = self.s
            sg = s.alerts.suggestions.get(trig.get("suggestion") or "")
            what = sg.label if sg else "suggestion"
            a = s.alerts.alerts.get(trig.get("alert") or "")
            if trig["kind"] == "suggestion":
                s.log("command", "Supervisor accepted a suggestion", what, "info", run["run"],
                      {"intents": _clean(trig["intents"])}, {"suggestion": trig.get("suggestion"), "alert": trig.get("alert")},
                      thought=th("command", "understand", f"You accepted my suggestion: {what}.",
                                 sg.text if sg else None))
            else:
                if a is not None:
                    s.log("advisor", f"Noticed: {a.title}", a.detail, "info", run["run"], None, {"alert": a.id},
                          thought=th("advisor", "notice", a.title, a.detail))
                auto = trig["level"] == "auto"
                s.log("advisor", "Acted without asking" if auto else "Acted and told the supervisor",
                      f"{what}: {trig.get('text', '')}", "action", run["run"], {"intents": _clean(trig["intents"])},
                      {"suggestion": trig.get("suggestion"), "alert": trig.get("alert")},
                      thought=th("advisor", "decide", f"I did it myself: {what}.",
                                 f"You set {sg.family if sg and sg.family else 'these'} moves to "
                                 + ("act without a message." if auto else "act and tell you.")))
            check = self._recheck_deadline(sg, trig, out, run["run"])
            for intent in (trig["intents"] if check else []):
                self._apply_intent(intent, out, run["run"])
            if trig["kind"] == "advice" and check:
                out["kind"] = "alert"
                if trig.get("text"):
                    out["headline"] = [trig["text"]]
                out["quiet"] = trig["level"] == "auto"
            if trig.get("alert"):
                out["alerts"].append(trig["alert"])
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
        if run["trigger"]["kind"] == "command" and not run.get("quiet"):
            self.set_stage("planning", run["trigger"].get("req"))
        owner = {tid: r.id for r in s.robots.values() for tid in r.queue}
        plan = self.planner.assign(commit=run.get("commit", True))
        self._last_plan_tick = s.tick
        self.advisor.dirty = True
        for rid in plan.get("to_charge", []):
            r = s.robots[rid]
            s.log("planner", "Sent to charge early", f"{r.name} at {round(r.battery)}%", "action", run["run"],
                  thought=th("planner", "decide", f"{r.name} goes to charge now.",
                             f"At {round(r.battery)}% it cannot finish another pallet before it must charge."))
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
                      "action", run["run"], {"plan": {k: plan[k] for k in ("solver", "ms", "tasks", "vehicles")}},
                      thought=self._plan_thought(plan, owner))
            else:
                s.log("planner", "Plan checked", "No unassigned pallets; forklifts keep their current jobs",
                      "action", run["run"],
                      thought=th("planner", "decide", "No pallet needs a new forklift, so everyone keeps their job.",
                                 ms=plan["ms"]))
        return {"plan": plan}

    async def _n_act(self, run: Run) -> dict:
        t0 = time.perf_counter()
        sent = self.planner.dispatch()
        route_ms = (time.perf_counter() - t0) * 1000
        if sent and run["trigger"]["kind"] == "command":
            self.set_stage("sending", run["trigger"].get("req"), hold_s=0.6)
        for o in sent:
            self._log_order(o, run["run"], think=bool(run.get("quiet")))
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
            names = self.reporter.join([self.s.robots[o["robot"]].name for o in sent])
            facts = [(self.s.robots[o["robot"]].name, f"{o['steps']} squares" + (f", was {o['was'] - 1}" if o["was"] is not None else ""))
                     for o in sent[:3]]
            self.s.log("orchestrator", f"{plural(len(sent), 'order')} sent over the bus",
                       ", ".join(self.s.robots[o["robot"]].name for o in sent) + ". Time spent: " + ", ".join(parts)
                       + ". Forklifts start on the next clock step.", "action", run["run"], {"trace": trace},
                       thought=th("orchestrator", "act", f"Sent new routes to {names}." if len(sent) <= 3 else
                                  f"Sent new routes to {len(sent)} forklifts.",
                                  "They start on the next step.", facts=facts, ms=route_ms))
        self.s.kpi["plan_ms"].append(route_ms)
        return {"sent": sent}

    async def _n_report(self, run: Run) -> dict:
        s = self.s
        # kpi.auto_resolved is counted when an incident really clears (alerts.resolve, traffic in advise)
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
        trig = run["trigger"]
        if trig["kind"] == "command" and s.stage and not self._stage_until:
            s.stage = None                         # nothing was sent: the stage ends with the reply
        if text:
            kind = run.get("kind", "reply")
            if kind == "reply" and self.pending and self.pending.get("run") == run["run"] \
                    and self.pending["kind"] == "confirm":
                kind = "confirm"
            elif run.get("choices") and kind == "reply":
                kind = "question"
            s.log("reporter", "Reported to supervisor", text.split("\n")[0][:140], "info", run["run"],
                  thought=th("reporter", "report", "Told you: " + _first_sentence(text),
                             "It needs your answer." if kind in ("question", "confirm") else None))
            meta = {"run": run["run"]}
            if trig.get("req"):
                meta["req"] = trig["req"]
            actions = self._reply_actions(run)
            if actions:
                meta["actions"] = actions
            if run.get("choices"):
                meta["choices"] = run["choices"][:8]
            if run.get("link"):
                meta["link"] = run["link"]
            if run.get("alerts"):
                meta["alert"] = run["alerts"][0]
                meta["alerts"] = run["alerts"]
            s.say("fleetmind", text, kind, meta)
            if trig["kind"] != "command" or not any(i.get("action") == "why" for i in trig["parsed"]["intents"]):
                self.last_reply_run = run["run"]
        return {}

    def _reply_actions(self, run: Run) -> list[dict]:
        """Buttons under a reply: Undo, Prioritise, Why?"""
        s = self.s
        out = list(run.get("actions") or [])
        if self._undo and self._undo[-1][0] == run["run"] and self._undo[-1][2]:
            out.append({"label": "Undo", "kind": "undo", "text": "undo"})
        trucks = [x[1] for x in run.get("post", []) if x[0] in ("eta", "team") and x[1]]
        first = next((t for t in s.active_trucks() if not t.hold), None)
        for tid in dict.fromkeys(trucks):
            t = s.trucks.get(tid)
            if t and t.remaining and first and first.id != t.id and t.risk in ("tight", "at_risk", "late"):
                out.append({"label": f"Prioritise {t.id}", "kind": "prioritise", "text": f"prioritise {t.id}"})
                break
        if run.get("replan") or run["trigger"]["kind"] != "command":
            out.append({"label": "Why?", "kind": "why", "text": "why?", "run": run["run"]})
        return out[:3]

    # ================================================================ intents
    def _apply_intent(self, i: dict, out: Run, run: int) -> None:
        if i.get("_pre"):
            # a suggestion accepted or an advisor move: already parsed, and it must not answer or
            # drop a question the supervisor has not replied to yet
            keep = self.pending
            i = {k: v for k, v in i.items() if k != "_pre"}
            getattr(self, f"_do_{i.get('action', 'unknown')}", self._do_unknown)(i, out, run)
            if keep is not None and self.pending is None:
                self.pending = keep
            return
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
            if self.pending:
                s.log("orchestrator", "Dropped the waiting order", "the supervisor said no", "info", run,
                      thought=th("orchestrator", "decide", "You said no, so I dropped the waiting change."))
            self.pending = None
            out["headline"].append("Okay, nothing changed.")
            return
        handler = getattr(self, f"_do_{action}", self._do_unknown)
        handler(i, out, run)

    def _ask(self, kind: str, intent: dict, question: str, out: Run, run: int,
             choices: list[dict] | None = None) -> None:
        if choices:
            out.setdefault("choices", []).extend(choices)
        same = self.pending and self.pending.get("run") == run and self.pending["kind"] == kind == "confirm"
        if same:           # a second order of the same message also needs a yes: one answer covers both
            self.pending["more"].append(intent)
        else:
            self.pending = {"kind": kind, "intent": intent, "question": question, "run": run, "more": []}
        self.s.log("orchestrator", "Asked the supervisor" if kind == "clarify" else "Asked for confirmation",
                   question, "warn", run,
                   thought=th("orchestrator", "decide", _first_sentence(question),
                              "I cannot plan this without it." if kind == "clarify" else
                              "I wait for your yes before changing the plan."))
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
        if i.get("pallets") is not None and int(i["pallets"]) <= 0:
            n = int(i["pallets"])
            self._ask("clarify", {k: v for k, v in i.items() if k != "pallets"},
                      f"I can only move a number of pallets above zero, and {n} is not. How many pallets should I move?",
                      out, run)
            return
        missing = []
        if not i.get("pallets"):
            missing.append("how many pallets")
        if not names:
            missing.append("which shelf")
        if not i.get("truck"):
            missing.append("which truck")
        if missing:
            self._ask("clarify", i, f"To set that up I still need to know {' and '.join(missing)}.", out, run,
                      self._move_choices(i, names, missing))
            return
        truck = s.find_truck(i["truck"])
        unknown = [x for x in names if x not in known]
        if truck is None or unknown:
            bad = f"{i['truck']}" if truck is None else f"shelf {', '.join(unknown)}"
            self._ask("clarify", i, f"I can't find {bad} on this site. Shelves: {', '.join(known)}. "
                      f"Trucks: {', '.join(s.trucks)}. Which one did you mean?", out, run,
                      self._move_choices(i, [x for x in names if x in known],
                                         ["which truck"] if truck is None else ["which shelf"]))
            return
        n = int(i["pallets"])
        if n > MAX_ORDER:
            self.pending = None
            out["headline"].append(f"{n:,} pallets is more than I can plan as one order (the limit is {MAX_ORDER:,}). "
                                   "Please split it, or check the number.")
            return
        where = ("shelf " + names[0]) if len(names) == 1 else "shelves " + self.reporter.join(names)
        self._resolve_departure(i)
        self._move_run = run
        before = (truck.departs, truck.departs_tick, truck.risk_warned, truck.rank)
        if i.get("departs") and not i.get("_confirmed"):
            self._set_departure(truck, i["departs"], None, quiet=True)     # tried out: kept only if the order is
        self._widen_cmp = None
        widened = None if i.get("_confirmed") else self._widen_team(truck, names, n, i.get("forklifts"))
        if widened:
            # a team size is a wish, a departure is a deadline: free forklifts join when they help
            i["forklifts"], i["_team_note"] = widened[0], widened[1]
        late = None if i.get("_confirmed") else self._late_by(truck, names, n, i.get("forklifts"))
        if truck.departs_tick <= s.tick and not i.get("departs"):
            # its departure time is behind us: asking "go ahead?" about every order helps nobody
            late = None
            if self._passed_told.get(truck.id) != truck.departs_tick:
                self._passed_told[truck.id] = truck.departs_tick
                i["_passed_note"] = (f"{truck.id}'s departure time ({truck.departs}) has passed, so I load it as soon "
                                     f"as I can. Say \"{truck.id} leaves at\" a new time if it has one.")
        if late or (not i.get("_confirmed") and self._nobody_works()):
            self._offer_nearest(i, truck, names, n, where, late, before, out, run)
            return
        if i.get("_nearest"):
            self._refresh_nearest(i, truck, names, n)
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
            said = self._set_departure(truck, i["departs"], run)
            if said:
                out["headline"].append(said)
        if i.get("_team_note"):
            out["headline"].append(i["_team_note"])
        if i.get("_passed_note"):
            out["headline"].append(i["_passed_note"])
        cmp_ = self._widen_cmp
        opts = None
        if cmp_:
            team, best, late_team, late_best = cmp_
            opts = [{"label": f"{plural(team, 'forklift')}, as asked", "result": f"{late_team} min late",
                     "chosen": False, "why_not": f"{truck.id} would leave late"},
                    {"label": plural(best, "forklift") if best < len(s.robots) else "Every free forklift",
                     "result": "on time" if late_best <= 0 else f"{late_best} min late", "chosen": True, "why_not": None}]
        why = ("The forecast for each team size was compared with its departure." if opts else
               f"You agreed to the nearest plan that works: {truck.id} leaves at {truck.departs}." if i.get("_nearest") else
               "You confirmed it even though it may be late." if i.get("_confirmed") else
               f"The forecast loads it before {truck.departs}.")
        s.log("orchestrator", "New loading job", f"{plural(n, 'pallet')} from {where} to {truck.id}{using}", "action", run,
              thought=th("orchestrator", "decide", f"New job: {plural(n, 'pallet')} from {where} for {truck.id}.", why, opts,
                         [("Leaves at", truck.departs), ("Forklifts", k if job.forklifts else "any free one")]))
        out["focus"] = [truck.id]
        self._push_undo(run, f"the order of {n} pallet{'s' if n != 1 else ''} from {where} for {truck.id}",
                        lambda job=job, truck=truck: self._drop_job(job, truck))
        out["post"] += [("team", truck.id), ("eta", truck.id)]
        out["replan"] = True
        if job.urgent:
            out["commit"] = False

    # ---------------------------------------------------------------- an order that cannot be met
    def _nobody_works(self) -> str | None:
        """Why no forklift can take an order at all, or None if at least one can (or will, once resumed)."""
        fleet = list(self.s.robots.values())
        if any(r.online and not r.broken for r in fleet):
            return None
        broken = [r.short for r in fleet if r.broken]
        silent = [r.short for r in fleet if not r.broken]
        part = lambda ids, one, many: f"{'Forklift' if len(ids) == 1 else 'Forklifts'} {self.reporter.join(ids)} {one if len(ids) == 1 else many}"
        return " and ".join(([part(broken, "is broken", "are broken")] if broken else [])
                            + ([part(silent, "has no signal", "have no signal")] if silent else [])) or "there are no forklifts"

    def _try_order(self, truck, names: list[str], n: int, team: int | None, rank: float | None = None) -> dict[str, int]:
        """Steps until each truck is loaded if this order joins the floor now: the plan is really solved and
        played out, on the same scale as the ready times on screen, and then every trace of it is undone."""
        s = self.s
        orders = [(tr, pick, k) for tr, pick, k in (self.pending or {}).get("extra", [])
                  if self.pending.get("run") == self._move_run] + [(truck.id, pick, team) for _, _, pick in self._picks_for(names, n)]
        saved, seq, ids, jobs = {t.id: (t.needed, t.rank) for t in s.trucks.values()}, s._seq, [], {}
        try:
            if rank is not None and not truck.pinned and not truck.late:
                truck.rank = rank
            if orders and self.pending and self.pending.get("run") == self._move_run:
                for tr, r in self.pending.get("ranks", {}).items():      # where those trucks will stand once agreed
                    if tr != truck.id and not s.trucks[tr].pinned and not s.trucks[tr].late:
                        s.trucks[tr].rank = r
            for tr, pick, k in orders:
                if (tr, k) not in jobs:
                    job = jobs[(tr, k)] = Job(s.next_id("try-"), tr, "", 0, k if k and k < len(s.robots) else None, False, created=s.tick)
                    s.jobs[job.id] = job
                tid = s.next_id("try-T")
                s.tasks[tid] = Task(tid, jobs[(tr, k)].id, tr, "", pick, pick, created=s.tick)
                ids.append(tid)
                s.trucks[tr].needed += 1
            played = self.planner.whatif(commit=True, limit_ms=max(60, s.rules["whatif_ms"]))
            queue = self.planner.forecast()
        finally:
            for tid in ids:
                s.tasks.pop(tid, None)
            for job in jobs.values():
                s.jobs.pop(job.id, None)
            for t in s.trucks.values():
                t.needed, t.rank = saved[t.id]
            s._seq = seq
        out = dict(queue)
        for tid, v in played.items():
            if v is not None and tid in out:
                # more pallets than one plan holds, or a wait at the charger: only the queueing model covers those
                out[tid] = max(out[tid], math.ceil(v * self.planner.TRAFFIC))
        return out

    def _nearest_time(self, finish: int) -> str | None:
        """The first round clock time a truck loaded at `finish` can safely leave (a little slack, then
        up to the next five minutes). None when it is too far off to be named as a clock time."""
        s = self.s
        step = 60 / s.phys.tick_s
        slack = max(2 * step, 0.05 * (finish - s.tick))
        if finish + slack - s.tick > 20 * 60 * step:
            return None
        tick = math.ceil(finish + slack)
        while int(s.clock.at(tick)[-2:]) % 5:
            tick += 1
        return s.clock.at(tick)

    def _fits_by(self, truck, names: list[str], n: int, team: int | None) -> int:
        """The most pallets of this order that are loaded a minute before the truck leaves."""
        s = self.s
        k = team or len(s.robots)
        limit = truck.departs_tick - s.tick - round(60 / s.phys.tick_s)
        lo, hi = 0, n - 1
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if self._order_ticks(truck, names, mid, k) <= limit:
                lo = mid
            else:
                hi = mid - 1
        for _ in range(4):                                 # the quick forecast is a little hopeful: check the answer
            if not lo:
                break
            took = self._try_order(truck, names, lo, team).get(truck.id, 0)
            if took <= limit:
                break
            lo = min(lo - 1, int(lo * limit / took))
        return max(0, lo)

    def _offer_nearest(self, i: dict, truck, names: list[str], n: int, where: str, late, before, out: Run, run: int) -> None:
        """Say that the order cannot be done as asked, and offer the closest plan that can. Nothing changes
        until the supervisor agrees: "yes" runs exactly the plan in the question."""
        s = self.s
        asked, what = truck.departs, f"{plural(n, 'pallet')} from {where}"
        no_one, fits, when = self._nobody_works(), 0, None
        yes = "Yes"
        i = {**i, "_nearest": True}
        if no_one:
            i.pop("_nearest")
            text = (f"I can't load {what} on {truck.id} now: {no_one}, so nobody can carry a pallet. Nearest plan that works: "
                    "I keep the order and start it when a forklift is back. Go ahead? (yes / no)")
            yes = "Yes, keep it waiting"
        else:
            _, k = late
            alone = {t.id: t.departs_tick for t in s.active_trucks() if t.id != truck.id and t.eta and t.eta <= t.departs_tick}
            # a second order of the same message is offered after the first: they share the forklifts
            earlier = self.pending.get("ranks", {}) if self.pending and self.pending.get("run") == run else {}
            when, rank, done = None, (max(earlier.values()) + 1 if earlier else None), {}
            for _ in range(3):                             # a later departure can move the truck back in the queue
                done = self._try_order(truck, names, n, i.get("forklifts"), rank)
                ticks = done.get(truck.id, 0)
                got = self._nearest_time(s.tick + ticks)
                if got is None or (when and s.clock.tick_of(got) <= s.clock.tick_of(when)):
                    when = when if got else None
                    break
                when, rank = got, max(float(s.clock.tick_of(got)), rank or 0.0)
            charge = self.advisor.charge_reason(truck)     # from the forecast just made
            hurt = [(tid, s.clock.minutes(s.tick + done[tid] - dep)) for tid, dep in alone.items()
                    if tid in done and s.tick + done[tid] > dep]
            text = f"I can't load {what} on {truck.id} by {asked}" + (
                f": {charge}." if charge else
                f". With {'all ' if 1 < k == len(s.robots) else ''}{plural(k, 'forklift')} it takes about "
                f"{self.advisor.span(s.clock.minutes(ticks))}.")
            if when:
                fits = 0 if earlier else self._fits_by(truck, names, n, i.get("forklifts"))
                text += "" if earlier else (f" If it must leave at {asked}, only {plural(fits, 'pallet')} can be on it."
                         if fits else f" Not even one pallet can be on it by {asked}.")
                text += f" Nearest plan that works: all {n}, and {truck.id} leaves at {when}." if n > 1 else \
                        f" Nearest plan that works: {truck.id} leaves at {when}."
                if hurt:
                    text += " It makes " + self.reporter.join([f"{tid} about {self.advisor.span(m)} late" for tid, m in hurt]) + "."
                i["departs"], yes = when, f"Yes, leave at {when}"
            else:
                i.pop("_nearest")
                text += f" Nearest plan that works: I load it anyway and {truck.id} waits."
            text += " Go ahead? (yes / no)"
        truck.departs, truck.departs_tick, truck.risk_warned, truck.rank = before
        choices = [{"label": yes, "text": "yes"}]
        if fits:
            shelf = f"shelf {names[0]}" if len(names) == 1 else "shelves " + ", ".join(names)
            team = f" with {plural(i['forklifts'], 'forklift')}" if i.get("forklifts") else ""
            choices.append({"label": f"Only {fits} by {asked}",
                            "text": f"Load {plural(fits, 'pallet')} from {shelf} onto {truck.id}{team}, it leaves at {asked}"})
        choices.append({"label": "No", "text": "no"})
        self._ask("confirm", i, text, out, run)
        extra = [(truck.id, pick, i.get("forklifts")) for _, _, pick in self._picks_for(names, n)]
        self.pending.setdefault("extra", []).extend(extra)
        if when:
            self.pending.setdefault("ranks", {})[truck.id] = float(s.clock.tick_of(when))
        # one answer covers every order of the message, so the buttons do too
        out["choices"] = choices if not self.pending["more"] else [{"label": "Yes to all", "text": "yes"}, {"label": "No", "text": "no"}]

    def _refresh_nearest(self, i: dict, truck, names: list[str], n: int) -> None:
        """The floor kept moving while the question waited: if the offered time is no longer safe, move it."""
        s = self.s
        usable = sum(1 for r in s.robots.values() if r.usable)
        if not usable:
            return
        finish = s.tick + self._try_order(truck, names, n, i.get("forklifts"), float(s.clock.tick_of(i["departs"]))).get(truck.id, 0)
        if finish > s.clock.tick_of(i["departs"]) or s.clock.tick_of(i["departs"]) <= s.tick:
            when = self._nearest_time(finish)
            if when and when != i["departs"]:
                i["_team_note"] = f"Things moved while I waited for your answer, so it is {when} and not {i['departs']}."
                i["departs"] = when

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
        if self.pending and self.pending.get("run") == getattr(self, "_move_run", None):
            extra = self.pending.get("extra", []) + extra      # earlier orders of the same message, not agreed yet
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
        self._widen_cmp = (team, best, s.clock.minutes(need(team) - truck.departs_tick),
                           s.clock.minutes(need(best) - truck.departs_tick))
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
        if finish <= truck.departs_tick and truck.departs_tick > s.tick and n > 1 \
                and (finish - s.tick) * 1.6 > truck.departs_tick - s.tick:
            finish = s.tick + self._try_order(truck, shelf, n, team).get(truck.id, 0)     # close: play the plan out
        if finish <= truck.departs_tick:
            return None
        return s.clock.minutes(finish - truck.departs_tick), k

    def _do_prioritize(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        truck = self._truck(i, out)
        if truck is None:
            if not i.get("truck"):
                self._ask("clarify", i, "Which truck should be prioritized?", out, run,
                          [{"label": t.id, "text": f"prioritise {t.id}"} for t in self.s.trucks_by_priority()])
            return
        self.pending = None
        self._push_undo(run, f"the priority change for {truck.id}", self._truck_restorer())
        truck.rank, truck.pinned, truck.hold, truck.late = -float(s.tick + 1), True, False, False
        head = f"Understood: {truck.id} is now first."
        late = s.find_truck(i.get("late_truck"))
        if late and late.id != truck.id:
            late.late, late.rank = True, 1e6 + s.tick
            head = f"Understood: {truck.id} is now first; {late.id} is late and can wait."
        out["headline"].append(head)
        s.log("orchestrator", "Priority changed", f"{truck.id} first" + (f", {late.id} last" if late else ""),
              "action", run, thought=th("orchestrator", "decide", f"{truck.id} goes first" +
                                        (f" and {late.id} last." if late else "."),
                                        "Its pallets now come before every other truck's."))
        out["focus"] = [truck.id] + ([late.id] if late else [])
        if truck.remaining == 0:
            out["post"].append(("text", f"{truck.id} has nothing left to load, so nothing changes on the floor."))
        out["post"] += [("switch", truck.id), ("eta", None)]
        out.update(replan=True, commit=False)

    def _set_departure(self, truck, text, run: int | None = None, quiet: bool = False) -> str | None:
        """Set when a truck leaves. Returns a sentence about it, or None if the time was not usable."""
        s = self.s
        when = clock_time(str(text))
        if when is None:
            return None
        tick = s.clock.tick_of(when)
        if tick <= s.tick:
            return f"{when} has already passed (it is {s.clock.at(s.tick)}), so {truck.id} keeps its {truck.departs} departure."
        truck.departs, truck.departs_tick, truck.risk_warned = when, tick, False
        reorder = not truck.pinned and not truck.late
        if reorder:
            truck.rank = float(tick)                 # trucks are loaded in order of departure
        if quiet:
            return None
        s.log("orchestrator", "Departure set", f"{truck.id} leaves at {when}", "action", run,
              thought=th("orchestrator", "decide", f"{truck.id} now leaves at {when}.",
                         "Trucks load in order of departure, so its place in the queue follows." if reorder else
                         "Its place in the queue stays, because you set it by hand."))
        return f"{truck.id} now leaves at {when}."

    def _do_depart(self, i: dict, out: Run, run: int) -> None:
        truck = self._truck(i, out)
        if truck is None:
            if not i.get("truck"):
                self._ask("clarify", i, "Which truck's departure time should I set?", out, run)
            return
        self._resolve_departure(i)
        restore = self._truck_restorer()
        said = self._set_departure(truck, i.get("departs"), run) if i.get("departs") else None
        out["focus"] = [truck.id]
        if said and "already passed" not in said:
            self._push_undo(run, f"the new departure of {truck.id}", restore)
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
        mins = i.get("delay_minutes")
        if mins is not None and int(mins) <= 0:
            self._ask("clarify", {k: v for k, v in i.items() if k != "delay_minutes"},
                      f"Late by {mins} min does not make sense to me. How many minutes late is {truck.id}?", out, run)
            return
        if mins and int(mins) > MAX_DELAY_MIN and not i.get("_confirmed"):
            self._ask("confirm", i, f"Late by {mins} min is more than {MAX_DELAY_MIN // 60} hours. Should I move "
                      f"{truck.id}'s departure to {s.clock.at(truck.departs_tick + round(int(mins) * 60 / s.phys.tick_s))}? "
                      "(yes / no)", out, run)
            return
        self.pending = None
        self._push_undo(run, f"marking {truck.id} late", self._truck_restorer())
        truck.late, truck.rank = True, 1e6 + s.tick
        if mins:
            truck.departs_tick += round(int(mins) * 60 / s.phys.tick_s)
            truck.departs = s.clock.at(truck.departs_tick)
        out["headline"].append(f"Understood: {truck.id} is late" + (f" by {mins} min" if mins else "")
                               + ". The other trucks go first; it resumes after.")
        s.log("orchestrator", "Truck delayed", f"{truck.id} moved to the back of the queue", "action", run,
              thought=th("orchestrator", "decide", f"{truck.id} goes to the back of the queue.",
                         "It is late, so the other trucks load first."))
        out["focus"] = [truck.id]
        out["post"].append(("eta", None))
        out.update(replan=True, commit=False)

    def _do_hold(self, i: dict, out: Run, run: int) -> None:
        truck = self._truck(i, out)
        if truck is None:
            return
        self.pending = None
        self._push_undo(run, f"the hold on {truck.id}", lambda t=truck: setattr(t, "hold", False))
        truck.hold = True
        out["headline"].append(f"Understood: loading of {truck.id} is on hold. Forklifts already carrying a "
                               "pallet for it finish their drop.")
        self.s.log("orchestrator", "Truck on hold", truck.id, "action", run,
                   thought=th("orchestrator", "decide", f"Loading for {truck.id} is on hold.",
                              "Forklifts already carrying a pallet for it finish their drop."))
        out["focus"] = [truck.id]
        out["post"].append(("eta", None))
        out.update(replan=True, commit=False)

    def _do_resume(self, i: dict, out: Run, run: int) -> None:
        truck = self._truck(i, out)
        if truck is None:
            if i.get("truck"):
                return                  # a truck was named but does not exist: _truck said so
            return self._do_resume_all(i, out, run)
        self.pending = None
        if truck.hold:
            self._push_undo(run, f"resuming {truck.id}", lambda t=truck: setattr(t, "hold", True))
        truck.hold = False
        self.s.log("orchestrator", "Truck resumed", truck.id, "action", run,
                   thought=th("orchestrator", "decide", f"{truck.id} loads again."))
        out["focus"] = [truck.id]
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
            self._ask("confirm", i, f"Cancel the remaining {plural(len(open_), 'pallet')} for {truck.id}? (yes / no)", out, run)
            return
        for t in open_:
            t.status = "cancelled"
        for r in s.robots.values():
            r.queue = [q for q in r.queue if s.tasks[q].status != "cancelled"]
        truck.needed = truck.loaded + len([t for t in s.open_tasks(truck.id)])
        self._no_undo(run, f"A cancelled order can't be brought back. Give the order for {truck.id} again.")
        out["headline"].append(f"Done: cancelled {plural(len(open_), 'pallet')} for {truck.id}.")
        s.log("orchestrator", "Order cancelled", f"{len(open_)} pallets for {truck.id}", "action", run,
              thought=th("orchestrator", "decide", f"Cancelled {plural(len(open_), 'pallet')} for {truck.id}.",
                         "You confirmed it. Pallets already on a fork are still delivered."))
        out["focus"] = [truck.id]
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

    def _do_handover(self, i: dict, out: Run, run: int) -> None:
        """"Prepare the handover": the whole warehouse on one page (agents/handover.py)."""
        from .handover import build, one_line
        out["post"].append(("raw", "The handover page is ready. " + one_line(build(self))))
        out["link"] = {"label": "Open the handover page", "href": "/handover"}

    def _do_thanks(self, i: dict, out: Run, run: int) -> None:
        open_ = len(self.s.open_tasks())
        out["headline"].append("You're welcome. " + (f"{open_} pallet{'s' if open_ != 1 else ''} still to move; "
                               "I'm watching the floor." if open_ else "Nothing is waiting; the fleet is parked."))

    def _do_unknown(self, i: dict, out: Run, run: int) -> None:
        q = i.get("question") or "I did not understand that. Could you rephrase it?"
        self.s.log("command", "Needs clarification", q, "warn", run,
                   thought=th("command", "decide", "I could not tell what you meant, so I asked.", q))
        out["headline"].append(q)
        if i.get("choices"):
            out["choices"] = list(i["choices"])

    def _move_choices(self, i: dict, names: list[str], missing: list[str]) -> list[dict]:
        """Clarification buttons for an order: the shelves, or the trucks, as full commands."""
        s = self.s
        n = i.get("pallets")
        if not n:
            return []
        where = (f"shelf {names[0]}" if len(names) == 1 else f"shelves {', '.join(names)}") if names else None
        if "which shelf" in missing and i.get("truck"):
            truck = s.find_truck(i["truck"])
            if truck:
                return [{"label": f"Shelf {x}", "text": f"Move {n} pallets from shelf {x} to {truck.id}"}
                        for x in s.grid.shelf_names()[:8]]
        if "which truck" in missing and where:
            return [{"label": t.id, "text": f"Move {n} pallets from {where} to {t.id}"}
                    for t in s.trucks_by_priority()]
        return []

    def _do_report_obstacle(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        cells = s.grid.aisle(i.get("aisle") or "")
        if not cells:
            names = ", ".join(a["name"] for a in s.layout.get("aisles", []))
            out["headline"].append(f"I don't know that aisle. Aisles here: {names}.")
            return
        name = i["aisle"]
        self.closed_since[name] = s.tick
        if self.closed_aisles.get(name) == set(cells):     # a person confirms it is still closed
            out["headline"].append(f"Understood: {name} stays closed. I will keep every forklift out of it.")
            s.log("orchestrator", "Aisle kept closed", name, "info", run,
                  thought=th("orchestrator", "decide", f"{name} stays closed.", "You confirmed it."))
            return
        self._push_undo(run, f"closing {name}", lambda name=name: self._reopen(cells=self.closed_aisles.get(name, set()),
                                                                                aisle=name))
        self.closed_aisles[name] = set(cells)
        sensed = {c for c in cells if c in s.known_obstacles}      # a forklift already met something here
        s.known_obstacles.update(cells)
        s.blocks.update({tuple(c): {"tick": s.tick, "by": "supervisor", "robot": None,
                                    **({"sensed": True} if c in sensed else {})} for c in cells})
        s.nav.invalidate()
        for r in s.robots.values():
            if any(c in s.known_obstacles for c in r.remaining_cells()[1:]):
                r.reroute = True
        out["headline"].append(f"Understood: {name} is closed. I will keep every forklift out of it.")
        moved = [r.name for r in s.robots.values() if r.reroute]
        s.log("orchestrator", "Aisle closed by supervisor", name, "action", run,
              thought=th("orchestrator", "decide", f"{name} is closed to every forklift.", "You reported it blocked.",
                         facts=[("Routes through it", self.reporter.join(moved) if moved else "none")]))
        out["post"] += [("rerouted",), ("eta", None)]
        out["replan"] = True

    def _do_clear_obstacle(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        if i.get("cells") and not i.get("aisle"):
            cells = {tuple(c) for c in i["cells"]}
            where = self.reporter.join(sorted({s.place(c) for c in cells}))
            self._reopen(cells)
            out["headline"].append(f"Understood: {where} is open again. If it is still blocked, a forklift will "
                                   "sense it and I route around it again.")
            s.log("orchestrator", "Square reopened", where, "action", run,
                  thought=th("orchestrator", "decide", f"{where} is open to routes again."))
            out["post"].append(("eta", None))
            out["replan"] = True
            return
        cells = s.grid.aisle(i.get("aisle") or "")
        if not cells:
            out["headline"].append("I don't know that aisle.")
            return
        self._reopen(cells, i["aisle"])
        self._no_undo(run, f"{i['aisle']} is open. Say \"{i['aisle']} is blocked\" to close it again.")
        out["headline"].append(f"Understood: {i['aisle']} is open again. Routes may use it from now on.")
        s.log("orchestrator", "Aisle reopened", i["aisle"], "action", run,
              thought=th("orchestrator", "decide", f"{i['aisle']} is open to routes again."))
        out["post"].append(("eta", None))
        out["replan"] = True

    def _reopen(self, cells, aisle: str | None = None) -> None:
        s = self.s
        s.known_obstacles.difference_update({tuple(c) for c in cells})
        if aisle:
            self.closed_aisles.pop(aisle, None)
            self.closed_since.pop(aisle, None)
        s.nav.invalidate()
        for r in s.robots.values():
            r.reroute = r.reroute or bool(r.order_cells)

    def _do_charge(self, i: dict, out: Run, run: int) -> None:
        r = self.s.find_robot(i.get("robot"))
        if r is None:
            if i.get("robot"):
                out["headline"].append(f"There is no {i['robot']} here (forklifts: "
                                       f"{', '.join(x.name for x in self.s.robots.values())}).")
            else:
                out["headline"].append("Which forklift should charge? " + ", ".join(x.name for x in self.s.robots.values()))
                out["choices"] = [{"label": x.name, "text": f"send {x.name} to charge"}
                                  for x in self.s.robots.values() if x.usable]
            return
        self.pending = None
        why = ("is offline, so it cannot receive the order. Check its radio first" if not r.online else
               "has broken down and cannot drive to a charger. It needs a technician first" if r.broken else None)
        if why:
            out["headline"].append(f"{r.name} {why}.")
            self.s.log("orchestrator", "Charge not sent", f"{r.name} {why}", "warn", run,
                       thought=th("orchestrator", "decide", f"{r.name} cannot go to charge.", f"It {why}"))
            return
        if r.status == "charging":
            out["headline"].append(f"{r.name} is already charging ({round(r.battery)}%).")
            return
        if r.wants_charge:
            out["headline"].append(f"{r.name} is already on its way to a charger ({round(r.battery)}%).")
            return
        r.wants_charge = True
        self._push_undo(run, f"sending {r.name} to charge", lambda r=r: r.status != "charging" and (
            setattr(r, "wants_charge", False), setattr(r, "charge_cell", None)))
        tail = " after it drops its pallet" if r.load else ""
        out["headline"].append(f"Understood: {r.name} goes to charge{tail} ({round(r.battery)}% now). "
                               "Its tasks are shared out to the others.")
        self.s.log("orchestrator", "Charge requested", r.name, "action", run,
                   thought=th("orchestrator", "decide", f"{r.name} goes to charge" + (" after its drop." if r.load else "."),
                              f"Its battery is at {round(r.battery)}%. Its pallets go to the others."))
        out["post"].append(("eta", None))
        out.update(replan=True, commit=True)

    # ------------------------------------------------------------ assistant intents
    def _push_undo(self, run: int, what: str, fn) -> None:
        if self._undo and self._undo[-1][0] == run and self._undo[-1][2]:
            self._undo[-1][2].append(fn)
        else:
            self._undo.append((run, what, [fn]))
            del self._undo[:-20]

    def _no_undo(self, run: int, why: str) -> None:
        """This change cannot be taken back with "undo": say so, instead of undoing something older."""
        self._undo.append((run, why, []))
        del self._undo[:-20]

    def _truck_restorer(self):
        saved = {t.id: (t.rank, t.pinned, t.late, t.hold, t.departs, t.departs_tick, t.risk_warned)
                 for t in self.s.trucks.values()}

        def restore():
            for tid, v in saved.items():
                t = self.s.trucks[tid]
                t.rank, t.pinned, t.late, t.hold, t.departs, t.departs_tick, t.risk_warned = v
        return restore

    def _drop_job(self, job: Job, truck) -> None:
        s = self.s
        gone = [t for t in s.tasks.values() if t.job == job.id and t.status in ("pending", "assigned")]
        for t in gone:
            t.status, t.robot = "cancelled", None
        for r in s.robots.values():
            r.queue = [q for q in r.queue if s.tasks[q].status != "cancelled"]
        truck.needed = max(truck.loaded, truck.needed - len(gone))

    def _do_undo(self, i: dict, out: Run, run: int) -> None:
        if not self._undo:
            out["headline"].append("There is nothing to undo.")
            return
        r0, what, fns = self._undo[-1]
        if not fns:
            out["headline"].append(what)
            return
        self._undo.pop()
        for fn in reversed(fns):
            fn()
        self.pending = None
        self.s.log("orchestrator", "Undone", what, "action", run, None, {"undo_run": r0},
                   thought=th("orchestrator", "decide", f"Undid {what}.", f"It was decision {r0}."))
        out["headline"].append(f"Undone: {what}. Pallets already on a fork are still delivered.")
        out["post"].append(("eta", None))
        out.update(replan=True, commit=False)

    def _do_widen(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        truck = self._truck(i, out)
        if truck is None:
            if not i.get("truck"):
                self._ask("clarify", i, "Which truck should get more forklifts?", out, run,
                          [{"label": t.id, "text": f"add a forklift to {t.id}"} for t in s.active_trucks()])
            return
        self.pending = None
        usable = sum(1 for r in s.robots.values() if r.usable)
        add = int(i.get("forklifts") or 1)
        jobs = [s.jobs[j] for j in {t.job for t in s.open_tasks(truck.id)} if j in s.jobs]
        limited = [j for j in jobs if j.forklifts and j.forklifts < usable]
        if not truck.remaining:
            out["headline"].append(f"{truck.id} has nothing left to load.")
            return
        if not limited:
            first = next((t for t in s.active_trucks() if not t.hold), None)
            out["headline"].append(f"{truck.id} can already use every free forklift"
                                   + (f"; {first.id} is ahead of it. Prioritise {truck.id} to put it first."
                                      if first and first.id != truck.id else "."))
            if first and first.id != truck.id:
                out["actions"].append({"label": f"Prioritise {truck.id}", "kind": "prioritise",
                                       "text": f"prioritise {truck.id}"})
            return
        before = {j.id: j.forklifts for j in limited}
        self._push_undo(run, f"the larger team for {truck.id}",
                        lambda: [setattr(s.jobs[jid], "forklifts", k) for jid, k in before.items()])
        for j in limited:
            j.forklifts = None if j.forklifts + add >= usable else j.forklifts + add
        k = limited[0].forklifts
        out["headline"].append(f"Understood: {truck.id} now uses " + (f"{k} forklifts." if k else "every free forklift."))
        s.log("orchestrator", "Team widened", f"{truck.id}: " + (f"{k} forklifts" if k else "all forklifts"), "action", run,
              thought=th("orchestrator", "decide", f"{truck.id} now uses " + (f"{k} forklifts." if k else "every free forklift."),
                         f"It was held to {plural(list(before.values())[0], 'forklift')}."))
        out["focus"] = [truck.id]
        out["post"] += [("team", truck.id), ("eta", truck.id)]
        out.update(replan=True, commit=False)

    def _do_release(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        r = s.find_robot(i.get("robot"))
        if r is None:
            out["headline"].append("Which forklift's pallets should I give to the others?")
            out["choices"] = [{"label": x.name, "text": f"reassign {x.name}'s pallets"}
                              for x in s.robots.values() if x.queue]
            return
        n = self._release(r.id)
        r.reroute = True
        out["headline"].append(f"Done: {r.name}'s {n} pallet{'s' if n != 1 else ''} go to the other forklifts."
                               if n else f"{r.name} had no pallets waiting to give away.")
        s.log("orchestrator", "Pallets reassigned", f"{n} from {r.name}", "action", run,
              thought=th("orchestrator", "decide", f"{r.name}'s {plural(n, 'pallet')} go to the others."))
        out["post"].append(("eta", None))
        out.update(replan=True, commit=True)

    def set_autonomy(self, rule: str, level: str, run: int | None = None) -> list[str]:
        """Set how much FleetMind does on its own. rule: deadline | charging | all."""
        if level not in LEVELS:
            raise ValueError(f"level must be one of {', '.join(LEVELS)}")
        rules = list(FAMILIES) if rule in (None, "", "all") else [rule]
        if any(r not in FAMILIES for r in rules):
            raise ValueError(f"rule must be one of {', '.join(FAMILIES)} or all")
        for r in rules:
            self.s.autonomy[r] = level
        self.save_settings()
        verb = {"suggest": "suggest and wait for your yes", "notify": "act and tell you",
                "auto": "act without a message"}[level]
        self.s.log("orchestrator", "Autonomy changed", ", ".join(f"{r}: {level}" for r in rules), "action", run,
                   thought=th("orchestrator", "decide", f"For {' and '.join(rules)} moves I now {verb}.")
                   if run is not None else None)
        return rules

    def use_settings(self, path) -> None:
        """Keep the autonomy levels in this file from now on, starting from what it holds."""
        from . import settings
        self.settings_path = path
        data, problem = settings.load(path)
        got = settings.autonomy_from(data, FAMILIES, LEVELS)
        self.s.autonomy.update(got)
        if problem:
            self.s.log("orchestrator", "Settings not loaded", f"{problem.capitalize()}; using the defaults.", "warn")
        elif got:
            self.s.log("orchestrator", "Settings loaded", ", ".join(f"{k}: {v}" for k, v in sorted(got.items())), "info")

    def save_settings(self) -> None:
        from . import settings
        if self.settings_path is None:
            return
        data, _ = settings.load(self.settings_path)
        problem = settings.save(self.settings_path, {**data, "autonomy": dict(self.s.autonomy)})
        if problem:
            self.s.log("orchestrator", "Settings not saved", problem.capitalize() + ".", "warn")

    def _do_set_autonomy(self, i: dict, out: Run, run: int) -> None:
        level = (i.get("level") or "suggest").lower()
        rule = (i.get("rule") or "all").lower()
        before = dict(self.s.autonomy)
        try:
            rules = self.set_autonomy(rule, level, run)
        except ValueError as e:
            out["headline"].append(str(e).capitalize() + ".")
            return
        self._push_undo(run, "the autonomy change", lambda: (self.s.autonomy.update(before), self.save_settings()))
        what = " and ".join({"deadline": "deadline", "charging": "charging"}[r] for r in rules)
        out["headline"].append({"suggest": f"Okay: from now on I only suggest {what} moves and wait for your yes.",
                                "notify": f"Okay: I'll handle {what} moves myself and tell you what I did.",
                                "auto": f"Okay: I'll handle {what} moves myself without a message; "
                                        "each one is in How it decided."}[level])

    def _do_why(self, i: dict, out: Run, run: int) -> None:
        s, rep = self.s, self.reporter
        truck = self._truck(i, out)
        if truck is None and i.get("truck"):
            return                                # that truck does not exist: _truck said so
        robot = s.find_robot(i.get("robot")) if i.get("robot") else None
        if truck is not None:
            out["post"].append(("raw", rep.explain_truck(truck, self.team_limit(truck))))
        elif robot is not None:
            out["post"].append(("raw", rep.explain_robot(robot)))
        else:
            target = i.get("run") or self.last_reply_run
            out["post"].append(("raw", rep.explain_run(target) if target else
                                "I have not made a decision yet. Give me an order and ask again."))
            if target:
                out["actions"].append({"label": "Show in How it decided", "kind": "why", "text": "why?",
                                       "run": target})
        s.log("reporter", "Explained a decision", f"run {i.get('run') or self.last_reply_run}", "info", run)

    def _do_pause_all(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        s.frozen = True
        for r in s.robots.values():
            self.bus.publish(self.topics.instant(r.id), {"actions": [{"type": "pause"}]})
        self._no_undo(run, "The fleet stop stays until you say \"resume all\".")
        out["headline"].append("All forklifts are stopping now. Say \"resume all\" to continue.")
        s.log("orchestrator", "Fleet stop", "pause sent to every forklift", "warn", run,
              thought=th("orchestrator", "act", "Every forklift stops now.", "A pause went to each one over the bus."))

    def _do_resume_all(self, i: dict, out: Run, run: int) -> None:
        s = self.s
        s.frozen = False
        for r in s.robots.values():
            self.bus.publish(self.topics.instant(r.id), {"actions": [{"type": "resume"}]})
            r.paused = False
            r.status = r.handling or r.status     # it first finishes the pallet it was stopped at
            r.reroute = True
        self._no_undo(run, "The fleet is running again. Say \"stop all\" to stop it.")
        out["headline"].append("Fleet resumed.")
        s.log("orchestrator", "Fleet resumed", "", "action", run,
              thought=th("orchestrator", "decide", "Every forklift drives again."))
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
            s.blocks[tuple(cell)] = {"tick": s.tick, "by": "forklift", "robot": r.id}
            s.nav.invalidate()
            hit = [q for q in s.robots.values() if cell in q.remaining_cells()[1:]]
            for q in hit:
                q.reroute = True
            names = self.reporter.join([q.name for q in hit]) if hit else "none"
            s.log("monitor", f"Obstacle detected at {s.place(cell)}",
                  f"{r.name} reported its next square blocked. Routes invalid: "
                  f"{', '.join(q.name for q in hit) or 'none'}", "alert", run,
                  thought=th("monitor", "notice", f"{r.name}'s sensor found {s.place(cell)} blocked.",
                             f"It saw the square ahead blocked for {r.blocked_ticks} steps in a row.",
                             facts=[("Routes through it", names)]))
            s.log("orchestrator", "Monitor asks the Planner to re-plan", "obstacle added to the master map, re-planning", "action", run,
                  thought=th("orchestrator", "decide", "Mark it blocked and plan round it, without stopping the fleet.",
                             f"{plural(len(hit), 'route')} went through it." if hit else "No route went through it."))
            out.setdefault("lead", []).append(f"{names} {'goes' if len(hit) == 1 else 'go'} round." if hit else
                                              "No forklift needed a new route.")
            out["focus"] = list(dict.fromkeys(s.tasks[q.queue[0]].truck for q in hit if q.queue and q.queue[0] in s.tasks))
            ent = place_entity(s, cell)
            a, _ = s.alerts.raise_("aisle_blocked", ent, f"{ent['id'] if ent['kind'] == 'aisle' else s.place(cell)} blocked",
                                   f"{r.name} sensed an obstacle at {s.place(cell)}. Routes go around it.",
                                   "warning", "monitor", incidents=1)
            if a:
                out["alerts"].append(a.id)
            out["headline"].append(f"{r.name} found {s.place(cell)} blocked. I marked it on the map and re-planned "
                                   "without stopping the fleet.")
            out["post"] += [("rerouted",), ("eta", None)]
            out["replan"] = True
        elif kind in ("traffic", "reroute"):
            if kind == "traffic":
                other = s.robots[inc["other"]]
                if self._traffic.get(r.id) != other.id:
                    # one standing conflict is one incident, however often it is re-planned
                    s.log("monitor", "Traffic conflict" + (" (head-on)" if inc.get("mutual") else ""),
                          f"{r.name} has been waiting for {other.name} at {s.place(inc['cell'])}", "warn", run,
                          thought=th("monitor", "notice", f"{r.name} is waiting for {other.name} at {s.place(inc['cell'])}.",
                                     f"It has been held up for {r.blocked_ticks} steps"
                                     + (", and they face each other." if inc.get("mutual") else
                                        f", and {other.name} cannot move." if not other.usable else ".")))
                    s.log("orchestrator", "Monitor asks the Planner for a new route", r.name, "action", run,
                          thought=th("orchestrator", "decide", f"Find {r.name} another way round.",
                                     "Head-on, the empty one or the later one gives way." if inc.get("mutual") else None))
                    if r.id not in self._traffic:
                        s.kpi["incidents"] += 1
                        out["counted"] += 1
                    self._traffic[r.id] = other.id    # counted as resolved once it moves again
                    if inc.get("mutual"):
                        self.advisor.note_head_on(inc["cell"], [r.id, other.id])
                if not other.usable:
                    s.refresh_standing()
            elif not self._joined:
                s.log("monitor", "Stopped at a known obstacle", f"{r.name} at {s.place(r.blocked_cell or r.pos)}", "warn", run,
                      thought=th("monitor", "notice", f"{r.name} is stopped at a known obstacle.",
                                 f"It has waited {r.blocked_ticks} steps in front of {s.place(r.blocked_cell or r.pos)}."))
                s.log("orchestrator", "Monitor asks the Planner for a new route", r.name, "action", run,
                      thought=th("orchestrator", "decide", f"Give {r.name} a route round it."))
            if r.blocked_cell and s.closed(r.blocked_cell) and s.robot_at(r.blocked_cell, exclude=r.id) is None:
                s.blocks[r.blocked_cell]["sensed"] = True          # leaving a closed aisle: not this way
            r.reroute = True
            out["act"] = True
        elif kind == "order_rejected":
            s.log("monitor", "Order rejected", f"{r.name}: {inc.get('reason', '')}", "warn", run,
                  thought=th("monitor", "notice", f"{r.name} turned down its order.", inc.get("reason") or None))
            out["act"] = True
        elif kind == "breakdown":
            s.kpi["incidents"] += 1
            out["counted"] += 1
            carried = (r.load or {}).get("taskId")
            n = self._release(r.id, keep_carried=False)
            held = s.tasks.get(carried or "")
            if held and held.status not in ("done", "cancelled"):
                # the pallet is stuck on the broken forklift: a replacement is picked from the shelf
                n += held.status != "pending"              # it was no longer in the queue, so not counted yet
                held.status, held.robot = "pending", None
            r.clear_order()
            # n is the one count of pallets handed back (the one it carried included, once): every
            # message below uses it, so the thought step and the chat always agree
            s.log("monitor", f"{r.name} broke down", f"{inc.get('error')} at {s.place(r.pos)}", "alert", run,
                  thought=th("monitor", "notice", f"{r.name} broke down at {s.place(r.pos)}.",
                             f"It reported: {inc.get('error')}.", facts=[("Pallets it had", n)]))
            a, _ = s.alerts.raise_("breakdown", robot_entity(r), f"{r.name} broke down",
                                   f"{inc.get('error')} at {s.place(r.pos)}. "
                                   f"{plural(n, 'pallet')} went to the other forklifts.", "critical", "monitor", incidents=1)
            if a:
                out["alerts"].append(a.id)
            s.log("orchestrator", "Monitor asks the Planner to re-plan", f"{plural(n, 'pallet')} released for reassignment", "action", run,
                  thought=th("orchestrator", "decide",
                             f"Give its {plural(n, 'pallet')} to the others and route round it."
                             if n else "Route the others round it.",
                             "Its square counts as blocked until it is repaired."))
            out.setdefault("lead", []).append(f"{r.name} is out of action.")
            out["level"] = "warn"
            out["headline"].append(f"{r.name} has broken down ({inc.get('error')}) at {s.place(r.pos)}. "
                                   + (f"I gave its {plural(n, 'pallet')} to the other forklifts and "
                                      "they route around it." if n else
                                      "It had no pallets queued; the others route around it."))
            out["post"].append(("eta", None))
            out.update(replan=True, commit=True)
        elif kind == "offline":
            s.kpi["incidents"] += 1
            out["counted"] += 1
            n = self._release(r.id)
            r.clear_order()
            s.log("monitor", f"{r.name} went silent", f"no report for {inc['silent_for']} ticks "
                  f"(last seen at {s.place(r.pos)})", "alert", run,
                  thought=th("monitor", "notice", f"{r.name} went silent at {s.place(r.pos)}.",
                             "The broker reported its connection broke." if inc.get("will") else
                             f"No report came for {inc['silent_for']} steps."))
            a, _ = s.alerts.raise_("offline", robot_entity(r), f"{r.name} is offline",
                                   f"Last seen at {s.place(r.pos)}. {plural(n, 'pallet')} went to the others.",
                                   "critical" if inc.get("will") else "warning", "monitor", incidents=1)
            if a:
                out["alerts"].append(a.id)
            s.log("orchestrator", "Monitor asks the Planner to re-plan", f"tasks paused, {n} reassigned", "action", run,
                  thought=th("orchestrator", "decide", f"Pause its jobs and give {plural(n, 'pallet')} to the others."
                             if n else "Pause its jobs and keep the others clear of it.",
                             "Its last square counts as blocked until it reports again."))
            out.setdefault("lead", []).append(f"{r.name} is offline.")
            out["level"] = "warn"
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
            if kind == "online":
                # a stop or a resume sent while its radio was down never arrived: say it again
                self.bus.publish(self.topics.instant(r.id),
                                 {"actions": [{"type": "pause" if s.frozen else "resume"}]})
                r.paused = s.frozen
            word = "is back online" if kind == "online" else "is repaired"
            s.log("monitor", f"{r.name} {word}", "", "good", run,
                  thought=th("monitor", "notice", f"{r.name} {word}.",
                             "Its reports arrive again." if kind == "online" else "It reports no error now."))
            s.log("orchestrator", "Monitor asks the Planner to re-plan", f"{r.name} rejoins", "action", run,
                  thought=th("orchestrator", "decide", "Put it back into the plan" +
                             (" and repeat the last stop or go." if kind == "online" else "."),
                             "A stop or go sent while it was silent never reached it." if kind == "online" else None))
            out.setdefault("lead", []).append(f"{r.name} works again.")
            out["headline"].append(f"{r.name} {word} and rejoins the plan.")
            out["post"].append(("eta", None))
            out.update(replan=True, commit=True)
        elif kind == "low_battery":
            s.kpi["incidents"] += 1
            out["counted"] += 1
            n = self._release(r.id)
            s.log("monitor", f"{r.name} battery low", f"{round(inc['battery'])}%", "warn", run,
                  thought=th("monitor", "notice", f"{r.name} is down to {round(inc['battery'])}% battery.",
                             f"The low level is {round(s.low_battery)}%: enough for one more pallet and the way to a charger."))
            a, _ = s.alerts.raise_("battery", robot_entity(r), f"{r.name} battery at {round(inc['battery'])}%",
                                   "Going to charge.", "critical" if inc["battery"] <= s.rules["battery_critical"]
                                   else "info", "monitor", incidents=1)
            if a:
                out["alerts"].append(a.id)
            s.log("orchestrator", "Monitor asks the Planner to re-plan", f"Sent to the charger, {plural(n, 'pallet')} reassigned", "action", run,
                  thought=th("orchestrator", "decide", "Send it to charge" +
                             (f" and give {plural(n, 'pallet')} to the others." if n else "."),
                             "Below the low level it charges on its own, whatever the autonomy setting."))
            out.setdefault("lead", []).append(f"{r.name} goes to charge.")
            tail = " after it drops its pallet" if r.load else ""
            out["headline"].append(f"{r.name} is down to {round(inc['battery'])}% battery: it goes to charge{tail}"
                                   + (f" and I reassigned {n} pallet{'s' if n != 1 else ''}." if n else "."))
            out["post"].append(("eta", None))
            out.update(replan=True, commit=True)
        elif kind == "charged":
            s.log("monitor", f"{r.name} charged", f"{round(r.battery)}%, back in rotation", "good", run,
                  thought=th("monitor", "notice", f"{r.name} is charged to {round(r.battery)}% and back at work."))
            out["replan"] = True
        elif kind == "map_changed":
            cell = inc["cell"]
            for q in s.robots.values():
                if cell in q.remaining_cells()[1:]:
                    q.reroute = True
            s.log("monitor", "Map edited", f"{s.place(cell)} is now "
                  f"{'an aisle' if inc['char'] in '.c' else 'a shelf'}", "info", run,
                  thought=th("monitor", "notice", f"{s.place(cell)} is now {'an aisle' if inc['char'] in '.c' else 'a shelf'}.",
                             "The map was edited."))
            out.update(replan=True, quiet=False)
            out["headline"].append(f"Map updated at {s.place(cell)}; routes re-checked.")
        elif kind == "cleared":
            by = "a forklift drove over it" if inc.get("by") == "forklift" else "staff report"
            s.log("monitor", "Obstacle cleared", f"{by}: {s.place(inc['cell'])} is free again", "good", run,
                  thought=th("monitor", "notice", f"{s.place(inc['cell'])} is clear again.",
                             "A forklift drove over it." if inc.get("by") == "forklift" else "Staff reported it free."))
            out["headline"].append(f"{s.place(inc['cell'])} is clear again; routes may use it.")
            out["replan"] = True


_SOLVER_NAMES = {"ortools": "OR-Tools", "fleetmind": "FleetMind LNS", "greedy": "the simple fallback"}


def _asked_text(intents: list[dict], text: str) -> str:
    """'You asked to move 6 pallets from shelf A to Truck 2.' from the parsed intents."""
    parts = []
    for i in intents[:2]:
        a, tr, rb = i.get("action"), i.get("truck"), i.get("robot")
        if a == "move":
            sh = i.get("shelves") or ([i["shelf"]] if i.get("shelf") else [])
            p = "to move " + (plural(int(i["pallets"]), "pallet") if i.get("pallets") else "pallets")
            p += (" from shelf " + " and ".join(str(x).upper() for x in sh)) if sh else ""
            p += f" to {tr}" if tr else ""
            p += f" with {plural(int(i['forklifts']), 'forklift')}" if i.get("forklifts") and i["forklifts"] < 99 else ""
        else:
            p = {"prioritize": f"to put {tr} first", "depart": f"to have {tr} leave " + (f"at {i['departs']}" if i.get("departs") else
                                                f"in {i['departs_in_minutes']} minutes" if i.get("departs_in_minutes") else "at a new time"),
                 "delay": f"to mark {tr} late", "hold": f"to hold {tr}", "resume": f"to resume {tr or 'the fleet'}",
                 "cancel": f"to cancel what is left for {tr}", "eta": f"when {tr or 'the trucks'} will be ready",
                 "status": "how the fleet is doing", "handover": "for the shift handover page", "help": "what I can do", "charge": f"to send {rb} to charge",
                 "report_obstacle": f"to close {i.get('aisle')}", "clear_obstacle": f"to reopen {i.get('aisle') or 'it'}",
                 "pause_all": "to stop every forklift", "resume_all": "to start the fleet again",
                 "why": f"why {tr or rb or 'I did that'}", "undo": "to undo my last change",
                 "widen": f"for more forklifts on {tr}", "release": f"to give {rb}'s pallets to the others",
                 "set_autonomy": "to change what I do on my own"}.get(a)
            if a in ("confirm", "deny", "thanks"):
                return {"confirm": "You said yes.", "deny": "You said no.", "thanks": "You said thanks."}[a]
            if p is None:
                return f'I could not tell what "{text[:40]}" asks for.'
        parts.append(p.replace(" None", " it"))
    more = f", and {len(intents) - 2} more" if len(intents) > 2 else ""
    return "You asked " + " and ".join(parts) + more + "."


def _first_sentence(text: str) -> str:
    line = text.split("\n")[0]
    for lead in ("Understood: ", "Done: ", "Okay: ", "Okay, "):
        if line.startswith(lead) and len(line) > len(lead):
            line = line[len(lead)].upper() + line[len(lead) + 1:]
    for stop in (". ", "? ", "! "):
        k = line.find(stop)
        if 0 < k < 120:
            return line[:k + 1]
    return line


def _clean(intents: list[dict]) -> list[dict]:
    return [{k: v for k, v in i.items() if not k.startswith("_")} for i in intents]


def _tried(plan: dict) -> str:
    """One sentence on the solvers that competed for this plan, when more than one did."""
    tried = plan.get("tried") or {}
    if len(tried) < 2:
        return ""
    names = {"ortools": "OR-Tools", "fleetmind": "FleetMind LNS"}
    parts = ", ".join(f"{names.get(k, k)} cost {v:,}" for k, v in tried.items())
    return f"Two solvers ran on the same cost ({parts}); the cheaper plan was used. "
