"""Command Agent: plain English in, structured intent out.

Interchangeable brains behind one interface:
  * Muse Spark (Meta Model API) when MODEL_API_KEY is set - handles free phrasing.
  * Claude (Anthropic API) when ANTHROPIC_API_KEY is set.
  * A deterministic rule parser otherwise, and as the fallback when a model call fails -
    so the demo works offline and in tests.
Either way the result is a list of intents the Orchestrator can act on, and the agent asks
for clarification instead of guessing when something essential is missing.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import time
from typing import Literal, Optional

from pydantic import BaseModel

ACTIONS = ("move", "prioritize", "delay", "depart", "hold", "resume", "cancel", "eta", "status",
           "report_obstacle", "clear_obstacle", "charge", "pause_all", "resume_all",
           "confirm", "deny", "help", "thanks", "why", "set_autonomy", "widen", "release", "undo", "handover", "unknown")


class Intent(BaseModel):
    action: Literal[ACTIONS]            # one list for the Claude model and the Muse JSON schema
    truck: Optional[str] = None         # e.g. "Truck 3"
    late_truck: Optional[str] = None    # for prioritize: the truck that can wait
    shelf: Optional[str] = None         # single letter
    shelves: Optional[list[str]] = None # when several shelves are named: the pallets are shared between them
    pallets: Optional[int] = None
    forklifts: Optional[int] = None     # how many forklifts to use, if stated
    urgent: Optional[bool] = None
    robot: Optional[str] = None         # e.g. "Forklift B"
    aisle: Optional[str] = None         # e.g. "Aisle 3"
    delay_minutes: Optional[int] = None
    departs: Optional[str] = None       # when the truck leaves, 24-hour "HH:MM"
    departs_in_minutes: Optional[int] = None   # when it is said as a duration: "leaves in 1.5 hours" = 90
    question: Optional[str] = None      # for unknown: what to ask the supervisor
    rule: Optional[str] = None          # for set_autonomy: deadline | charging | all
    level: Optional[str] = None         # for set_autonomy: suggest | notify | auto
    run: Optional[int] = None           # for why: the decision asked about, if a number is given


class Parsed(BaseModel):
    intents: list[Intent]


NUMBER_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
                "nine": 9, "ten": 10, "eleven": 11, "twelve": 12, "a dozen": 12, "dozen": 12,
                "fifteen": 15, "twenty": 20, "a couple of": 2, "a couple": 2, "both": 2}

SYSTEM = """You are the Command Agent of FleetMind, a system that coordinates self-driving forklifts \
in a warehouse. A supervisor types instructions in plain language. Convert each message into one or \
more structured intents. You never plan routes; you only extract what the supervisor wants.

Actions:
- move: load pallets from a shelf onto a truck. Needs shelf, truck and pallets. forklifts only if stated. \
urgent=true if the supervisor says it is urgent or a rush.
- prioritize: a truck must be loaded first. truck = the one to prioritize. If another truck is said to be \
late or able to wait, put it in late_truck.
- delay: a truck is late and nothing else is prioritized. delay_minutes if stated.
- depart: the supervisor sets the time a truck leaves ("Truck 2 leaves at 4 pm"). truck and departs. \
departs is always 24-hour "HH:MM". If the time is given as a duration from now ("leaves in 1.5 hours", \
"in 90 minutes"), leave departs empty and set departs_in_minutes (90). A move that also states when the \
truck leaves carries departs or departs_in_minutes too. A time limit on the loading itself ("load 100 pallets \
in 5 minutes", "within the hour", "before 14:00") is that same deadline: never drop it, even if it looks impossible.
- hold / resume: stop or continue loading one truck.
- cancel: drop the remaining work for a truck.
- eta: asks when a truck (or everything) will be finished. status: asks what the fleet is doing.
- report_obstacle / clear_obstacle: a person reports an aisle blocked or free again. Set aisle.
- charge: send a named forklift to charge. pause_all / resume_all: stop or restart the whole fleet.
- confirm / deny: the supervisor answers a pending yes/no question.
- help: asks what you can do. thanks: a thank-you or acknowledgement that needs no action.
- why: asks why FleetMind did something ("why?", "why did you do that", "why is Truck 2 late", "why is \
Forklift B waiting"). Set truck or robot when one is named.
- set_autonomy: how much FleetMind may do on its own. rule is deadline (priorities, team sizes), charging, \
or all. level is suggest ("only suggest from now on", "ask me first"), notify ("handle charging yourself", \
"do it and tell me") or auto ("handle it quietly", "don't tell me").
- widen: put more forklifts on a truck ("add a forklift to Truck 3"). forklifts = how many to add (default 1).
- release: give a forklift's queued pallets to the others ("reassign Forklift B's pallets"). Set robot.
- undo: take back the last change FleetMind made.
- handover: the supervisor wants the shift handover page ("prepare the handover", "I'm handing over my shift", \
"end of shift report").
- unknown: you cannot tell what is wanted, or a required field is missing and cannot be inferred. \
Put one short clarifying question in `question`.

