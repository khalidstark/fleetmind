"""Alerts: one record per problem, from first sighting to resolution.

An alert is keyed by (rule, entity), so the same problem seen again raises its count instead of
a new alert. It moves raised -> acked -> resolved. It resolves itself when the condition clears
(the forklift is repaired, the aisle is clear, the truck is loaded), and a warning nobody has
acknowledged for a few minutes becomes critical. Every change writes a row to the decision
timeline with meta.alert, which is the audit trail.

Detection lives in Python rules (the Monitor's incidents and the Advisor's checks), never in the
language model. Thresholds are in one `rules` dict, set per layout ("alert_rules") or by
environment variable (FLEETMIND_RULES as JSON, or FLEETMIND_RULE_<NAME>=value).
"""
from __future__ import annotations

import copy
import json
import os
from dataclasses import dataclass, field

SEVERITY = {"info": 0, "warning": 1, "critical": 2}

DEFAULT_RULES: dict = {
    # battery tiers, battery percent
    "battery_warn_margin": 5.0,         # warning this far above the charge level (suggest charging early)
    "battery_critical": 8.0,            # critical at or below this
    # a busy forklift whose position has not changed for this many steps
    "stall_ticks": 60,
    # heartbeat: offline is a warning, critical after this many heartbeats of silence
    "offline_critical_heartbeats": 2.0,
    # head-on meetings in the same square within a window
    "near_miss_count": 2,
    "near_miss_window_min": 5.0,
    # an obstacle still there after this many minutes: offer to reopen the aisle
    "aisle_blocked_min": 3.0,
    "aisle_closed_ask_min": 30.0,       # an aisle a person closed: ask once after this long if it is still closed
    # deadline risk, minutes of spare time (state.truck_risk)
    "deadline_margins": {"tight": 5.0, "at_risk": 1.0, "late": 0.0},
    # a pallet nobody has taken for this long while a forklift is free
    "backlog_wait_min": 4.0,
    # an unacknowledged warning becomes critical after this many minutes
    "escalate_min": 3.0,
    # a resolved alert stays visible on the page this long (sim seconds)
    "resolved_visible_s": 60.0,
    # minimum minutes between two alerts of the same rule on the same thing
    "cooldown_min": {"default": 1.0, "battery": 3.0, "congestion": 3.0, "slow_forklift": 10.0,
                     "sensor_stops": 10.0, "near_miss": 3.0},
    # congestion: this many forklifts planned through one aisle at overlapping times
    "congestion_robots": 3,
    "congestion_horizon_ticks": 60,
    # anomalies: steps per square against the forklift's own long-run average
    "slow_factor": 1.35,
    "slow_min_samples": 60,
    "sensor_stops": 5,
    "sensor_window_min": 10.0,
    # assistant: idle fleet nudge, shift summary, how often the advisor forecasts
    "idle_util_pct": 30.0,
    "idle_window_min": 5.0,
    "nudge_every_min": 10.0,
    "summary_every_min": 30.0,
    "advisor_every_ticks": 10,
    "advisor_budget_ms": 15.0,
    "auto_act_every_min": 5.0,          # notify/auto deadline moves at most this often
    "whatif_ms": 6.0,                   # solver time per move played out (one move per advisor step)
    "deadline_gain_min": 2.0,           # a deadline move must cut the truck's lateness this much (or to zero)
    "deadline_min_gain_min": 1.0,       # ...and get it ready at least this much sooner (beyond the noise)
    "deadline_recheck_min": 2.0,        # how often an open deadline alert is weighed again
}

# rules whose automatic resolution counts as an incident that really cleared (kpi.auto_resolved)
INCIDENT_RULES = {"aisle_blocked", "breakdown", "offline", "battery", "near_miss", "stalled"}


def rules_for(layout: dict | None = None, env: dict | None = None) -> dict:
    """The thresholds for one site: defaults, then the layout's "alert_rules", then the environment."""
    env = os.environ if env is None else env
    rules = copy.deepcopy(DEFAULT_RULES)

    def merge(into: dict, more: dict) -> None:
        for k, v in (more or {}).items():
            if isinstance(v, dict) and isinstance(into.get(k), dict):
                into[k].update(v)
            else:
                into[k] = v
    merge(rules, (layout or {}).get("alert_rules") or {})
    if env.get("FLEETMIND_RULES"):
        try:
            merge(rules, json.loads(env["FLEETMIND_RULES"]))
        except ValueError:
            pass
    for k in list(rules):
        v = env.get(f"FLEETMIND_RULE_{k.upper()}")
        if v is not None and not isinstance(rules[k], dict):
            try:
                rules[k] = type(rules[k])(float(v)) if isinstance(rules[k], (int, float)) else v
            except ValueError:
                pass
    return rules


