"""Simulated robot controller: stands in for a forklift's on-board computer.

It knows only its own position and order. Each tick it checks the next square with its
(simulated) sensor, moves one step, and publishes its state. It talks to FleetMind only
through the message bus, in VDA 5050-shaped messages, so a real robot could replace it.
"""
from __future__ import annotations

import random

from ..bus.base import MessageBus
from ..bus.topics import Topics

Cell = tuple[int, int]



class RobotController:
    def __init__(self, rid: str, name: str, pos: Cell, battery: float, bus: MessageBus,
                 topics: Topics, rng: random.Random, delays: bool, phys):
        self.id, self.name = rid, name
        self.pos: Cell = tuple(pos)
        self.heading: Cell = (0, 1)
        self.battery = float(battery)
        self.phys = phys                    # speeds, handling and battery from data sheets (fleetmind/physics.py)
        self.bus, self.topics, self.rng, self.delays = bus, topics, rng, delays

        self.order_id: str | None = None
        self.nodes: list[dict] = []
        self.idx = 0                      # index of the last node reached
        self.queue: list[dict] = []       # actions still to run at the current node
        self.action: dict | None = None   # action in progress
        self.action_left = 0
        self.next_order: dict | None = None  # order received while an action was running
        self.load: dict | None = None

        self.status = "idle"
        self.obstacle: Cell | None = None
        self.errors: list[dict] = []
        self.events: list[dict] = []
        self.broken = False
        self.offline = False
        self.paused = False
        self.header = 0
        self._skip = False
        self._turning = False

        bus.subscribe(topics.order(rid), self._on_order)
        bus.subscribe(topics.instant(rid), self._on_instant)
        # VDA 5050 last will: if the vehicle drops off the network the broker reports it for us
        bus.add_will(topics.connection(rid), {"serialNumber": rid, "connectionState": "CONNECTIONBROKEN"})

    # ------------------------------------------------------------ inbound
    def _on_order(self, topic: str, order: dict) -> None:
        if self.offline:
            return  # radio is down: the message never arrives
        if self.action and self.action["type"] != "charge":
            self.next_order = order  # finish the pallet handling first
            return
        self._accept(order)

    def _on_instant(self, topic: str, msg: dict) -> None:
        if self.offline:
            return
        for a in msg.get("actions", []):
            t = a.get("type")
            if t == "cancelOrder":
                self.next_order = None
                if self.action and self.action["type"] != "charge":
                    self.nodes, self.queue = self.nodes[: self.idx + 1], []
                else:
                    self._clear_order()
            elif t == "pause":
                self.paused = True
            elif t == "resume":
                self.paused = False

    def _accept(self, order: dict) -> None:
        nodes = order.get("nodes", [])
        start = None
        # the route was planned from the last state report, which VDA 5050 allows to be up to one
        # state interval old: the truck may be that many nodes further on
        for i, n in enumerate(nodes[:self.phys.heartbeat_ticks]):
            if tuple(n["pos"]) == self.pos:
                start = i
                break
        if start is None and nodes:
            first = tuple(nodes[0]["pos"])
            if abs(first[0] - self.pos[0]) + abs(first[1] - self.pos[1]) == 1:
                nodes = [{"nodeId": "here", "pos": list(self.pos), "actions": []}] + nodes
                start = 0
        if start is None:
            self.events.append({"type": "orderRejected", "orderId": order.get("orderId"),
                                "reason": "robot is not on the start of this route"})
            return
        if self.action:  # only a charge can be interrupted
            self.action = None
        self.order_id = order["orderId"]
        self.nodes = nodes
        self.idx = start
        self.queue = list(nodes[start].get("actions", []))
        self.obstacle = None

    def _clear_order(self) -> None:
        self.nodes, self.queue, self.action, self.idx = [], [], None, 0
        self.order_id = None
        self.obstacle = None

    # ------------------------------------------------------------ tick
    def operational(self) -> bool:
        return not (self.broken or self.offline or self.paused)

    def intent(self) -> Cell | None:
        """The square this robot wants to enter this tick, if any."""
        self._skip = self._turning = False
        if not self.operational() or self.action or self.queue:
            return None
        if self.nodes and self.idx < len(self.nodes) - 1:
            nxt = tuple(self.nodes[self.idx + 1]["pos"])
            if nxt == self.pos:
                return None
            if (nxt[0] - self.pos[0], nxt[1] - self.pos[1]) != self.heading:
                self._turning = True     # it only drives straight ahead: stop and turn first
                return None
            if self.delays and self.rng.random() < 0.02:  # wheel slip / hesitation
                self._skip = True
                return None
            return nxt
        return None

    def _turn(self) -> None:
        """Rotate a quarter turn towards the next square on the route, if it is not straight ahead."""
        for n in self.nodes[self.idx + 1:]:
            p = tuple(n["pos"])
            if p != self.pos:
                d, h = (p[0] - self.pos[0], p[1] - self.pos[1]), self.heading
                if d != h:
                    self.heading = (-h[1], h[0]) if (d[0] + h[0], d[1] + h[1]) == (0, 0) else d
                return

    def step(self, tick: int, moved_to: Cell | None, blocked_by: Cell | None, giving_way: bool = False) -> None:
        """Advance one tick. The World tells us whether the sensor saw the next square free.

        giving_way: the square ahead is being left by a truck turning out of it, so we hold one
        tick for it to clear. That is normal driving, not a blockage to report."""
        if self.offline:
            return  # silent
        self.obstacle = None
        if self.battery <= 0 and not self.broken:
            self.broken = True
            self.errors = [{"errorType": "batteryEmpty", "errorLevel": "FATAL"}]
        if self.broken:
            self.status = "error"
        elif self.paused:
            self.status = "paused"
        elif self.action:
            self._run_action()
        elif self.queue:
            self._start_action(self.queue.pop(0))
        elif self.nodes and self.idx < len(self.nodes) - 1:
            nxt = tuple(self.nodes[self.idx + 1]["pos"])
            if nxt == self.pos:          # planned stop: waiting for traffic, or turning on the spot
                self.idx += 1
                self._turn()
                self.status = "moving"
                self.queue = list(self.nodes[self.idx].get("actions", []))
            elif self._turning:          # a turn the route did not allow for: it costs a tick anyway
                self._turn()
                self.status = "moving"
            elif moved_to is not None:
                self.heading = (moved_to[0] - self.pos[0], moved_to[1] - self.pos[1])
                self.pos = moved_to
                self.idx += 1
                self.status = "moving"
                self.queue = list(self.nodes[self.idx].get("actions", []))
            elif self._skip or giving_way:
                self.status = "moving"
            else:
                self.status = "blocked"
                self.obstacle = blocked_by or nxt
        else:
            if self.nodes:
                self.events.append({"type": "orderFinished", "orderId": self.order_id})
                self._clear_order()
            self.status = "idle"
        charging = self.action is not None and self.action["type"] == "charge"
        if not self.broken and self.nodes and not charging:   # working: VDI-cycle energy; parked: none
            self.battery = max(0.0, self.battery - self.phys.drain_per_tick)
        self.publish_state(tick)

    def _start_action(self, action: dict) -> None:
        if action["type"] == "pick" and self.load is not None:      # its forks are full
            self.events.append({"type": "orderRejected", "orderId": self.order_id,
                                "reason": "it already carries a pallet"})
            self._clear_order()
            self.status = "idle"
            return
        self.action = action
        base = int(action.get("duration", self.phys.handle_ticks))
        jitter = round(self.rng.gauss(0, self.phys.handle_sd_ticks)) if self.delays else 0   # time study spread
        self.action_left = max(1, base + jitter)
        self._run_action()

    def _run_action(self) -> None:
        a = self.action
        kind = a["type"]
        if kind == "charge":
            self.status = "charging"
            self.battery = min(100.0, self.battery + self.phys.charge_per_tick)
            if self.battery >= 100.0:
                self.action = None
                self.events.append({"type": "charged"})
            return
        self.status = "loading" if kind == "pick" else "unloading"
        self.action_left -= 1
        if self.action_left > 0:
            return
        self.action = None
        if kind == "pick":
            self.load = {"taskId": a.get("taskId"), "truck": a.get("truck"), "shelf": a.get("shelf")}
            self.events.append({"type": "picked", "taskId": a.get("taskId")})
        elif kind == "drop":
            self.events.append({"type": "dropped", "taskId": (self.load or {}).get("taskId"),
                                "truck": a.get("truck")})
            self.load = None
        if self.next_order is not None:
            order, self.next_order = self.next_order, None
            self._accept(order)

    # ------------------------------------------------------------ outbound
    def publish_state(self, tick: int) -> None:
        self.header += 1
        self.bus.publish(self.topics.state(self.id), {
            "headerId": self.header,
            "tick": tick,
            "serialNumber": self.id,
            "orderId": self.order_id,
            "lastNodeIndex": self.idx,
            "nodesRemaining": max(0, len(self.nodes) - 1 - self.idx),
            "position": [self.pos[0], self.pos[1]],
            "heading": [self.heading[0], self.heading[1]],
            "driving": self.status == "moving",
            "status": self.status,
            "battery": round(self.battery, 1),
            "load": self.load,
            "obstacle": list(self.obstacle) if self.obstacle else None,
            "errors": self.errors,
            "events": self.events,
        })
        self.events = []

    def publish_connection(self, state: str, tick: int) -> None:
        self.bus.publish(self.topics.connection(self.id),
                         {"serialNumber": self.id, "connectionState": state, "tick": tick})

    def view(self) -> dict:
        """Ground-truth snapshot for the viewer."""
        return {"id": self.id, "name": self.name, "pos": list(self.pos), "heading": list(self.heading),
                "battery": round(self.battery, 1), "status": "offline" if self.offline else self.status,
                "load": self.load, "broken": self.broken, "offline": self.offline, "paused": self.paused}
