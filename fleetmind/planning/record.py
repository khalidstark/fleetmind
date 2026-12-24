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

from .assignment import BIG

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
        self.only = array("Q")                  # the forklifts a round was limited to, as bits; 0 = all
        self.out, self.out_n = array("H"), array("H")
        self.plan = array("H")                  # tried plans: each forklift's list, closed by END
        self.lns: dict | None = None            # seed, settings, the first plan
        self.unwritten = 0                      # rounds after MAX_ROUNDS: counted, not described
        self.ort: list[tuple[int, float]] = []  # OR-Tools: (cost, time) of each plan it reported
        self.ort_seen = 0
        self.input: dict | None = None
        self.answers: dict[str, dict] = {}      # solver -> its plan, cost, start and end
        self.fleet: list[list[int]] | None = None   # the plan the fleet got, as pallet numbers per forklift
        self.meta: dict = {}
        self._packed: bytes | None = None

    # ---------------------------------------------------------- called by the solvers
    def start_lns(self, **info) -> None:
        self.lns = info

    def round(self, now, cool, kind, regret, only, out, cand, cost, kept) -> None:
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
        self.only.append(sum([1 << v for v in only]) if only else 0)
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

    def plan_of(self, i: int) -> list[list[int]] | None:
        """The plan round i tried, kept or not."""
        if self.cost[i - 1] < 0:
            return None
        nv = len(self.lns["first_plan"])
        skip, out, seq = nv * sum(c >= 0 for c in self.cost[:i - 1]), [], []
        for x in self.plan:
            if skip:
                skip -= x == END
            elif x == END:
                out.append(seq)
                seq = []
                if len(out) == nv:
                    return out
            else:
                seq.append(x)
        return None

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
                "ortools": ort, "answers": {k: {**a, **terms(self.input, a["routes"])} for k, a in self.answers.items()},
                "fleet": {"routes": self.fleet, **terms(self.input, self.fleet)} if self.fleet else None}


def places(plan: list[list[int]]) -> dict[int, tuple[int, int]]:
    """pallet -> (forklift, place in its list)"""
    return {j: (v, k) for v, seq in enumerate(plan) for k, j in enumerate(seq)}


def fair(items: list, most: int) -> list:
    """An even sample in order: every k-th, so no stretch of the search is favoured."""
    if len(items) <= most:
        return items
    step = len(items) / most
    return [items[int((i + 0.5) * step)] for i in range(most)]


def retrace(rec: Recording, i: int) -> dict | None:
    """Round i again, pallet by pallet: every place each pallet could have gone, and the one it got.

    Worked out when a page asks. It follows the rule of _solve_lns's insert_all, including that a pallet
    waiting its turn only looks again at a list that changed. The result is compared with the recorded plan;
    if it is not the same, nothing is returned rather than something untrue.
    """
    if rec.lns is None or not 1 <= i <= len(rec.cost):
        return None
    nodes, p = rec.tree(), rec.input
    first, weights = p["first"], [w["weight"] for w in p["pallets"]]
    link = {a: r["ticks"] for r in p["after"] for a in r["after"]}
    node, nv = nodes[i], len(first)
    todo, mask = node["took"], rec.only[i - 1]
    number = {f["id"]: v for v, f in enumerate(p["forklifts"])}
    may = {j: [v for v in (range(nv) if p["pallets"][j]["team"] is None else [number[t] for t in p["pallets"][j]["team"]])
               if not mask or mask >> v & 1] for j in todo}
    routes = [[j for j in r if j not in todo] for r in nodes[node["parent"]]["plan"]]
    lim = p["limits"] or [None] * nv

    def length(v, seq):
        t = weighted = 0
        for k, j in enumerate(seq):
            hop = first[v][j] if k == 0 else link[seq[k - 1]][j]
            if hop >= BIG:
                return None, None
            t += hop
            weighted += weights[j] * t
        return t, weighted

    def places(j, v):
        """[added cost, forklift, place] for every place in v's list that is possible."""
        ends = [length(u, r)[0] for u, r in enumerate(routes)]
        t0, w0 = length(v, routes[v])
        out = []
        for k in range(len(routes[v]) + 1):
            t, w = length(v, routes[v][:k] + [j] + routes[v][k:])
            if t is None or (lim[v] is not None and t > lim[v]):
                continue
            out.append([w - w0 + t - t0 + max(t, *[e for u, e in enumerate(ends) if u != v], 0) - max(ends), v, k])
        return out

    seen = {j: {v: places(j, v) for v in may[j]} for j in todo} if node["regret"] else {}
    steps, left = [], list(todo)
    while left:
        if node["regret"]:
            pick = None
            for j in left:
                ranked = sorted(min(o) for o in seen[j].values() if o)
                if not ranked:
                    steps.append({"pallet": j, "places": [], "chosen": None})
                    return {"round": i, "steps": steps}
                regret = ranked[1][0] - ranked[0][0] if len(ranked) > 1 else BIG * BIG
                if pick is None or (regret, weights[j]) > pick[0]:
                    pick = ((regret, weights[j]), j)
            j = pick[1]
            options = seen[j]
        else:
            j = left[0]
            options = {v: places(j, v) for v in may[j]}
        every = [o for v in may[j] for o in options[v]]
        best = min(every, default=None)
        steps.append({"pallet": j, "places": every, "chosen": best})
        if best is None:
            return {"round": i, "steps": steps}
        _, v, k = best
        routes[v].insert(k, j)
        left.remove(j)
        if node["regret"]:
            for x in left:
                if v in seen[x]:
                    seen[x][v] = places(x, v)
    return {"round": i, "steps": steps} if routes == rec.plan_of(i) else None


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
