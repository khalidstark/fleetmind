"""The last solves the fleet was planned with, for the Solver window.

Only real plans are here: what-if forecasts and the warm-up are never recorded. The details stay on the
server until a page asks for one solve; the state messages carry nothing of this.
"""
from __future__ import annotations

from collections import deque
from itertools import count

from ..planning.record import Recording
from .trace import clean

KEEP = 30             # solves remembered
_ids = count(1)       # one numbering for the whole server, so a new warehouse never reuses a number


class SolveLog:
    def __init__(self, keep: int = KEEP):
        self.items: deque[Recording] = deque(maxlen=keep)

    def add(self, s, rec: Recording, result, committed: dict, plan: dict) -> None:
        """File one solve with what set it off, in the words the timeline uses."""
        if rec.input is None:                  # there was nothing to solve
            return
        rec.tidy()
        number = {w["id"]: j for j, w in enumerate(rec.input["pallets"])}
        rec.fleet = [[number[t] for t in result.routes.get(v["id"], [])] for v in rec.input["forklifts"]]
        for v in rec.input["forklifts"]:
            v["name"] = s.robots[v["id"]].name
        place: dict[str, int] = {}             # "Pallet 3 of 9 for Truck 2", as the forklift list says it
        of: dict[str, int] = {}
        for t in s.tasks.values():
            of[t.job] = place[t.id] = of.get(t.job, 0) + 1
        for w in rec.input["pallets"]:
            t = s.tasks[w["id"]]
            w.update(shelf=t.shelf, truck=t.truck, number=place[t.id], of=of[t.job])
        busy = [{"id": t, "robot": s.robots[rid].name, "truck": s.tasks[t].truck, "ticks": off}
                for t, (rid, off) in committed.items()]
        rec.meta = {"id": next(_ids), "run": s.current_run, "time": s.now(), "cause": self._cause(s),
                    "tick_s": s.phys.tick_s, "limit_ms": plan["limit_ms"], "solver": result.solver,
                    "cost": result.cost, "note": result.note, "tried": result.tried, "times": result.times,
                    "options": plan["options"], "on_the_way": busy}
        self.items.append(rec)

    @staticmethod
    def _cause(s) -> str:
        rows = s.run_rows or [r for r in s.timeline if r["run"] is not None and r["run"] == s.current_run]
        for r in rows:
            if r["agent"] == "command":
                said = (r["detail"] or "").split('"')
                text = said[1] if len(said) > 2 else r["title"]
                if len(text) > 8:
                    return clean(text, 90)
                continue                       # "yes" says nothing: name what it agreed to
            if r["level"] != "routine":
                return clean((r.get("thought") or {}).get("say") or r["title"], 90).rstrip(".")
        return "Routine check"

    def list(self) -> list[dict]:
        keys = ("id", "run", "time", "cause", "solver", "cost")
        return [{**{k: r.meta[k] for k in keys}, "pallets": len(r.input["pallets"]),
                 "forklifts": len(r.input["forklifts"]), "rounds": r.rounds()} for r in self.items]

    def get(self, sid: int) -> Recording | None:
        return next((r for r in self.items if r.meta["id"] == sid), None)
