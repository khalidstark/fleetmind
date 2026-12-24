"""A record of one solve, for the Solver window: what each solver tried, in order, and what it kept.

FleetMind's own search is a large-neighbourhood search (assignment._solve_lns), not branch and bound.
Each round takes a few pallets out of the plan it holds, puts them back, and keeps the new plan only if
it is good enough. That is a real tree: a tried plan's parent is the plan it was made from. Nothing is
proved along the way; a dropped plan only cost too much when it was tried. OR-Tools does not show its
search, so only the better plans it reports, with their cost and time, are written down.

Recording must not disturb the search. During the search a round costs a few appends to flat number
arrays: no objects for the garbage collector to walk, no use of the random numbers. Everything readable
is worked out later, when a page asks for it (`Recording.detail`).
"""
from __future__ import annotations

import json
import zlib
from array import array
from collections import deque
from itertools import count

KEEP = 30             # solves remembered
MAX_ROUNDS = 40_000   # rounds written down in one solve; a normal solve does a few thousand
SEND_DROPPED = 400    # dropped plans sent to the page; every kept plan is always sent
KINDS = ("random", "costliest", "stretch", "focus")      # which pallets a round takes out
END = 0xFFFF          # end of one forklift's list in the flat plan array


class Recording:
    """Written by the solvers while they run, read once by detail()."""

    def __init__(self):
        self.t0 = 0.0                           # perf_counter when the solving started
        self.cost, self.at, self.cool = array("q"), array("d"), array("d")
        self.kind, self.regret, self.kept = array("b"), array("b"), array("b")
        self.out, self.out_n = array("H"), array("H")
        self.plan = array("H")                  # tried plans: each forklift's list, closed by END
        self.lns: dict | None = None            # seed, settings, the first plan
        self.unwritten = 0                      # rounds after MAX_ROUNDS: counted, not described
        self.ort: list[tuple[int, float]] = []  # OR-Tools: (cost, time) of each plan it reported
        self.ort_seen = 0
        self.input: dict | None = None
        self.answers: dict[str, dict] = {}      # solver -> its plan, cost, start and end
        self.meta: dict = {}
        self._packed: bytes | None = None

    # ---------------------------------------------------------- called by the solvers
    def start_lns(self, **info) -> None:
        self.lns = info

    def round(self, now, cool, kind, regret, out, cand, cost, kept) -> None:
        """One round. cand is None when some pallet had nowhere to go."""
        if len(self.cost) >= MAX_ROUNDS and not kept:
            self.unwritten += 1
            return
        self.cost.append(cost)
        self.at.append(now)
        self.cool.append(cool)
        self.kind.append(kind)
        self.regret.append(regret)
        self.kept.append(kept)
        self.out.extend(out)
        self.out_n.append(len(out))
        if cand is not None:
            plan = self.plan
            for r in cand:
                plan.extend(r)
                plan.append(END)

    def ort_plan(self, routing, now: float) -> None:
        """Called from inside OR-Tools: an error here would spoil its solve, so there is none."""
        try:
            cost = int(routing.CostVar().Max())
        except Exception:
            return
        self.ort_seen += 1
        if not self.ort or cost < self.ort[-1][0]:
            self.ort.append((cost, now))

    def answer(self, solver: str, routes, cost: int, start: float, end: float) -> None:
        self.answers[solver] = {"routes": [r[:] for r in routes], "cost": cost,
                                "from_ms": (start - self.t0) * 1000, "to_ms": (end - self.t0) * 1000}

    # ---------------------------------------------------------- read
    def rounds(self) -> int:
        return len(self.cost) + self.unwritten

    def tree(self) -> list[dict]:
        """Every written round as a node, in order. Node 0 is the first plan."""
        if self.lns is None:
            return []
        info, t0 = self.lns, self.t0
        heat, nv = info["heat"], len(info["first_plan"])
        nodes = [{"id": 0, "parent": None, "cost": info["first_cost"], "outcome": "first", "at": round((info["at"] - t0) * 1000, 3),
                  "plan": [r[:] for r in info["first_plan"]]}]
        cur = best = nodes[0]
        held = nodes[0]["plan"]
        o = p = 0
        for i, cost in enumerate(self.cost):
            took = list(self.out[o:o + self.out_n[i]])
            o += self.out_n[i]
            node = {"id": i + 1, "parent": cur["id"], "cost": cost if cost >= 0 else None, "at": round((self.at[i] - t0) * 1000, 3),
                    "kind": KINDS[self.kind[i]], "regret": bool(self.regret[i]), "took": took}
            if cost < 0:
                node["outcome"] = "impossible"
                nodes.append(node)
                continue
            plan = []
            for _ in range(nv):
                q = self.plan.index(END, p)
                plan.append(list(self.plan[p:q]))
                p = q + 1
            was, now = places(held), places(plan)
            node["moved"] = [[j, *was[j], *now[j]] for j in took if was[j] != now[j]]
            if self.kept[i]:
                node["plan"] = plan
                node["outcome"] = "new best" if cost < best["cost"] else "better" if cost < cur["cost"] else "kept"
            else:
                node["outcome"] = "dropped"
                if heat:
                    node["limit"] = round(cur["cost"] * (1 + heat * self.cool[i]), 1)
            nodes.append(node)
            if self.kept[i]:
                cur, held = node, plan
                if node["outcome"] == "new best":
                    best = node
        return nodes

    def pack(self) -> bytes:
        """The whole answer to a page, worked out once and kept small."""
        if self._packed is None:
            self._packed = zlib.compress(json.dumps(self.detail(), separators=(",", ":"), default=list).encode(), 6)
        return self._packed

    def detail(self) -> dict:
        nodes = self.tree()
        counts = {k: 0 for k in ("new best", "better", "kept", "dropped", "impossible")}
        same = 0
        for n in nodes[1:]:
            counts[n["outcome"]] += 1
            same += n["outcome"] == "dropped" and n["cost"] == nodes[n["parent"]]["cost"]
        path, at = [], min((n for n in nodes if "plan" in n), key=lambda n: (n["cost"], n["id"]), default=None)
        while at is not None:
            path.append(at["id"])
            at = nodes[at["parent"]] if at["parent"] is not None else None
        path.reverse()
        kept = [n for n in nodes if "plan" in n]
        lost = [n for n in nodes if "plan" not in n]
        sent = sorted(kept + fair(lost, SEND_DROPPED), key=lambda n: n["id"])
        ort = None
        if self.ort_seen or "ortools" in self.answers:
            ort = {"plans": [{"cost": c, "at": round((t - self.t0) * 1000, 3)} for c, t in self.ort], "seen": self.ort_seen}
        info = self.lns or {}
        return {**self.meta, "input": self.input, "nodes": sent, "path": path,
                "rounds": self.rounds(), "unwritten": self.unwritten, "counts": {**counts, "dropped": counts["dropped"] + self.unwritten},
                "same_cost": same, "lost": {"shown": len(sent) - len(kept), "of": len(lost) + self.unwritten},
                "settings": {k: v for k, v in info.items() if k not in ("first_plan", "first_cost", "at")},
                "ortools": ort, "answers": {k: {**a, **terms(self.input, a["routes"])} for k, a in self.answers.items()}}