def entity_key(entity: dict) -> tuple:
    return entity.get("kind", "system"), str(entity.get("id", ""))


@dataclass
class Suggestion:
    id: str
    alert: str | None
    label: str                     # short, for a button or a chip: "Send B to charge"
    text: str                      # the sentence for the supervisor
    accept: str                    # the accept button
    intents: list[dict]            # pre-parsed: accepted without the language model
    family: str | None = None      # deadline | charging | None (always suggest)
    done_text: str = ""            # "I sent B to charge because ..." when FleetMind acts itself
    ask: str = ""                  # text without what the alert's own title says: shown under that title
    state: str = "open"            # open | accepted | ignored | expired
    created: int = 0
    by: str | None = None

    def view(self) -> dict:
        return {"id": self.id, "alert": self.alert, "label": self.label, "text": self.text, "ask": self.ask or self.text,
                "accept": self.accept, "state": self.state, "family": self.family}


@dataclass
class Alert:
    id: str
    rule: str
    severity: str
    source: str
    entity: dict
    title: str
    detail: str = ""
    first_tick: int = 0
    last_tick: int = 0
    count: int = 1
    state: str = "raised"          # raised | acked | resolved
    acked_by: str | None = None
    resolved_tick: int | None = None
    resolved_by: str | None = None
    escalated: bool = False
    suggestion: str | None = None  # suggestion id
    suggestion_done: bool = False  # a suggestion was accepted, ignored or acted on: offer no more
    incidents: int = 0             # incidents (kpi) folded into this alert
    raised_tick: int = 0           # when it last entered "raised" (for escalation)
    data: dict = field(default_factory=dict)