Rules: use only shelves, trucks, forklifts and aisles that exist on this site. Write trucks as \
"Truck N", forklifts as "Forklift X", aisles as "Aisle N", shelves as a single capital letter. \
If a move names several shelves ("from shelf E, F and G"), put them all in shelves; the pallets are \
shared between them. If a message splits pallets between trucks ("300 pallets, 150 to Truck 2 and 150 to \
Truck 4"), return one move per truck with its own pallet count; shelves, forklifts and the departure \
("the trucks leave in ...") apply to every one of them. If a move is missing the shelf, truck or pallet count, still return action "move" with the fields you \
have; the system will ask for the rest. A message may contain several intents; return them in order."""


MUSE_URL = "https://api.meta.ai/v1/chat/completions"


def _strict_schema() -> dict:
    """JSON schema for constrained decoding: every field required, absent ones are null."""
    def opt(kind: str) -> dict:
        return {"type": [kind, "null"]}
    props = {"action": {"type": "string", "enum": list(ACTIONS)},
             "truck": opt("string"), "late_truck": opt("string"), "shelf": opt("string"),
             "pallets": opt("integer"), "forklifts": opt("integer"), "urgent": opt("boolean"),
             "robot": opt("string"), "aisle": opt("string"), "delay_minutes": opt("integer"), "departs": opt("string"),
             "shelves": {"type": ["array", "null"], "items": {"type": "string"}}, "departs_in_minutes": opt("integer"),
             "question": opt("string"), "rule": opt("string"), "level": opt("string"), "run": opt("integer")}
    intent = {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}
    return {"type": "object", "properties": {"intents": {"type": "array", "items": intent}},
            "required": ["intents"], "additionalProperties": False}


class CommandAgent:
    def __init__(self, model: str | None = None, use_llm: bool | None = None):
        self.client = None
        self._reply: tuple[str, dict] | None = None
        self.mode = "rules"
        self.last_error: str | None = None
        want = use_llm if use_llm is not None else os.environ.get("FLEETMIND_LLM", "auto") != "off"
        provider = os.environ.get("FLEETMIND_PROVIDER", "auto").lower()
        self._muse_key = (os.environ.get("MODEL_API_KEY") or "").strip()
        has_claude = bool(os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"))
        self.model = model or os.environ.get("FLEETMIND_MODEL") or ""
        if want and self._muse_key and provider in ("auto", "muse"):
            self.mode = "muse"
            self.model = self.model or "muse-spark-1.3"
        elif want and has_claude and provider in ("auto", "claude"):
            try:
                import anthropic
                self.client = anthropic.AsyncAnthropic(timeout=20.0, max_retries=1)
                self.mode = "claude"
                self.model = self.model or "claude-opus-5-5"
            except Exception as e:  # SDK missing or misconfigured
                self.last_error = str(e)

    @property
    def label(self) -> str:
        return {"muse": f"Muse Spark ({self.model})", "claude": f"Claude ({self.model})"}.get(
            self.mode, "rule parser (no API key)")

    async def parse(self, text: str, ctx: dict) -> dict:
        """ctx: shelves, trucks, robots, aisles, pending (dict | None), history (recent chat)."""
        t0 = time.perf_counter()
        source, intents, model = "rules", None, None
        if self.mode != "rules":
            limit = 13 if self.mode == "muse" else 25
            self._reply = None
            try:
                call = self._parse_muse if self.mode == "muse" else self._parse_llm
                intents = await asyncio.wait_for(call(text, ctx), timeout=limit)
                source = self.mode
                if self._reply is not None:
                    # the exact structured reply received (never the key, headers or system prompt)
                    model = {"name": self._reply[0], "ms": round((time.perf_counter() - t0) * 1000),
                             "reply": self._reply[1]}
            except asyncio.TimeoutError:
                self.last_error = f"TimeoutError: no answer within {limit} s"
            except Exception as e:
                self.last_error = f"{type(e).__name__}: {e}"[:200]
        if intents is None:
            intents = parse_rules(text, ctx)
        out = {"intents": intents, "source": source, "ms": round((time.perf_counter() - t0) * 1000),
               "error": self.last_error if source == "rules" and self.mode != "rules" else None}
        if model:
            out["model"] = model
        return out

    @staticmethod
    def _user_message(text: str, ctx: dict) -> str:
        site = (f"Site: shelves {', '.join(ctx['shelves'])}; trucks {', '.join(ctx['trucks'])}; "
                f"forklifts {', '.join(ctx['robots'])}; aisles {', '.join(ctx['aisles'])}.")
        pending = ctx.get("pending")
        if pending:
            site += f"\nPending question to the supervisor: {pending.get('question')!r} about {pending.get('intent')}."
        history = "\n".join(f"{m['role']}: {m['text']}" for m in ctx.get("history", [])[-6:])
        return f"{site}\n\nRecent conversation:\n{history or '(none)'}\n\nSupervisor message: {text}"

    async def _parse_muse(self, text: str, ctx: dict) -> list[dict]:
        """Muse Spark through the Meta Model API (OpenAI-style chat completions, strict JSON schema)."""
        import httpx
        body = {
            "model": self.model,
            "reasoning_effort": os.environ.get("FLEETMIND_REASONING", "minimal"),  # ~2-4 s per sentence
            "max_completion_tokens": 1200,
            "messages": [{"role": "system", "content": SYSTEM},
                         {"role": "user", "content": self._user_message(text, ctx)}],
            "response_format": {"type": "json_schema",
                                "json_schema": {"name": "fleet_intents", "strict": True, "schema": _strict_schema()}},
        }
        async with httpx.AsyncClient(timeout=12.0) as http:
            r = await http.post(MUSE_URL, json=body, headers={"Authorization": f"Bearer {self._muse_key}"})
        if r.status_code != 200:
            detail = ""
            try:
                detail = str((r.json().get("error") or {}).get("message", ""))[:120]
            except Exception:
                pass
            raise RuntimeError(f"Meta Model API returned {r.status_code} {detail}".strip())
        choice = (r.json().get("choices") or [{}])[0]
        content = (choice.get("message") or {}).get("content")
        if choice.get("finish_reason") == "length" or not content:
            raise RuntimeError("Muse returned no usable answer")
        parsed = Parsed.model_validate_json(content)
        self._reply = (str(r.json().get("model") or self.model), json.loads(content))
        return [i.model_dump(exclude_none=True) for i in parsed.intents]

    async def _parse_llm(self, text: str, ctx: dict) -> list[dict]:
        site = (f"Site: shelves {', '.join(ctx['shelves'])}; trucks {', '.join(ctx['trucks'])}; "
                f"forklifts {', '.join(ctx['robots'])}; aisles {', '.join(ctx['aisles'])}.")
        pending = ctx.get("pending")
        if pending:
            site += f"\nPending question to the supervisor: {pending.get('question')!r} about {pending.get('intent')}."
        history = "\n".join(f"{m['role']}: {m['text']}" for m in ctx.get("history", [])[-6:])
        user = f"{site}\n\nRecent conversation:\n{history or '(none)'}\n\nSupervisor message: {text}"
        response = await self.client.beta.messages.parse(
            model=self.model,
            max_tokens=2000,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            system=SYSTEM,
            output_config={"effort": "low"},
            output_format=Parsed,
            messages=[{"role": "user", "content": user}],
        )
        if response.stop_reason == "refusal" or response.parsed_output is None:
            raise RuntimeError(f"no structured output (stop_reason={response.stop_reason})")
        self._reply = (str(getattr(response, "model", None) or self.model), response.parsed_output.model_dump(mode="json"))
        return [i.model_dump(exclude_none=True) for i in response.parsed_output.intents]


# ====================================================================== rule parser
def _norm(text: str) -> str:
    t = " " + text.lower().strip() + " "
    for w, n in sorted(NUMBER_WORDS.items(), key=lambda kv: -len(kv[0])):
        t = re.sub(rf"(?<![a-z]){re.escape(w)}(?![a-z])", str(n), t)
    return t


def _trucks(t: str) -> list[str]:
    return [f"Truck {n}" for n in re.findall(r"\b(?:truck|door|dock)\s*#?\s*(\d+)", t)]


def _shelf(t: str) -> str | None:
    m = (re.search(r"\b(?:shelf|shelves|rack|block|bay)\s+([a-z])\b", t)
         or re.search(r"\bfrom\s+([a-z])\b", t))
    return m.group(1).upper() if m else None


def _robot(t: str) -> str | None:
    m = re.search(r"\b(?:forklift|robot|fl)[\s-]*([a-z])\b", t)
    return f"Forklift {m.group(1).upper()}" if m else None


def _aisle(t: str) -> str | None:
    m = re.search(r"\baisle\s*#?\s*(\d+)", t)
    return f"Aisle {m.group(1)}" if m else None


def _negative(t: str, start: int) -> bool:
    """Is the number starting at `start` written as negative ("-5", "minus 5")? A range ("5-6") is not."""
    pre = t[:start].rstrip()
    if pre.endswith(("-", "\u2212", "\u2013")):
        return len(pre) < 2 or not pre[-2].isdigit()
    return pre.endswith("minus")


def _pallets(t: str) -> int | None:
    m = re.search(r"\b(\d+)\s*(?:more\s+)?(?:pallets?|loads?|units?|boxes|crates|skids?)", t)
    if m:
        return -int(m.group(1)) if _negative(t, m.start(1)) else int(m.group(1))
    if re.search(r"\b(?:a|1)\s+pallet\b", t):
        return 1
    return None


def clock_time(text: str) -> str | None:
    """A time of day as 24-hour "HH:MM": "16:00", "4pm", "4.30 pm", "16h30". None if there is none."""
    for m in re.finditer(r"\b(\d{1,2})(?:[:.h](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?![\d:])", text.lower()):
        h, mins, half = int(m.group(1)), int(m.group(2) or 0), (m.group(3) or "")[:1]
        if (m.group(2) or half) and h < 24 and mins < 60 and not (half and not 1 <= h <= 12):
            if half == "p" and h < 12:
                h += 12
            if half == "a" and h == 12:
                h = 0
            return f"{h:02d}:{mins:02d}"
    return None


def _departure(t: str) -> str | None:
    """The time a truck leaves, when the sentence says so: "leaves at 16:00", "departing 4 pm", "due by 15:30"."""
    m = re.search(r"\b(?:depart\w*|leav\w*|goes|due|deadline|must be (?:gone|out|loaded|ready)|ready)\b([^;]{0,40})", t)
    if m:
        tail = re.sub(r"\b(?:truck|door|dock|shelf|aisle)\s*#?\s*\w+", " ", m.group(1))
        got = clock_time(tail)
        if got:
            return got
        hour = re.search(r"\b(?:at|by)\s+(\d{1,2})\b(?!\s*(?:min|hour|hr|pallet|more|forklift))", tail)
        if hour and int(hour.group(1)) < 24:
            return f"{int(hour.group(1)):02d}:00"   # "leaves at 16"
        return None
    m = re.search(r"\b(?:by|before)\s+(\d{1,2}[:.h]\d{2}\s*(?:am|pm)?|\d{1,2}\s*(?:am|pm))", t)
    return clock_time(m.group(1)) if m else None


def _shelves(t: str) -> list[str] | None:
    """Several shelves named together: "shelf e,f,g,n,k", "shelves A, B and C"."""
    m = re.search(r"\b(?:shelf|shelves|racks?|blocks?|bays?)\s+([a-z](?:\s*(?:,|and|&|/)\s*(?:and\s+)?[a-z]\b)+)", t)
    if not m:
        return None
    out = []
    for ch in re.findall(r"\b[a-z]\b", re.sub(r"\band\b", ",", m.group(1))):
        if ch.upper() not in out:
            out.append(ch.upper())
    return out if len(out) > 1 else None


def _leaves_in(t: str) -> int | None:
    """A departure given as a duration from now, in minutes: "leaves in 1.5 hours", "departing in 90 min"."""
    m = re.search(r"\b(?:leav\w*|depart\w*|goes?|going|due|deadline)\b[^;]{0,24}?\bin\s+"
                  r"(?:(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|min)\b|(half an hour)|(an hour))", t)
    if not m:
        return None
    if m.group(3):
        return 30
    if m.group(4):
        return 60
    n = float(m.group(1))
    return round(n * 60) if m.group(2).startswith("h") else round(n)


def _within(t: str) -> int | None:
    """A time limit on the loading itself, in minutes: "in 5 minutes", "within half an hour". It is the truck's
    deadline too, so it must never be dropped: the orchestrator checks that it can be met."""
    words = "|".join(k for k in NUMBER_WORDS if " " not in k)
    m = re.search(r"\b(?:in|within|under|(?:in )?(?:less|no more) than|at most|max(?:imum)?)\s+(?:the next\s+)?(?:"
                  rf"(\d+(?:\.\d+)?|{words})\s*(hours?|hrs?|h|minutes?|mins?|min)\b|(half an hour)|(an hour)|(a minute))", t)
    if not m:
        return None
    if m.group(3) or m.group(4) or m.group(5):
        return 30 if m.group(3) else 60 if m.group(4) else 1
    n = float(NUMBER_WORDS.get(m.group(1), 0) or m.group(1))
    return max(1, round(n * 60 if m.group(2).startswith("h") else n))


def _split_moves(t: str) -> list[dict] | None:
    """"300 pallets, 150 to truck 2 and 150 to truck 4 ...": one move per truck."""
    parts = re.findall(r"\b(\d+)\s*(?:pallets?\s*)?(?:to|for|onto|on|into)\s+(?:the\s+)?(?:truck|door|dock)\s*#?\s*(\d+)", t)
    if len(parts) < 2 or len({p[1] for p in parts}) < 2:
        return None
    shared = {}
    many, one = _shelves(t), _shelf(t)
    if many:
        shared["shelves"] = many
    elif one:
        shared["shelf"] = one
    for k, v in (("forklifts", _forklift_count(t)), ("departs", _departure(t)), ("departs_in_minutes", _leaves_in(t) or _within(t))):
        if v is not None:
            shared[k] = v
    if _has(t, "urgent", "rush", "asap", "immediately", "right now", "emergency"):
        shared["urgent"] = True
    return [{"action": "move", "pallets": int(n), "truck": f"Truck {tr}", **shared} for n, tr in parts]


def _forklift_count(t: str) -> int | None:
    m = re.search(r"\b(\d+)\s*(?:forklifts?|robots?|vehicles?)", t)
    return int(m.group(1)) if m else None


def _has(t: str, *words: str) -> bool:
    return any(re.search(rf"\b{w}", t) for w in words)


def _clause(t: str, ctx: dict) -> dict | None:
    trucks = _trucks(t)
    truck = trucks[0] if trucks else None
    pallets, shelf, aisle, robot = _pallets(t), _shelf(t), _aisle(t), _robot(t)
    stripped = t.strip(" .!?")
    pending = ctx.get("pending")

    if pending and pending.get("kind") == "confirm":
        if re.fullmatch(r"(yes|y|yep|yeah|confirm|confirmed|do it|go ahead|ok|okay|sure|proceed|go)", stripped):
            return {"action": "confirm"}
        if re.fullmatch(r"(no|n|nope|don'?t|stop|never ?mind|abort|keep it|cancel that)", stripped):
            return {"action": "deny"}

    if re.fullmatch(r"(undo( that| it| the last( change| one)?)?|revert( that| it)?|take (that|it) back|"
                    r"put it back|change it back)", stripped):
        return {"action": "undo"}
    if re.match(r"\s*(why|how come|explain)\b", t) and pallets is None:
        out = {"action": "why"}
        if truck:
            out["truck"] = truck
        elif robot:
            out["robot"] = robot
        m = re.search(r"\b(?:run|decision)\s*#?\s*(\d+)", t)
        if m:
            out["run"] = int(m.group(1))
        return out
    if pallets is None and not (truck or shelf or aisle or robot) and \
            re.search(r"\b(hand(ing)?[\s-]?over|shift[\s-]?(change|report)|end[\s-]of[\s-]shift)\b", t):
        return {"action": "handover"}
    autonomy = _autonomy(t)
    if autonomy:
        return autonomy
    if robot and pallets is None and _has(t, "reassign", "give (?:its|their|\\w+'s) pallets", "take (?:its|the) pallets",
                                          "release", "share out"):
        return {"action": "release", "robot": robot}
    if truck and pallets is None and re.search(r"\b(add|more|extra|another|put|assign|use|bring in)\b[^.;]*\b(forklifts?|robots?|"
                                               r"everyone|everybody|all of them)\b", t) \
            and not _has(t, "charg", "send forklift", "cancel"):
        m = re.search(r"\b(\d+)\s*(?:more\s+|extra\s+)?(?:forklifts?|robots?)", t)
        everyone = _has(t, "everyone", "everybody", "all forklifts", "all the forklifts", "all of them", "every forklift")
        return {"action": "widen", "truck": truck, "forklifts": 99 if everyone else int(m.group(1)) if m else 1}

    if aisle:
        t2 = re.sub(r"\b(keep|stay|steer)\s+clear\b", "avoid", t)
        explicit_clear = _has(t2, "unblock", "not block", "no longer", "reopen", "is clear", "is open", "is free",
                              "cleared", "all clear")
        hazard = _has(re.sub(r"\b(unblock\w*|not blocked|no longer \w+)", "", t2), "block", "close", "shut", "spill",
                      "obstacle", "obstruct", "avoid", "keep out", "can'?t get through", "danger", "hazard")
        soft_clear = _has(t2, "clear", "open", "free", "fixed")
        if hazard and (explicit_clear or soft_clear):
            return {"action": "unknown", "question": f"I want to be sure about {aisle}: is it blocked, or is it clear "
                                                     f"again? Say \"{aisle} is blocked\" or \"{aisle} is clear\".",
                    "choices": [{"label": f"{aisle} is blocked", "text": f"{aisle} is blocked"},
                                {"label": f"{aisle} is clear", "text": f"{aisle} is clear"}]}
        if hazard:
            return {"action": "report_obstacle", "aisle": aisle}
        if explicit_clear or soft_clear:
            return {"action": "clear_obstacle", "aisle": aisle}

    is_question = "?" in t or re.match(r"\s*(when|what|how|where|which|is|are|will|eta|status|show|who)\b", t)
    if is_question and pallets is None:
        if _has(t, "when", "eta", "how long", "ready", "finish", "done", "loaded", "on time", "what time", "make it"):
            return {"action": "eta", **({"truck": truck} if truck else {})}
        if _has(t, "what can you", "help", "what do you"):
            return {"action": "help"}
        return {"action": "status", **({"robot": robot} if robot else {}), **({"truck": truck} if truck else {})}
    if re.fullmatch(r"(status|report|summary|overview|sitrep|update)", stripped):
        return {"action": "status"}
    if re.fullmatch(r"(help|hi|hello|hey|commands)", stripped):
        return {"action": "help"}

    if _has(t, "stop all", "stop every", "pause all", "pause every", "emergency stop", "halt", "freeze", "everybody stop") \
            or re.fullmatch(r"(stop|pause)", stripped):
        return {"action": "pause_all"}
    if _has(t, "resume all", "resume every", "continue all", "start again", "carry on", "unfreeze") \
            or re.fullmatch(r"(resume|continue|go)", stripped):
        return {"action": "resume_all"}
    if _has(t, "charg", "recharge", "battery") and robot:
        return {"action": "charge", "robot": robot}

    if truck and _has(t, "cancel", "scrap", "abort", "drop the order", "forget"):
        return {"action": "cancel", "truck": truck}
    if truck and _has(t, "hold", "pause", "stop loading", "stop truck", "suspend") and pallets is None:
        return {"action": "hold", "truck": truck}
    if truck and _has(t, "resume", "continue", "restart", "unhold", "release") and pallets is None:
        return {"action": "resume", "truck": truck}

    leaves, leaves_in = _departure(t), _leaves_in(t)
    if truck and (leaves or leaves_in) and pallets is None and not is_question:
        return {"action": "depart", "truck": truck,
                **({"departs": leaves} if leaves else {"departs_in_minutes": leaves_in})}

    late_m = re.search(r"\b(?:truck|door|dock)\s*#?\s*(\d+)[^,.;]*?\b(late|delayed|stuck|behind|held up|not here|"
                       r"hasn'?t arrived|running late|can wait|will wait)", t)
    late = f"Truck {late_m.group(1)}" if late_m else None
    prio_words = _has(t, "priorit", "urgent", "first", "rush", "expedite", "asap", "hurry", "focus on",
                      "switch to", "top priority", "most important", "before truck", "ahead of")
    if pallets is None and (prio_words or late):
        pm = re.search(r"(?:priorit\w*|focus on|switch to|rush|expedite|hurry(?: up)?|do|load|finish)\s+"
                       r"(?:the\s+)?(?:truck|door|dock)\s*#?\s*(\d+)", t)
        target = f"Truck {pm.group(1)}" if pm else next((x for x in trucks if x != late), None)
        if prio_words and target and target != late:
            out = {"action": "prioritize", "truck": target}
            if late:
                out["late_truck"] = late
            return out
        if not target and not late and _has(t, "priorit"):
            return {"action": "prioritize"}           # which truck? the orchestrator asks, with buttons
        if late:
            out = {"action": "delay", "truck": late}
            dm = re.search(r"\b(\d+)\s*(?:min|minutes|mins)\b", t)
            if dm:
                out["delay_minutes"] = -int(dm.group(1)) if _negative(t, dm.start(1)) else int(dm.group(1))
            return out

    move_words = _has(t, "move", "load", "bring", "send", "take", "carry", "ship", "deliver", "put", "transfer",
                      "need", "fetch", "get", "pick", "add")
    if (move_words and (pallets is not None or shelf or truck)) or (pallets is not None and (shelf or truck)):
        out = {"action": "move"}
        for k, v in (("pallets", pallets), ("shelf", shelf), ("truck", truck), ("forklifts", _forklift_count(t))):
            if v is not None:
                out[k] = v
        if _has(t, "urgent", "rush", "asap", "immediately", "right now", "emergency"):
            out["urgent"] = True
        if leaves:
            out["departs"] = leaves
        elif leaves_in or _within(t):
            out["departs_in_minutes"] = leaves_in or _within(t)
        many = _shelves(t)
        if many:
            out["shelves"] = many
            out.pop("shelf", None)
        return out

    if not pending and re.fullmatch(r"(thanks?( you)?( a lot| very much)?|thx|great|good( job)?|nice( one)?|perfect|ok|okay|cool)",
                                    stripped):
        return {"action": "thanks"}

    # a short answer to a clarifying question ("shelf B", "4", "truck 2")
    if pending and pending.get("kind") == "clarify":
        got = {k: v for k, v in (("pallets", pallets), ("shelf", shelf), ("truck", truck)) if v is not None}
        if not got:
            m = re.fullmatch(r"(\d+)", stripped)
            if m:
                got = {"pallets": int(m.group(1))}
            elif re.fullmatch(r"[a-z]", stripped):
                got = {"shelf": stripped.upper()}
        if got:
            return {"action": pending["intent"]["action"], **got}
    return None


def _autonomy(t: str) -> dict | None:
    """'only suggest from now on', 'handle charging yourself', 'do deadlines quietly'."""
    suggest = _has(t, "only suggest", "just suggest", "ask me first", "ask first", "ask before", "don'?t act",
                   "do not act", "check with me", "suggest only", "wait for me", "suggestions only")
    quiet = _has(t, "quietly", "silently", "without telling", "don'?t tell me", "do not tell me", "no need to tell",
                 "fully automatic", "on autopilot", "autopilot")
    notify = _has(t, "yourself", "on your own", "handle (?:the )?\\w+ for me", "tell me what you did",
                  "and tell me", "notify me", "act and tell")
    if not (suggest or quiet or notify) or _pallets(t) is not None:
        return None
    if not (suggest or _has(t, "charg", "batter", "deadline", "late", "priorit", "truck", "everything", "all",
                            "autonom", "decision", "move", "it", "that")):
        return None
    rule = ("charging" if _has(t, "charg", "batter") and not _has(t, "deadline", "late", "priorit")
            else "deadline" if _has(t, "deadline", "late", "priorit", "team", "trucks?") and not _has(t, "charg", "batter")
            else "all")
    level = "suggest" if suggest else "auto" if quiet else "notify"
    return {"action": "set_autonomy", "rule": rule, "level": level}


def parse_rules(text: str, ctx: dict) -> list[dict]:
    t = _norm(text)
    split = _split_moves(t)
    if split:
        return split
    clauses = [c for c in re.split(r"(?:;|\.\s| and then | then | also |\n)", t) if c.strip(" .")]
    out = []
    whole = _clause(t, ctx)
    parts = [x for x in (_clause(c, ctx) for c in clauses) if x] if len(clauses) > 1 else []
    if len(parts) < 2 and " and " in t:   # "move 3 from A to truck 1 and 2 from B to truck 2"
        both = [_clause(c, ctx) for c in t.split(" and ")]
        if all(x and x["action"] == "move" and x.get("pallets") for x in both):
            parts = both
    if len(parts) > 1:
        out = parts
    elif whole:
        out = [whole]
    elif parts:
        out = parts
    if not out:
        out = [{"action": "unknown",
                "question": "I did not understand that. Try something like \"Move 6 pallets from shelf A "
                            "to Truck 2\", \"Prioritize Truck 3\" or \"When will Truck 3 be ready?\""}]
    return out
