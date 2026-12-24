"""What-if for deadline moves: does prioritising a late truck, or giving it more forklifts, really help?

Before the Advisor offers (or, at the notify and auto levels, makes) a deadline move, it plays out
'do nothing' and each move it could make with the planner's own solver and the rollout model
(PlannerAgent.whatif), across ALL trucks. A move is offered only when it clearly helps: the late
truck is ready at least `deadline_gain_min` sooner and the minutes late summed over every truck go
down. A move clearly helps when (1) the late truck is ready at least `deadline_min_gain_min` sooner, (2) its
minutes late go down by at least `deadline_gain_min`, or to zero if it was less late than that, and
(3) the minutes late summed over every truck go down, so other trucks do not pay more than it gains.
The comparison is what the supervisor sees, gains and costs named, and it is checked again at
the moment the move is accepted. Nothing here changes the plan: every trial is undone.
"""
from __future__ import annotations

import math
import time

KINDS = ("nothing", "prioritise", "widen", "both")
LABEL = {"nothing": "Do nothing", "prioritise": "Prioritise {t}", "widen": "Add a forklift to {t}",
         "both": "Prioritise {t} and add a forklift"}


def candidates(o, truck) -> list[str]:
    """The moves that would change something for this truck, besides doing nothing."""
    s = o.s
    first = next((x for x in s.active_trucks() if not x.hold), None)
    prio = first is not None and first.id != truck.id
    widen = o.team_limit(truck)
    out = ["nothing"]
    if prio:
        out.append("prioritise")
    if widen:
        out.append("widen")
    if prio and widen:
        out.append("both")
    return out


def intents_for(kind: str, truck_id: str) -> list[dict]:
    return {"prioritise": [{"action": "prioritize", "truck": truck_id}],
            "widen": [{"action": "widen", "truck": truck_id, "forklifts": 1}],
            "both": [{"action": "prioritize", "truck": truck_id},
                     {"action": "widen", "truck": truck_id, "forklifts": 1}]}.get(kind, [])


def kind_of(intents: list[dict]) -> str | None:
    acts = {i.get("action") for i in intents}
    if acts == {"prioritize"}:
        return "prioritise"
    if acts == {"widen"}:
        return "widen"
    if acts == {"prioritize", "widen"}:
        return "both"
    return None


def trial(o, truck_id: str, kind: str, limit_ms: float) -> dict[str, int | None]:
    """When would each truck be loaded (absolute steps) after this move? The move is made on the
    fleet picture exactly as the chat command would make it, played out, then undone."""
    s = o.s
    saved = {t.id: (t.rank, t.pinned, t.hold, t.late) for t in s.trucks.values()}
    teams = {j.id: j.forklifts for j in s.jobs.values()}
    try:
        t = s.trucks[truck_id]
        if kind in ("prioritise", "both"):
            t.rank, t.pinned, t.hold, t.late = -float(s.tick + 1), True, False, False
        if kind in ("widen", "both"):
            usable = sum(1 for r in s.robots.values() if r.usable)
            for j in {x.job for x in s.open_tasks(truck_id)}:
                job = s.jobs.get(j)
                if job and job.forklifts and job.forklifts < usable:
                    job.forklifts = None if job.forklifts + 1 >= usable else job.forklifts + 1
        # doing nothing keeps forklifts on the pallets they are heading for, as a routine re-plan
        # does; a priority or team change re-plans them as the chat command does
        steps = o.planner.whatif(commit=(kind == "nothing"), limit_ms=limit_ms)
    finally:
        for tid, v in saved.items():
            x = s.trucks[tid]
            x.rank, x.pinned, x.hold, x.late = v
        for jid, k in teams.items():
            if jid in s.jobs:
                s.jobs[jid].forklifts = k
    k = o.planner.TRAFFIC                                  # the same scale as the times on screen
    return {tid: (None if v is None else s.tick + math.ceil(v * k)) for tid, v in steps.items()}