class AlertManager:
    def __init__(self, state, rules: dict | None = None):
        self.s = state
        self.rules = rules or rules_for(getattr(state, "layout", None))
        self.alerts: dict[str, Alert] = {}            # every alert ever, by id
        self.open: dict[tuple, str] = {}              # (rule, kind, id) -> alert id, raised or acked
        self.recent: dict[tuple, str] = {}            # (rule, kind, id) -> last resolved alert id
        self.muted: set[tuple] = set()                # resolved by hand: not raised again until it clears
        self.once: set[str] = set()                   # rules raised once per session
        self.suggestions: dict[str, Suggestion] = {}
        self._seq = 0
        self._sseq = 0
        self._resolved: list[str] = []                # recently resolved ids, oldest first (for the page)
        self.new: list[Alert] = []                    # raised since the orchestrator last looked

    # ------------------------------------------------------------ helpers
    def _ticks(self, minutes: float) -> int:
        return max(1, round(minutes * 60 / self.s.phys.tick_s))

    def cooldown(self, rule: str) -> int:
        c = self.rules.get("cooldown_min", {})
        return self._ticks(c.get(rule, c.get("default", 1.0)))

    def _row(self, a: Alert, title: str, detail: str = "", level: str = "info") -> None:
        self.s.log("monitor" if a.source in ("monitor", "bus") else a.source if a.source in
                   ("advisor", "planner", "command") else "monitor",
                   title, detail or a.title, level, self.s.current_run, {"alert": a.id, "rule": a.rule, "state": a.state,
                                                           "severity": a.severity}, {"alert": a.id})

    def key(self, rule: str, entity: dict) -> tuple:
        return (rule, *entity_key(entity))

    def get(self, rule: str, entity: dict) -> Alert | None:
        aid = self.open.get(self.key(rule, entity))
        return self.alerts.get(aid) if aid else None

    # ------------------------------------------------------------ lifecycle
    def raise_(self, rule: str, entity: dict, title: str, detail: str = "", severity: str = "warning",
               source: str = "monitor", incidents: int = 0, once: bool = False) -> tuple[Alert | None, bool]:
        """Raise or refresh the alert for (rule, entity). Returns (alert, is_new)."""
        s = self.s
        k = self.key(rule, entity)
        if k in self.muted:
            return None, False
        if once:
            if rule in self.once and k not in self.open:
                return None, False
            self.once.add(rule)
        aid = self.open.get(k)
        if aid:
            a = self.alerts[aid]
            a.last_tick, a.title, a.detail = s.tick, title, detail or a.detail
            if incidents and a.incidents:                  # else: the first report of what is already shown
                a.count += 1
            a.incidents += incidents
            if SEVERITY[severity] > SEVERITY[a.severity]:
                a.severity = severity
                if a.state == "acked":                 # it got worse: it needs looking at again
                    a.state, a.raised_tick = "raised", s.tick
                self._row(a, f"Alert worse: {a.title}", detail, "warn")
            elif SEVERITY[severity] < SEVERITY[a.severity] and not a.escalated:
                a.severity = severity
            return a, False
        last = self.alerts.get(self.recent.get(k, ""))
        if last and last.resolved_tick is not None and s.tick - last.resolved_tick < self.cooldown(rule):
            # the same problem again within the cool-down: reopen it rather than raise a new one
            a = last
            a.state, a.resolved_tick, a.resolved_by, a.acked_by = "raised", None, None, None
            a.count += 1
            a.incidents = incidents                            # the earlier ones were counted when it resolved
            a.escalated = False
            a.last_tick, a.raised_tick, a.title, a.detail, a.severity = s.tick, s.tick, title, detail, severity
            a.suggestion_done = False
            self.open[k] = a.id
            self._row(a, f"Alert back: {a.title}", detail, "warn" if severity != "info" else "info")
            return a, False
        self._seq += 1
        a = Alert(f"AL-{self._seq}", rule, severity, source, dict(entity), title, detail,
                  first_tick=s.tick, last_tick=s.tick, incidents=incidents, raised_tick=s.tick)
        self.alerts[a.id] = a
        self.open[k] = a.id
        self.new.append(a)
        self._row(a, f"Alert: {a.title}", detail, {"info": "info", "warning": "warn", "critical": "alert"}[severity])
        return a, True

    def ack(self, aid: str, by: str = "supervisor") -> bool:
        a = self.alerts.get(aid)
        if a is None or a.state != "raised":
            return False
        a.state, a.acked_by = "acked", by
        self._row(a, f"Alert acknowledged: {a.title}", f"by {by}")
        return True

    def resolve(self, aid: str, by: str = "auto", why: str = "") -> bool:
        s = self.s
        a = self.alerts.get(aid)
        if a is None or a.state == "resolved":
            return False
        k = self.key(a.rule, a.entity)
        a.state, a.resolved_tick, a.resolved_by = "resolved", s.tick, by
        self.open.pop(k, None)
        self._resolved.append(a.id)
        self.recent[k] = a.id
        if by != "auto":
            self.muted.add(k)
        elif a.rule in INCIDENT_RULES and a.incidents:
            s.kpi["auto_resolved"] += a.incidents           # only incidents that really cleared
        sg = self.suggestions.get(a.suggestion or "")
        if sg and sg.state == "open":
            sg.state = "expired"
        self._row(a, f"Alert resolved: {a.title}", why or ("cleared by itself" if by == "auto" else f"by {by}"),
                  "good")
        return True

    def resolve_key(self, rule: str, entity: dict, why: str = "") -> bool:
        k = self.key(rule, entity)
        self.muted.discard(k)
        aid = self.open.get(k)
        return self.resolve(aid, "auto", why) if aid else False

    def sync(self, rule: str, current: dict[tuple, dict], source: str = "advisor") -> list[Alert]:
        """Make the open alerts of one rule match what is true now. current: entity key ->
        {"entity", "title", "detail", "severity"}. Returns the alerts raised new."""
        new = []
        for k, spec in current.items():
            a, is_new = self.raise_(rule, spec["entity"], spec["title"], spec.get("detail", ""),
                                    spec.get("severity", "warning"), source)
            if a is not None:
                a.data.update(spec.get("data") or {})
                if is_new:
                    new.append(a)
        for k in [k for k in self.open if k[0] == rule and k[1:] not in current]:
            self.resolve(self.open[k], "auto", spec_why(rule))
        for k in [k for k in self.muted if k[0] == rule and k[1:] not in current]:
            self.muted.discard(k)                          # the condition cleared: it may alert again
        return new

    def tick(self) -> list[Alert]:
        """Escalate warnings nobody acknowledged. Returns the escalated alerts."""
        s = self.s
        after = self._ticks(self.rules["escalate_min"])
        out = []
        for aid in list(self.open.values()):
            a = self.alerts[aid]
            if a.state == "raised" and a.severity == "warning" and not a.escalated and s.tick - a.raised_tick >= after:
                a.severity, a.escalated = "critical", True
                self._row(a, f"Alert escalated: {a.title}",
                          f"not acknowledged for {self.rules['escalate_min']:g} min", "alert")
                out.append(a)
        return out

    # ------------------------------------------------------------ suggestions
    def suggest(self, a: Alert | None, label: str, text: str, accept: str, intents: list[dict],
                family: str | None = None, done_text: str = "", ask: str = "") -> Suggestion | None:
        """Attach a one-click suggestion to an alert (one open suggestion per alert)."""
        if a is not None:
            if a.suggestion_done:
                return None
            cur = self.suggestions.get(a.suggestion or "")
            if cur and cur.state == "open":
                cur.label, cur.text, cur.accept, cur.intents, cur.done_text = label, text, accept, intents, done_text
                cur.ask = ask
                return cur
        self._sseq += 1
        sg = Suggestion(f"SG-{self._sseq}", a.id if a else None, label, text, accept, intents, family, done_text, ask,
                        created=self.s.tick)
        self.suggestions[sg.id] = sg
        if a is not None:
            a.suggestion = sg.id
        return sg

    def take(self, sid: str, accept: bool, by: str = "supervisor") -> Suggestion | None:
        """Accept or ignore an open suggestion. Returns it, or None if it is not open."""
        sg = self.suggestions.get(sid)
        if sg is None or sg.state != "open":
            return None
        sg.state, sg.by = ("accepted" if accept else "ignored"), by
        a = self.alerts.get(sg.alert or "")
        if a is not None:
            a.suggestion_done = True
            if a.state == "raised" and by == "supervisor":
                a.state, a.acked_by = "acked", by         # answering it is looking at it
            self._row(a, f"Suggestion {'accepted' if accept else 'ignored'}: {sg.label}", f"by {by}")
        else:
            self.s.log("advisor", f"Suggestion {'accepted' if accept else 'ignored'}: {sg.label}", f"by {by}",
                       "info", None, {"suggestion": sg.id})
        return sg

    # ------------------------------------------------------------ views
    def view(self, a: Alert) -> dict:
        clock = self.s.clock
        sg = self.suggestions.get(a.suggestion or "")
        return {"id": a.id, "rule": a.rule, "severity": a.severity, "source": a.source, "entity": a.entity,
                "title": a.title, "detail": a.detail, "first_seen": clock.at(a.first_tick),
                "last_seen": clock.at(a.last_tick), "first_tick": a.first_tick, "last_tick": a.last_tick,
                "count": a.count, "state": a.state, "acked_by": a.acked_by,
                "resolved_at": clock.at(a.resolved_tick) if a.resolved_tick is not None else None,
                "resolved_by": a.resolved_by, "escalated": a.escalated,
                "suggestion": sg.view() if sg else None}

    def visible(self) -> list[dict]:
        """Open alerts plus the ones resolved in the last resolved_visible_s (not the whole history)."""
        s = self.s
        keep = round(self.rules["resolved_visible_s"] / s.phys.tick_s)
        recent = []
        for aid in self._resolved:
            a = self.alerts[aid]
            if a.state == "resolved" and a.resolved_tick is not None and s.tick - a.resolved_tick <= keep:
                recent.append(a)
        self._resolved = [a.id for a in recent]
        out = [self.alerts[aid] for aid in self.open.values()] + recent
        out.sort(key=lambda a: (a.state == "resolved", -SEVERITY[a.severity], -a.last_tick))
        return [self.view(a) for a in out]

    def history(self) -> list[dict]:
        return [self.view(a) for a in self.alerts.values()]

    def unacked(self) -> int:
        return sum(1 for aid in self.open.values()
                   if self.alerts[aid].state == "raised" and SEVERITY[self.alerts[aid].severity] >= 1)

    def open_count(self) -> int:
        return len(self.open)

    def open_suggestions(self) -> list[dict]:
        return [sg.view() for sg in self.suggestions.values() if sg.state == "open"]


def spec_why(rule: str) -> str:
    return {"battery": "battery charged", "breakdown": "forklift repaired", "offline": "forklift back online",
            "aisle_blocked": "square clear again", "deadline": "back on time", "stalled": "moving again",
            "bus_down": "broker connected again", "unreachable": "reachable again",
            "backlog": "pallets picked up"}.get(rule, "condition cleared")
