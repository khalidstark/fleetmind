"""Reporter Agent: explains what FleetMind decided, in plain language, with times."""
from __future__ import annotations

from .state import FleetState, RobotView, Truck


def _join(names: list[str]) -> str:
    names = list(names)
    if len(names) <= 1:
        return "".join(names)
    return ", ".join(names[:-1]) + " and " + names[-1]


class ReporterAgent:
    def __init__(self, state: FleetState):
        self.s = state

    # ------------------------------------------------------------ building blocks
    def truck_line(self, t: Truck) -> str:
        s = self.s
        if t.needed == 0:
            return f"{t.id} has no pallets ordered."
        if t.remaining == 0:
            when = f" at {s.clock.at(t.done_tick)}" if t.done_tick is not None else ""
            return f"{t.id} is fully loaded ({t.loaded}/{t.needed}){when}."
        if t.hold:
            return f"{t.id} is on hold at {t.loaded}/{t.needed}."
        if t.eta is None:
            return f"{t.id} has {t.remaining} pallets waiting for a free forklift."
        line = f"{t.id} will be fully loaded by {s.clock.at(t.eta)} ({t.loaded}/{t.needed} now, departs {t.departs})"
        late = self.s.clock.minutes(t.eta - t.departs_tick)
        if late > 0:
            line += f", about {late} min after its departure time"
        return line + "."

    def eta_lines(self, only: str | None = None) -> list[str]:
        trucks = [t for t in self.s.trucks_by_priority() if t.needed and (only is None or t.id == only)]
        if only is None and any(t.remaining for t in trucks):
            trucks = [t for t in trucks if t.remaining]
        return [self.truck_line(t) for t in trucks]

    def robot_line(self, r: RobotView) -> str:
        s = self.s
        if not r.online:
            return f"{r.name} is offline."
        if r.broken:
            return f"{r.name} is broken down at {s.place(r.pos)}."
        if r.paused:
            return f"{r.name} is paused."
        bat = f"{round(r.battery)}% battery"
        if r.status == "charging":
            return f"{r.name} is charging ({bat})."
        if r.load:
            return f"{r.name} is carrying a pallet to {r.load.get('truck')} ({bat})."
        if r.queue:
            t = s.tasks[r.queue[0]]
            more = f", {len(r.queue) - 1} more queued" if len(r.queue) > 1 else ""
            return f"{r.name} is heading to shelf {t.shelf} for {t.truck}{more} ({bat})."
        if r.wants_charge:
            return f"{r.name} is going to charge ({bat})."
        return f"{r.name} is idle ({bat})."

    def switch_lines(self, focus: str) -> list[str]:
        """Who does what right after a change of priority towards truck `focus`."""
        s = self.s
        out = []
        for r in s.robots.values():
            if not r.usable:
                continue
            nxt = [s.tasks[t] for t in r.queue if t in s.tasks]
            if r.load and r.load.get("truck") != focus:
                after = next((t for t in nxt if t.id != r.load.get("taskId")), None)
                if after and after.truck == focus:
                    out.append(f"{r.name} is carrying a pallet for {r.load['truck']}: it drops it at the door, "
                               f"then switches to {focus}.")
            elif not r.load and nxt and nxt[0].truck == focus:
                out.append(f"{r.name} is empty and goes straight to shelf {nxt[0].shelf} for {focus}.")
        return out

    def team_for(self, truck: str) -> list[str]:
        s = self.s
        return [r.name for r in s.robots.values()
                if any(t in s.tasks and s.tasks[t].truck == truck for t in r.queue)]

    # ------------------------------------------------------------ messages
    def status(self) -> str:
        s = self.s
        lines = [self.robot_line(r) for r in s.robots.values()]
        lines += self.eta_lines() or ["No trucks are being loaded."]
        if s.known_obstacles:
            lines.append(f"Known obstacles: {_join(sorted({s.place(c) for c in s.known_obstacles}))}.")
        return "\n".join(lines)

    def help(self) -> str:
        s = self.s
        return ("I coordinate the forklifts for you. You can say things like:\n"
                f"- Move 6 pallets from shelf {s.grid.shelf_names()[0]} to {list(s.trucks)[0]} with 2 forklifts\n"
                f"- {list(s.trucks)[0]} is late, prioritize {list(s.trucks)[-1]}\n"
                f"- {list(s.trucks)[0]} leaves at 16:00 (or add \"leaving at 16:00\" to an order)\n"
                f"- When will {list(s.trucks)[-1]} be ready?\n"
                "- Aisle 3 is blocked / Aisle 3 is clear\n"
                "- Send Forklift B to charge, hold Truck 1, stop all, resume all, status")

    def compose(self, headline: str, facts: list[str], etas: list[str] | None = None) -> str:
        parts = [p for p in [headline, *facts] if p]
        text = " ".join(parts)
        if etas:
            text += ("\n" if text else "") + " ".join(etas)
        return text.strip()

    @staticmethod
    def join(names: list[str]) -> str:
        return _join(names)
