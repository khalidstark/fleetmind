"""Reporter Agent: explains what FleetMind decided, in plain language, with times."""
from __future__ import annotations

from .state import FleetState, RobotView, Truck


def _join(names: list[str]) -> str:
    names = list(names)
    if len(names) <= 1:
        return "".join(names)
    return ", ".join(names[:-1]) + " and " + names[-1]


# how a decision row reads in "why?": "I widened the team (Truck 3: all forklifts)"
DID = {"New loading job": "created the loading job", "Priority changed": "changed the priority",
       "Team widened": "widened the team", "Truck on hold": "put the truck on hold",
       "Departure set": "set the departure", "Truck delayed": "moved the late truck to the back",
       "Aisle closed by supervisor": "closed the aisle", "Aisle reopened": "reopened the aisle",
       "Square reopened": "reopened the square", "Charge requested": "sent the forklift to charge",
       "Charge not sent": "did not send it to charge", "Pallets reassigned": "reassigned the pallets",
       "Order cancelled": "cancelled the order", "Fleet stop": "stopped the fleet", "Fleet resumed": "resumed the fleet",
       "Undone": "undid", "Autonomy changed": "changed what I do on my own"}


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
                "- Send Forklift B to charge, hold Truck 1, stop all, resume all, status\n"
                f"- Add a forklift to {list(s.trucks)[0]}, undo, why?\n"
                "- Prepare the handover (the whole warehouse on one printable page)\n"
                "- Only suggest from now on / handle charging yourself")

    # ------------------------------------------------------------ "why?" (built by rules from the timeline)
    def explain_run(self, run: int) -> str:
        s = self.s
        rows = [r for r in s.history["timeline"] if r.get("run") == run]
        if not rows:
            return "I have no record of that decision."
        why, did, asked, plan, sent = [], [], [], None, None
        for r in rows:
            agent, title, detail = r["agent"], r["title"], r.get("detail") or ""
            data = r.get("data") or {}
            if agent == "command" and title == "Understood instruction":
                quoted = detail.split('"')[1] if detail.count('"') >= 2 else detail
                why.append(f'you asked "{quoted}"')
            elif title == "Supervisor accepted a suggestion":
                why.append(f"you accepted my suggestion to {detail[:1].lower() + detail[1:]}")
            elif agent == "advisor" and title.startswith("Acted"):
                why.append(detail.split(": ", 1)[-1].rstrip(".") if ": " in detail else detail)
            elif agent == "monitor" and r["level"] in ("alert", "warn") and not title.startswith("Alert"):
                why.append(f"{title[:1].lower() + title[1:]}" + (f" ({detail})" if detail else ""))
            elif title in ("Asked the supervisor", "Asked for confirmation", "Needs clarification"):
                asked.append(detail)
            elif agent == "planner" and data.get("plan"):
                plan = data["plan"]
            elif agent == "orchestrator" and data.get("trace"):
                sent = detail.split(". Time spent")[0]
            elif agent == "orchestrator" and title not in ("Monitor -> Planner",) and r["level"] in ("action", "warn"):
                verb = DID.get(title, title[:1].lower() + title[1:])
                did.append(verb + (f" ({detail})" if detail else ""))
        out = []
        if why:
            out.append("This was because " + _join(why[:3]) + ".")
        if did:
            out.append("I " + "; ".join(did[:3]) + ".")
        if asked:
            out.append("I asked you first: " + asked[-1])
        if plan and plan.get("tasks"):
            out.append(f"The planner ({plan['solver']}) shared {plan['tasks']} pallet{'s' if plan['tasks'] != 1 else ''} "
                       f"between {plan['vehicles']} forklift{'s' if plan['vehicles'] != 1 else ''} in {plan['ms']} ms, "
                       "picking the plan that loads the most urgent truck first.")
        elif plan is not None:
            out.append("Nothing new needed assigning, so every forklift kept its job.")
        if sent:
            out.append(f"Then {sent[:1].lower() + sent[1:]}.")
        return " ".join(out) or "That run made no change on the floor."

    def explain_truck(self, t: Truck, team_limited: bool = False) -> str:
        s = self.s
        if t.needed == 0:
            return f"{t.id} has no pallets ordered."
        if t.remaining == 0:
            return self.truck_line(t)
        out = [f"{t.id}: {t.loaded} of {t.needed} pallets loaded, leaves at {t.departs}."]
        if t.hold:
            out.append("It is on hold, so no forklift works on it until you resume it.")
        eta = t.forecast_eta if t.forecast_eta is not None else t.eta
        if eta is not None and not t.hold:
            m = t.margin_min
            gap = ("" if m is None else f", about {round(-m)} min late" if m < 0 else f", with {round(m)} min to spare")
            out.append(f"At the current pace it is ready about {s.clock.at(max(eta, s.tick))}{gap}.")
        ahead = [x for x in s.active_trucks() if not x.hold]
        if t in ahead and ahead.index(t) > 0:
            before = ahead[:ahead.index(t)]
            out.append(f"{_join([x.id for x in before])} {'is' if len(before) == 1 else 'are'} loaded first "
                       f"({sum(x.remaining for x in before)} pallets), because "
                       + ("it was prioritised." if before[0].pinned else "it leaves earlier."))
        if team_limited:
            out.append("Its order is limited to a small team of forklifts; say \"add a forklift to "
                       f"{t.id}\" to speed it up.")
        stuck = {x.shelf for x in s.open_tasks(t.id) if x.unreachable}
        if stuck:
            out.append(f"Shelf {_join(sorted(stuck))} can't be reached right now.")
        team = self.team_for(t.id)
        if team and not t.hold:
            out.append(f"{_join(team)} {'is' if len(team) == 1 else 'are'} on it.")
        return " ".join(out)

    def explain_robot(self, r: RobotView) -> str:
        s = self.s
        out = [self.robot_line(r)]
        if r.wants_charge and r.status != "charging":
            out.append(f"It goes to charge because its battery is at {round(r.battery)}%; "
                       f"forklifts charge at {round(s.low_battery)}% so they can always finish a pallet and reach a charger.")
        if (r.order_key or "").startswith("yield:"):
            out.append("It waits at its parking place because the aisle of its next pallet is full; it goes in "
                       "when the forklift there comes out.")
        if r.stalled:
            out.append(f"It has not moved for a while at {s.place(r.pos)}.")
        if r.order_how == "direct":
            out.append("Its route runs past forklifts that are standing still, so it may wait on the way.")
        return " ".join(out)

    def compose(self, headline: str, facts: list[str], etas: list[str] | None = None) -> str:
        parts = [p for p in [headline, *facts] if p]
        text = " ".join(parts)
        if etas:
            text += ("\n" if text else "") + " ".join(etas)
        return text.strip()

    @staticmethod
    def join(names: list[str]) -> str:
        return _join(names)