def judge(o, truck_id: str, results: dict[str, dict]) -> dict:
    """Pick the move that clearly helps most, or none. results: kind -> {truck: absolute tick}."""
    s, rules = o.s, o.s.rules
    gain_need = max(1, round(rules["deadline_gain_min"] * 60 / s.phys.tick_s))
    sooner_need = max(1, round(rules["deadline_min_gain_min"] * 60 / s.phys.tick_s))
    base = results["nothing"]
    open_ = [t for t in s.trucks.values() if t.remaining]
    far = s.tick + 10 ** 6

    def late(res, t):
        v = res.get(t.id)
        return max(0, (far if v is None else v) - t.departs_tick)

    def eta(res, tid):
        v = res.get(tid)
        return far if v is None else v

    total0 = sum(late(base, t) for t in open_)
    target = s.trucks[truck_id]
    late0 = late(base, target)
    rows = []
    for kind, res in results.items():
        gain = eta(base, truck_id) - eta(res, truck_id)
        net = total0 - sum(late(res, t) for t in open_)
        better = late0 - late(res, target)
        why = None
        if kind != "nothing":
            if gain < sooner_need:
                why = "not sooner"
            elif late0 > 0 and better < min(late0, gain_need):
                why = "small"
            elif late0 == 0 and gain < gain_need:                  # on time already: a margin is worth it
                why = "small"                                      # only when it is a real one
            elif net < 0 or (late0 > 0 and net == 0):
                why = "others pay"
        rows.append({"kind": kind, "gain": gain, "net": net, "helps": kind != "nothing" and why is None,
                     "why": why, "res": res})
    good = [r for r in rows if r["helps"]]
    best = None
    if good:
        top = max(r["net"] for r in good)
        # the simplest move whose benefit is close to the best one (fewer changes on the floor)
        best = next(r for r in sorted(good, key=lambda r: KINDS.index(r["kind"])) if r["net"] >= top - gain_need / 2)
    return {"best": best["kind"] if best else None, "rows": rows, "gain_need": gain_need}


def effects(o, truck_id: str, base: dict, res: dict) -> list[str]:
    """'Truck 2 ready 5 min sooner', 'Truck 3 2 min later, still on time' for every truck that moves."""
    s = o.s
    out = []
    order = [truck_id] + [t.id for t in s.trucks_by_priority() if t.id != truck_id]
    for tid in order:
        t = s.trucks[tid]
        if not t.remaining:
            continue
        a, b = base.get(tid), res.get(tid)
        if a is None or b is None:
            if a != b:
                out.append(f"{tid} {'gets no forklift' if b is None else 'gets a forklift'}")
            continue
        d = s.clock.minutes(abs(b - a))
        if d < 1:
            continue
        word = "sooner" if b < a else "later"
        late = s.clock.minutes(b - t.departs_tick)
        tail = "" if tid == truck_id else (", still on time" if late <= 0 else f", {late} min late")
        out.append(f"{tid} ready {d} min {word}{tail}")
    return out


def options(o, truck_id: str, verdict: dict) -> list[dict]:
    """The comparison as thought-step options: every move that was played out, with its result."""
    s = o.s
    out = []
    for r in verdict["rows"]:
        v = r["res"].get(truck_id)
        result = (f"{truck_id} ready {s.clock.at(v)}" if v is not None else f"{truck_id} gets no forklift")
        late = s.clock.minutes(v - s.trucks[truck_id].departs_tick) if v is not None else None
        if late is not None and late > 0:
            result += f", {late} min late"
        chosen = r["kind"] == (verdict["best"] or "nothing")
        why_not = None
        if not chosen:
            if r["kind"] == "nothing":
                why_not = "the move gets it out sooner"
            elif r.get("why") == "not sooner":
                why_not = ("no sooner" if s.clock.minutes(r["gain"]) < 1 else
                           f"only {s.clock.minutes(r['gain'])} min sooner") if r["gain"] >= 0 else \
                    f"{s.clock.minutes(-r['gain'])} min later"
            elif r.get("why") == "small":
                why_not = f"only {s.clock.minutes(r['gain'])} min sooner"
            elif r.get("why") == "others pay":
                why_not = "other trucks lose more than it gains"
            else:
                why_not = "about the same gain with more changes"
        out.append({"label": LABEL[r["kind"]].format(t=truck_id), "result": result, "chosen": chosen,
                    "why_not": why_not})
    return out


def evaluate_all(o, truck_id: str, limit_ms: float) -> tuple[dict, float]:
    """Every candidate at once (used when a move is accepted). Returns the verdict and its ms."""
    t0 = time.perf_counter()
    truck = o.s.trucks[truck_id]
    results = {k: trial(o, truck_id, k, limit_ms) for k in candidates(o, truck)}
    return judge(o, truck_id, results), (time.perf_counter() - t0) * 1000
