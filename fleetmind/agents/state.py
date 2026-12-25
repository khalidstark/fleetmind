"""FleetMind's own picture of the warehouse, built only from messages.

Nothing here reads the World. Robot positions come from state messages, obstacles from
"blocked" reports, the map from the layout file plus map-editor messages.
"""
from __future__ import annotations

import json
import math
import os
import re
from datetime import datetime

from dataclasses import dataclass, field

from .. import physics
from ..layout import GridMap, SimClock
from ..planning.nav import Nav

Cell = tuple[int, int]

TIMELINE_KEEP = 800      # rows of the decision timeline kept for the page; /api/log has them all
CHAT_KEEP = 300          # chat items kept for the page



_SECRET_NAME = re.compile(r"KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH", re.I)


def secret_values(env=None) -> list[str]:
    """Values of environment variables that look like credentials (never shown in any log)."""
    env = os.environ if env is None else env
    return sorted({v.strip() for k, v in env.items() if _SECRET_NAME.search(k) and v and len(v.strip()) >= 6},
                  key=len, reverse=True)


def plural(n: int, word: str) -> str:
    """"1 pallet", "3 pallets"."""
    return f"{n} {word}{'' if n == 1 else 's'}"


class Ring(list):
    """A list that keeps only its newest `cap` items (trimmed in chunks, so appends stay cheap).
    Items carry increasing ids, so a reader asks for what came after the last id it saw."""

    def __init__(self, cap: int):
        super().__init__()
        self.cap = cap

    def append(self, item) -> None:
        super().append(item)
        if len(self) > self.cap + max(1, self.cap // 4):
            del self[: len(self) - self.cap]

    def since(self, last_id: int) -> list:
        if not self or self[-1]["id"] <= last_id:
            return []
        k = max(0, last_id - self[0]["id"] + 1)
        return self[k:]

    @property
    def last_id(self) -> int:
        return self[-1]["id"] if self else 0


RISK_MARGINS = {"tight": 5.0, "at_risk": 1.0, "late": 0.0}     # minutes of spare time


def truck_risk(margin_min: float | None, done: bool = False, margins: dict | None = None) -> str:
    """The one definition of a truck's deadline risk, used by the page, the monitor and the alerts.
    margin_min: minutes between the forecast finish and the departure (+ spare, - late)."""
    if done:
        return "done"
    if margin_min is None:
        return "ok"
    m = {**RISK_MARGINS, **(margins or {})}
    if margin_min < m["late"]:
        return "late"
    if margin_min < m["at_risk"]:
        return "at_risk"
    if margin_min < m["tight"]:
        return "tight"
    return "ok"


@dataclass
class Task:
    id: str
    job: str
    truck: str
    shelf: str
    slot: Cell
    pick: Cell
    status: str = "pending"   # pending | assigned | picked | done | cancelled
    robot: str | None = None
    created: int = 0
    finish: int | None = None  # planned completion tick
    unreachable: bool = False


@dataclass
class Job:
    id: str
    truck: str
    shelf: str
    pallets: int
    forklifts: int | None = None
    urgent: bool = False
    robots: list[str] = field(default_factory=list)
    created: int = 0


@dataclass
class Truck:
    id: str
    dock: str
    departs: str
    departs_tick: int
    needed: int = 0
    loaded: int = 0
    rank: float = 0.0
    pinned: bool = False
    hold: bool = False
    late: bool = False
    eta: int | None = None
    done_tick: int | None = None
    risk_warned: bool = False
    forecast_eta: int | None = None     # advisor: when the truck will be loaded at the current pace
    margin_min: float | None = None     # minutes spare (+) or late (-) against the departure
    risk: str = "ok"                    # ok | tight | at_risk | late | done (truck_risk)

    @property
    def remaining(self) -> int:
        return max(0, self.needed - self.loaded)


@dataclass
class RobotView:
    id: str
    name: str
    pos: Cell
    home: Cell
    heading: Cell = (0, 1)
    battery: float = 100.0
    status: str = "idle"
    load: dict | None = None
    last_seen: int = 0
    online: bool = True
    broken: bool = False
    fault: str | None = None           # what a broken forklift said is wrong with it
    paused: bool = False
    handling: str | None = None      # "loading" or "unloading" when it was stopped half way through that
    # current order as FleetMind sent it
    order_id: str | None = None
    order_key: str | None = None
    order_cells: list[Cell] = field(default_factory=list)
    order_actions: dict[int, list[dict]] = field(default_factory=dict)
    order_sent: int = 0
    order_how: str = ""
    last_idx: int = 0
    acked: bool = False
    queue: list[str] = field(default_factory=list)   # task ids, head = current
    reroute: bool = False
    blocked_cell: Cell | None = None
    blocked_ticks: int = 0
    wants_charge: bool = False
    charge_cell: Cell | None = None
    moved: int = 0
    busy_ticks: int = 0
    last_moved_tick: int = 0
    last_progress_tick: int = 0        # last time it moved or advanced along its route (planned waits count)
    stalled: bool = False
    eta_drop_tick: int | None = None
    job_text: str | None = None
    # anomaly watch: steps per square (long-run and recent averages) and sensor stops
    cell_ticks: int = 0
    pace_long: float = 0.0
    pace_short: float = 0.0
    pace_n: int = 0
    stops: list[int] = field(default_factory=list)

    @property
    def usable(self) -> bool:
        return self.online and not self.broken and not self.paused

    @property
    def short(self) -> str:
        return self.name.split()[-1]

    def clear_order(self) -> None:
        self.order_id = self.order_key = None
        self.order_cells, self.order_actions = [], {}
        self.last_idx, self.acked, self.reroute = 0, False, False

    def remaining_cells(self) -> list[Cell]:
        return self.order_cells[self.last_idx:] if self.order_cells else []


class FleetState:
    def __init__(self, layout: dict):
        self.layout = layout
        self.grid = GridMap(layout)
        self.known_obstacles: set[Cell] = set()
        self.blocks: dict[Cell, dict] = {}   # obstacle square -> {"tick", "by", "robot"}: who reported it, and when
        self.nav = Nav(self.grid, self.known_obstacles)
        self.phys = self.nav.phys
        self.clock = SimClock(layout["scenario"]["clock"], self.phys.tick_s)
        # send a forklift to charge with enough left to finish a pallet and cross the site
        self.low_battery = physics.low_battery(self.phys, self.nav.diameter())
        self._weight_base: tuple[tuple, int] | None = None
        self.tick = 0
        self.robots: dict[str, RobotView] = {
            f["id"]: RobotView(f["id"], f.get("name", f["id"]), tuple(f["pos"]), tuple(f["pos"]),
                               battery=f.get("battery", 100))
            for f in layout["forklifts"]}
        self.trucks: dict[str, Truck] = {}
        for t in layout["trucks"]:
            dt = self.clock.tick_of(t["departs"])
            self.trucks[t["id"]] = Truck(t["id"], t["dock"], t["departs"], dt, rank=float(dt))
        self.jobs: dict[str, Job] = {}
        self.tasks: dict[str, Task] = {}
        self.timeline: Ring = Ring(TIMELINE_KEEP)
        self.chat: Ring = Ring(CHAT_KEEP)
        self.history: dict[str, list[dict]] = {"timeline": [], "chat": []}   # everything, for /api/log
        self._row_seq = self._chat_seq = 0
        self.current_run: int | None = None   # the decision being made now: rows written during it join it
        self.run_rows: list[dict] = []        # rows of the current run, for its thought chain
        self.secrets = secret_values()
        self.kpi = {"delivered": 0, "replans": 0, "incidents": 0, "auto_resolved": 0, "commands": 0,
                    "plan_ms": [], "orders_sent": 0}
        self._seq = 0
        self.frozen = False  # supervisor pressed "stop all"
        self.deliveries: list[int] = []      # tick of every pallet dropped (for digests and summaries)
        # assistant state shown on the page
        self.autonomy: dict[str, str] = {"deadline": "suggest", "charging": "suggest"}
        self.chips: list[str] = []
        self.stage: dict | None = None
        self.health: dict = {}
        from .alerts import AlertManager, rules_for
        self.rules = rules_for(layout)
        self.alerts = AlertManager(self, self.rules)

    # ------------------------------------------------------------ ids / log
    def next_id(self, prefix: str) -> str:
        self._seq += 1
        return f"{prefix}{self._seq}"

    def now(self) -> str:
        return self.clock.at(self.tick)

    def log(self, agent: str, title: str, detail: str = "", level: str = "info", run: int | None = None,
            data: dict | None = None, meta: dict | None = None, thought: dict | None = None) -> dict:
        """One timeline row. `at` is the wall-clock time it was written (for the Logs window);
        `thought` makes it a step of a decision's chain (agents/trace.py)."""
        self._row_seq += 1
        if self.secrets:
            title, detail = self.redact(title), self.redact(detail)
            if data is not None:
                data = self.redact_obj(data)
        row = {"id": self._row_seq, "tick": self.tick, "time": self.now(),
               "at": datetime.now().astimezone().isoformat(timespec="milliseconds"),
               "agent": agent, "title": title, "detail": detail, "level": level, "run": run, "data": data}
        if meta:
            row["meta"] = meta
        if thought:
            row["thought"] = self.redact_obj(thought) if self.secrets else thought
        if run is not None and run == self.current_run:
            self.run_rows.append(row)
        self.timeline.append(row)
        self.history["timeline"].append(row)
        return row

    def redact(self, text):
        if not isinstance(text, str):
            return text
        for v in self.secrets:
            if v in text:
                text = text.replace(v, "[hidden]")
        return text

    def redact_obj(self, obj):
        raw = json.dumps(obj, default=str)
        if not any(v in raw for v in self.secrets):
            return obj
        return json.loads(self.redact(raw)) if all('"' not in v and "\\" not in v for v in self.secrets) else \
            {"hidden": "this entry held a secret value and was withheld"}

    def say(self, role: str, text: str, kind: str = "reply", meta: dict | None = None) -> dict:
        self._chat_seq += 1
        if self.secrets:
            text = self.redact(text)
        item = {"id": self._chat_seq, "tick": self.tick, "time": self.now(),
                "role": role, "text": text, "kind": kind, "meta": meta}
        self.chat.append(item)
        self.history["chat"].append(item)
        return item

    def refresh_standing(self) -> set[Cell]:
        """A broken or silent forklift does not move: its square is an obstacle for routes, drops
        and picks until it is back (else the forklift behind it waits on it for ever). Returns the
        squares that newly became blocked."""
        now = frozenset(r.pos for r in self.robots.values() if r.broken or not r.online)
        if now == self.nav.standing:
            return set()
        new = set(now - self.nav.standing)
        self.nav.standing = now
        self.nav.invalidate()
        for r in self.robots.values():
            if r.usable and any(c in now for c in r.remaining_cells()[1:]):
                r.reroute = True
        return new

    def closed(self, c: Cell) -> bool:
        """Is this square closed by a person (an aisle reported blocked), whatever a forklift senses?"""
        return c in self.known_obstacles and self.blocks.get(c, {}).get("by") == "supervisor"

    def way_out(self, frm: Cell) -> list[Cell]:
        """The closed squares a forklift standing in a closed aisle drives over to leave it, by the
        nearest end, round any spot where a forklift sensed something. Empty when there is no way."""
        prev: dict[Cell, Cell | None] = {frm: None}
        todo = [frm]
        for c in todo:
            if c != frm and self.nav.passable(c):
                out = []
                while (c := prev[c]) is not None:
                    out.append(c)
                return out
            for n in self.grid.neighbours(c):
                if n not in prev and (self.nav.passable(n) or (
                        self.closed(n) and n not in self.nav.standing and not self.blocks[n].get("sensed"))):
                    prev[n] = c
                    todo.append(n)
        return []

    # ------------------------------------------------------------ deadline risk
    def truck_margin(self, t: Truck) -> float | None:
        """Minutes between when the truck will be loaded and when it leaves (+ spare, - late)."""
        if t.remaining == 0:
            return None
        eta = t.forecast_eta if t.forecast_eta is not None else t.eta
        if eta is None:
            if self.tick <= t.departs_tick:
                return None                                  # nothing known yet, and still time
            eta = self.tick                                  # it has already missed its departure
        eta = max(eta, self.tick)
        return round((t.departs_tick - eta) * self.phys.tick_s / 60, 1)

    def update_risk(self, t: Truck) -> str:
        t.margin_min = self.truck_margin(t)
        margins = (getattr(self, "rules", None) or {}).get("deadline_margins")
        t.risk = truck_risk(t.margin_min, done=t.needed > 0 and t.remaining == 0, margins=margins)
        return t.risk

    # ------------------------------------------------------------ queries
    def open_tasks(self, truck: str | None = None) -> list[Task]:
        return [t for t in self.tasks.values()
                if t.status in ("pending", "assigned", "picked") and (truck is None or t.truck == truck)]

    def trucks_by_priority(self) -> list[Truck]:
        return sorted(self.trucks.values(), key=lambda t: (t.rank, t.id))

    def active_trucks(self) -> list[Truck]:
        return [t for t in self.trucks_by_priority() if t.remaining > 0]

    def weight_of(self, truck: str) -> int:
        """Priority weight for the solver. By Smith's rule (weighted shortest processing time),
        every pallet of a truck goes before every pallet of the next one when the weight ratio
        exceeds the ratio of the longest to the shortest pallet job; the base is set just above it."""
        order = [t.id for t in self.active_trucks() if not t.hold]
        if truck not in order:
            return 1
        return self.priority_base() ** max(0, 2 - order.index(truck))

    def priority_base(self) -> int:
        open_ = [t for t in self.tasks.values() if t.status in ("pending", "assigned")]
        key = (self.tick, len(open_), self.nav.blocked and len(self.nav.blocked))
        if self._weight_base and self._weight_base[0] == key:
            return self._weight_base[1]
        jobs = []
        for t in open_:
            drops = self.grid.drop_cells(self.trucks[t.truck].dock)
            d = min((x for x in (self.nav.dist(t.pick, c) for c in drops) if x is not None), default=None)
            if d is not None:
                jobs.append(d + 2 * self.phys.handle_ticks)
        base = math.floor(max(jobs) / min(jobs)) + 1 if jobs else 2
        self._weight_base = (key, base)
        return base

    def aisle_of(self, c: Cell) -> str | None:
        for a in self.layout.get("aisles", []):
            if [c[0], c[1]] in a["cells"]:
                return a["name"]
        return None

    def place(self, c: Cell) -> str:
        a = self.aisle_of(c)
        return f"{a} ({c[0]},{c[1]})" if a else f"square ({c[0]},{c[1]})"

    def robot_at(self, c: Cell, exclude: str | None = None) -> RobotView | None:
        for r in self.robots.values():
            if r.pos == c and r.id != exclude:
                return r
        return None

    def find_robot(self, name: str | None) -> RobotView | None:
        if not name:
            return None
        n = name.strip().lower()
        for r in self.robots.values():
            if n in (r.id.lower(), r.name.lower(), r.short.lower()):
                return r
        return None

    def find_truck(self, name) -> Truck | None:
        if name is None:
            return None
        n = str(name).strip().lower().replace("truck", "").strip()
        for t in self.trucks.values():
            if t.id.lower().replace("truck", "").strip() == n:
                return t
        return None

    # ------------------------------------------------------------ viewer
    def snapshot(self) -> dict:
        avg = sum(self.kpi["plan_ms"][-20:]) / max(1, len(self.kpi["plan_ms"][-20:]))
        busy = sum(r.busy_ticks for r in self.robots.values())
        util = busy / max(1, self.tick * len(self.robots))
        return {
            "tick": self.tick, "time": self.now(), "frozen": self.frozen,
            "known_obstacles": [list(c) for c in sorted(self.known_obstacles)],
            "robots": [{
                "id": r.id, "name": r.name, "pos": list(r.pos), "battery": r.battery, "status": r.status,
                "online": r.online, "broken": r.broken, "paused": r.paused, "load": r.load,
                "route": [list(c) for c in r.remaining_cells()], "purpose": r.order_key,
                "how": r.order_how, "queue": list(r.queue), "wants_charge": r.wants_charge,
                "task": r.queue[0] if r.queue else None,
                "stalled": r.stalled, "route_len": max(0, len(r.remaining_cells()) - 1),
                "eta_drop": self.clock.at(r.eta_drop_tick) if r.eta_drop_tick is not None else None,
                "job": r.job_text,
            } for r in self.robots.values()],
            "trucks": [{
                "id": t.id, "dock": t.dock, "departs": t.departs, "needed": t.needed, "loaded": t.loaded,
                "hold": t.hold, "late": t.late, "pinned": t.pinned,
                "eta": self.clock.at(t.eta) if t.eta is not None and t.remaining else None,
                "at_risk": t.risk in ("at_risk", "late"),
                "forecast_eta": self.clock.at(t.forecast_eta) if t.forecast_eta is not None and t.remaining else None,
                "margin_min": t.margin_min, "risk": t.risk,
                "done": self.clock.at(t.done_tick) if t.done_tick is not None else None,
                "priority": i + 1,
            } for i, t in enumerate(self.trucks_by_priority())],
            "tasks": [{"id": t.id, "truck": t.truck, "shelf": t.shelf, "status": t.status, "robot": t.robot,
                       "slot": list(t.slot), "pick": list(t.pick)}
                      for t in self.tasks.values() if t.status not in ("done", "cancelled")],
            "kpi": {"delivered": self.kpi["delivered"], "replans": self.kpi["replans"],
                    "incidents": self.kpi["incidents"], "auto_resolved": self.kpi["auto_resolved"],
                    "commands": self.kpi["commands"], "plan_ms": round(avg, 1),
                    "utilisation": round(util * 100), "orders_sent": self.kpi["orders_sent"],
                    "open": len(self.open_tasks()), "alerts_open": self.alerts.open_count()},
            "alerts": self.alerts.visible(),
            "alerts_unacked": self.alerts.unacked(),
            "suggestions": self.alerts.open_suggestions(),
            "autonomy": dict(self.autonomy),
            "chips": list(self.chips),
            "stage": self.stage,
            "health": dict(self.health),
        }