def places(plan: list[list[int]]) -> dict[int, tuple[int, int]]:
    """pallet -> (forklift, place in its list)"""
    return {j: (v, k) for v, seq in enumerate(plan) for k, j in enumerate(seq)}


def fair(items: list, most: int) -> list:
    """An even sample in order: every k-th, so no stretch of the search is favoured."""
    if len(items) <= most:
        return items
    step = len(items) / most
    return [items[int((i + 0.5) * step)] for i in range(most)]


def problem(vehicles, work, first, link, weights, allowed, limits, penalty: int, handle_ticks: int, skipped) -> dict:
    """The input exactly as the solvers got it. Pallets set down on the same square share a row of
    travel times, so one row per square is kept (the row's own pallet, never used, is filled from a neighbour)."""
    drops: dict = {}
    for i, w in enumerate(work):
        drops.setdefault(tuple(w.drop), []).append(i)
    rows = []
    for cell, ids in drops.items():
        row = array("i", link[ids[0]])
        if len(ids) > 1:
            row[ids[0]] = link[ids[1]][ids[0]]
        rows.append({"drop": list(cell), "after": ids, "ticks": row})
    return {"forklifts": [{"id": v.id, "start": list(v.start), "offset": v.offset, "limit": v.limit} for v in vehicles],
            "pallets": [{"id": w.id, "pick": list(w.pick), "drop": list(w.drop), "weight": weights[j],
                         "team": None if allowed[j] is None else [vehicles[v].id for v in allowed[j]]} for j, w in enumerate(work)],
            "first": [array("i", r) for r in first], "after": rows, "limits": limits, "penalty": penalty,
            "handle_ticks": handle_ticks, "unreachable": list(skipped)}


def terms(p: dict, routes: list[list[int]]) -> dict:
    """The cost taken apart, term by term, as assignment.plan_cost adds it up."""
    link = {i: r["ticks"] for r in p["after"] for i in r["after"]}
    finish: dict[int, int] = {}
    ends = []
    for v, seq in enumerate(routes):
        t = 0
        for k, j in enumerate(seq):
            t = p["first"][v][j] if k == 0 else t + link[seq[k - 1]][j]
            finish[j] = t
        ends.append(t)
    weighted = sum(p["pallets"][j]["weight"] * t for j, t in finish.items())
    left = [j for j in range(len(p["pallets"])) if j not in finish]
    parts = {"weighted": weighted, "work": sum(ends), "last": max(ends, default=0), "left_out": p["penalty"] * len(left)}
    return {"finish": finish, "ends": ends, "left": left, "terms": parts, "sum": sum(parts.values())}


class SolveLog:
    """The last solves, newest last. Only what the fleet really planned is here: what-if forecasts and
    the warm-up are never recorded."""

    def __init__(self, keep: int = KEEP):
        self.items: deque[Recording] = deque(maxlen=keep)
        self._ids = count(1)

    def add(self, rec: Recording, **meta) -> None:
        if rec.input is None:                  # there was nothing to solve
            return
        rec.meta = {"id": next(self._ids), **meta}
        self.items.append(rec)

    def list(self) -> list[dict]:
        return [{**r.meta, "pallets": len(r.input["pallets"]), "forklifts": len(r.input["forklifts"]),
                 "rounds": r.rounds()} for r in self.items]

    def get(self, sid: int) -> Recording | None:
        return next((r for r in self.items if r.meta["id"] == sid), None)
