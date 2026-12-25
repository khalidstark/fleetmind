"""Monitor Agent: watches every robot report and raises incidents.

It turns raw state messages into FleetMind's picture of the fleet and decides when something
needs attention: a blocked aisle, a breakdown, a robot that has gone silent, a low battery,
a traffic jam, a truck about to miss its departure. It never plans; it reports to the
Orchestrator.
"""
from __future__ import annotations

from .state import FleetState, RobotView



class MonitorAgent:
    def __init__(self, state: FleetState):
        self.s = state

    # ------------------------------------------------------------ per message
    def on_connection(self, msg: dict) -> list[dict]:
        r = self.s.robots.get(msg.get("serialNumber"))
        if r is None:
            return []
        state = msg.get("connectionState")
        if state == "ONLINE" and not r.online:
            r.online = True
            r.last_seen = self.s.tick
            return [{"type": "online", "robot": r.id}]
        if state in ("OFFLINE", "CONNECTIONBROKEN") and r.online:
            # VDA 5050 last will: the broker says the forklift's connection dropped
            r.online = False
            return [{"type": "offline", "robot": r.id, "silent_for": self.s.tick - r.last_seen,
                     "will": state == "CONNECTIONBROKEN"}]
        return []

    def on_state(self, msg: dict) -> tuple[list[dict], list[dict]]:
        """Returns (progress events, incidents)."""
        s = self.s
        r = s.robots.get(msg.get("serialNumber"))
        if r is None:
            return [], []
        progress, incidents = [], []
        pos = tuple(msg["position"])
        working = msg["status"] in ("moving", "blocked") and r.order_cells
        if working:
            r.cell_ticks += 1
        if pos != r.pos:
            r.moved += 1
            r.last_moved_tick = s.tick
            if working and r.cell_ticks:
                # anomaly watch: steps spent per square, recent against long-run
                x = float(r.cell_ticks)
                r.pace_n += 1
                r.pace_long = x if r.pace_n == 1 else r.pace_long + (x - r.pace_long) / min(r.pace_n, 200)
                r.pace_short = x if r.pace_n == 1 else r.pace_short + (x - r.pace_short) * 0.1
            r.cell_ticks = 0
        if pos != r.pos or msg.get("lastNodeIndex") != r.last_idx:
            r.last_progress_tick = s.tick             # moved, or advanced through a planned wait
        if msg["status"] == "blocked" and r.status != "blocked" and msg.get("obstacle") \
                and s.robot_at(tuple(msg["obstacle"]), exclude=r.id) is None:
            r.stops.append(s.tick)                    # a sensor stop (not just a forklift ahead)
            if len(r.stops) > 50:
                del r.stops[:-50]
        r.pos, r.heading = pos, tuple(msg.get("heading", (0, 1)))
        if msg["status"] != "paused":
            r.handling = None
        elif r.status in ("loading", "unloading"):
            r.handling = r.status                     # stopped with its forks under a pallet
        r.battery, r.status, r.load = msg["battery"], msg["status"], msg.get("load")
        r.last_seen = s.tick
        r.paused = msg["status"] == "paused"
        if msg["status"] in ("moving", "loading", "unloading"):
            r.busy_ticks += 1
        if not r.online:
            r.online = True
            incidents.append({"type": "online", "robot": r.id})
        if r.order_id and msg.get("orderId") == r.order_id:
            r.acked = True
            r.last_idx = msg.get("lastNodeIndex", 0)

        for e in msg.get("events", []):
            kind = e["type"]
            if kind in ("picked", "dropped", "charged"):
                progress.append({"type": kind, "robot": r.id, "task": e.get("taskId")})
            elif kind == "orderFinished":
                if e.get("orderId") == r.order_id:
                    progress.append({"type": "order_finished", "robot": r.id, "key": r.order_key})
                    r.clear_order()
            elif kind == "orderRejected":
                if e.get("orderId") == r.order_id:
                    r.clear_order()
                incidents.append({"type": "order_rejected", "robot": r.id, "reason": e.get("reason", "")})

        if msg["status"] == "error" and not r.broken:
            r.broken = True
            err = (msg.get("errors") or [{}])[0]
            r.fault = err.get("errorDescription")
            incidents.append({"type": "breakdown", "robot": r.id,
                              "error": err.get("errorDescription") or err.get("errorType", "fault")})
        elif msg["status"] != "error" and r.broken:
            r.broken, r.fault = False, None
            incidents.append({"type": "recovered", "robot": r.id})

        if msg["status"] == "blocked" and msg.get("obstacle"):
            cell = tuple(msg["obstacle"])
            if r.blocked_cell == cell:
                r.blocked_ticks += 1
            else:
                r.blocked_cell, r.blocked_ticks = cell, 1
        else:
            r.blocked_cell, r.blocked_ticks = None, 0

        if (r.battery < s.low_battery and not r.wants_charge and r.status != "charging" and not r.broken):
            r.wants_charge = True
            incidents.append({"type": "low_battery", "robot": r.id, "battery": r.battery})
        return progress, incidents

    # ------------------------------------------------------------ per tick
    def on_tick(self) -> list[dict]:
        s = self.s
        incidents = []
        for r in s.robots.values():
            if r.online and s.tick - r.last_seen > s.phys.heartbeat_ticks:
                r.online = False
                incidents.append({"type": "offline", "robot": r.id, "silent_for": s.tick - r.last_seen})
            if r.blocked_cell and r.online:
                incidents += self._classify_block(r)
        for t in s.trucks.values():
            # one definition of "at risk" (state.truck_risk), the same the page shows; the Advisor
            # raises the deadline alert from it, with the forecast
            s.update_risk(t)
        return incidents

    def _classify_block(self, r: RobotView) -> list[dict]:
        s = self.s
        cell = r.blocked_cell
        other = s.robot_at(cell, exclude=r.id)
        if other is None:
            if cell in s.known_obstacles:
                if r.blocked_ticks >= s.phys.obstacle_confirm_ticks and not r.reroute:
                    r.reroute = True
                    return [{"type": "reroute", "robot": r.id}]
                return []
            if r.blocked_ticks >= s.phys.obstacle_confirm_ticks:
                return [{"type": "obstacle", "cell": cell, "robot": r.id}]
            return []
        # blocked by another vehicle
        stationary = (not other.usable) or other.status in ("idle", "charging", "loading", "unloading", "error")
        mutual = other.blocked_cell == r.pos
        yields = True
        if mutual:  # head-on: the empty forklift gives way, then the later id
            mine = (0 if r.load else 1, r.id)
            theirs = (0 if other.load else 1, other.id)
            yields = mine > theirs
        limit = s.phys.traffic_yield_ticks if (yields or stationary) else s.phys.traffic_force_ticks
        if r.blocked_ticks >= limit and r.blocked_ticks % limit == 0:
            return [{"type": "traffic", "robot": r.id, "other": other.id, "cell": cell, "mutual": mutual}]
        return []
