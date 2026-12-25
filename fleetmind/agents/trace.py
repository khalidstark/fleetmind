"""Thought steps: each decision told as a short chain of plain sentences, agent to agent.

A timeline row that is a step of a decision carries `row["thought"]` (CONTRACT.md, "Thought steps"):
who speaks, who it hands over to, what kind of step it is, one plain sentence, the evidence, the real
alternatives that were compared (only when they were), up to three facts and the measured time.
The last row of a run carries `row["meta"]["outcome"]`: the effect on the trucks, in plain words.

Honesty rule: every field comes from what the code did and measured. Nothing here is made up.
"""
from __future__ import annotations

import re

AGENTS = ("command", "orchestrator", "planner", "monitor", "advisor", "reporter")
KINDS = ("notice", "understand", "decide", "compare", "act", "report")
SAY_MAX = 90
# separators and arrows the supervisor should never see in a step
_BANNED = re.compile(r"\s*(?:\u2022|\u00b7|\u25cf|->|=>|<-|\u2192|\u2190|\u21d2)\s*")


def clean(text: str | None, limit: int | None = None) -> str | None:
    if text is None:
        return None
    t = _BANNED.sub(", ", str(text))
    t = re.sub(r"\s+", " ", t).strip()
    if limit and len(t) > limit:
        cut = t[:limit - 1].rsplit(" ", 1)[0].rstrip(",;:")
        t = cut + "\u2026"
    return t


def sentence(text: str) -> str:
    t = clean(text) or ""
    return t if not t or t[-1] in ".?!\u2026" else t + "."


def th(frm: str, kind: str, say: str, why: str | None = None, options: list[dict] | None = None,
       facts: list | None = None, ms: float | None = None, to: str | None = None) -> dict:
    """One thought step. `to` is normally filled in by link() when the run ends."""
    assert frm in AGENTS and kind in KINDS, (frm, kind)
    out = {"from": frm, "to": to, "kind": kind, "say": sentence(clean(say, SAY_MAX)),
           "why": sentence(clean(why, 160)) if why else None,
           "ms": round(float(ms), 1) if ms is not None else None}
    if options:
        out["options"] = [{"label": clean(o["label"], 60), "result": clean(o.get("result"), 60),
                           "chosen": bool(o.get("chosen")), "why_not": clean(o.get("why_not"), 90)}
                          for o in options]
    if facts:
        out["facts"] = [{"label": clean(str(l), 40), "value": clean(str(v), 60)} for l, v in facts[:3]]
    return out


def link(rows: list[dict], before: dict | None = None) -> None:
    """Fill each step's `to` with the agent of the next step; the last hands over to nobody.

    `before` is the last step of the run so far, when a follow-up joins a run a tick later."""
    steps = ([before] if before is not None else []) + [r for r in rows if r.get("thought")]
    for a, b in zip(steps, steps[1:]):
        a["thought"]["to"] = b["thought"]["from"]
    if steps:
        steps[-1]["thought"]["to"] = None


def trucks_view(s) -> dict:
    """What a run may change for each truck: its plan time, its risk and how much is left."""
    return {t.id: {"eta": t.eta, "risk": t.risk, "remaining": t.remaining, "needed": t.needed,
                   "margin": s.truck_margin(t)} for t in s.trucks.values()}


def truck_effect(s, before: dict, focus: list[str] | None = None) -> tuple[list[str], str, list[dict]]:
    """Plain sentences on what the run did to the trucks, a level (good, info or warn), and the same
    as data: {"id", "text"} and, where a ready time is named, "eta", "min" (minutes later, negative
    sooner, None for a first plan), "was" (the ready time before the run) and "needed" (pallets ordered).
    The page counts the change from "was" to the ready time it shows, so the two always agree."""
    after = trucks_view(s)
    changed = [tid for tid, a in after.items()
               if before.get(tid) is None or a["eta"] != before[tid]["eta"] or a["needed"] != before[tid]["needed"]]
    pick = [tid for tid in (focus or []) if tid in after]
    pick += [tid for tid in changed if tid not in pick and (after[tid]["remaining"] or before.get(tid, {}).get("remaining"))]
    if not pick:
        pick = [t.id for t in s.trucks_by_priority() if t.remaining][:1]
    lines, level, moves = [], "info", []
    for tid in pick[:2]:
        moves.append({"id": tid})
        a, b = after[tid], before.get(tid) or {}
        t = s.trucks[tid]
        if a["needed"] and not a["remaining"]:
            lines.append(f"{tid} is fully loaded.")
            continue
        if not a["needed"]:
            lines.append(f"{tid} has nothing ordered." if b.get("needed") else f"{tid} has no pallets ordered.")
            continue
        if a["eta"] is None:
            lines.append(f"{tid} waits for a free forklift.")
            level = "warn"
            continue
        at = s.clock.at(a["eta"])
        moves[-1].update(eta=at, min=None if b.get("eta") is None else s.clock.minutes(a["eta"] - b["eta"]),
                         was=None if b.get("eta") is None else s.clock.at(b["eta"]), needed=a["needed"])
        late = s.clock.minutes(a["eta"] - t.departs_tick)
        if b.get("eta") is None:
            line = f"{tid} ready at {at}"
        elif a["eta"] == b["eta"]:
            line = f"{tid} still ready at {at}"
        else:
            d = s.clock.minutes(abs(a["eta"] - b["eta"]))
            if d == 0:
                line = f"{tid} still ready at {at}"
            elif a["eta"] < b["eta"]:
                line, level = f"{tid} now ready at {at}, {d} min sooner", ("good" if level != "warn" else level)
            else:
                line, level = f"{tid} now ready at {at}, {d} min later", "warn"
        if late > 0:
            line += f", {late} min after it should leave"
            level = "warn"
        lines.append(line + ".")
    for m, line in zip(moves, lines):
        m["text"] = line
    return lines, level, moves
