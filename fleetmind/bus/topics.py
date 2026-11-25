"""Topic names and message shapes, modelled on VDA 5050 (order / state / connection).

  {ns}/{robot}/order           FleetMind -> robot   route as nodes, with actions (pick, drop, charge)
  {ns}/{robot}/instantActions  FleetMind -> robot   cancelOrder / pause / resume
  {ns}/{robot}/state           robot -> FleetMind   position, battery, status, load, errors, events
  {ns}/{robot}/connection      robot -> FleetMind   ONLINE / OFFLINE
  {ns}/site/clock              site  -> everyone    simulation tick (stands in for wall-clock time)
  {ns}/site/map                map editor -> FleetMind   permanent map change (cell, type)
  {ns}/site/report             staff -> FleetMind   obstacle cleared / reported by a person
"""
from __future__ import annotations


class Topics:
    def __init__(self, ns: str = "fleet"):
        self.ns = ns

    def order(self, robot: str) -> str:
        return f"{self.ns}/{robot}/order"

    def instant(self, robot: str) -> str:
        return f"{self.ns}/{robot}/instantActions"

    def state(self, robot: str) -> str:
        return f"{self.ns}/{robot}/state"

    def connection(self, robot: str) -> str:
        return f"{self.ns}/{robot}/connection"

    @property
    def clock(self) -> str:
        return f"{self.ns}/site/clock"

    @property
    def map(self) -> str:
        return f"{self.ns}/site/map"

    @property
    def report(self) -> str:
        return f"{self.ns}/site/report"

    @property
    def all(self) -> str:
        return f"{self.ns}/#"

    def robot_of(self, topic: str) -> str:
        return topic.split("/")[-2]


def make_order(order_id: str, robot: str, cells: list, actions: dict[int, list[dict]], purpose: str = "") -> dict:
    """cells: list of (x, y) starting at the robot's current cell. actions: node index -> actions."""
    return {
        "orderId": order_id,
        "serialNumber": robot,
        "purpose": purpose,
        "nodes": [
            {"nodeId": f"n{i}", "sequenceId": i, "pos": [c[0], c[1]], "actions": actions.get(i, [])}
            for i, c in enumerate(cells)
        ],
    }
