"""Settings that outlive a warehouse switch and a server restart: the autonomy levels.

Kept as a small JSON file in fleetmind/.local/ (a folder git ignores through its own .gitignore),
or in the folder named by FLEETMIND_LOCAL_DIR. Reading never fails: a missing, empty, damaged or
odd file gives the defaults, and only known families and levels are taken from it. Writing goes
through a temporary file and a rename, so a crash mid-write cannot leave half a file behind.
The simulator used by the tests does not read or write it; the server turns it on.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

FILE = "settings.json"


def default_path() -> Path:
    base = os.environ.get("FLEETMIND_LOCAL_DIR")
    return (Path(base) if base else Path(__file__).resolve().parents[1] / ".local") / FILE


def load(path: Path) -> tuple[dict, str | None]:
    """(settings, problem). problem is a plain sentence when the file could not be used."""
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}, None
    except OSError as e:
        return {}, f"could not read the settings file ({e.__class__.__name__})"
    try:
        data = json.loads(text)
    except ValueError:
        return {}, "the settings file is damaged"
    if not isinstance(data, dict):
        return {}, "the settings file is damaged"
    return data, None


def autonomy_from(data: dict, families, levels) -> dict[str, str]:
    raw = data.get("autonomy")
    if not isinstance(raw, dict):
        return {}
    return {k: v for k, v in raw.items() if k in families and isinstance(v, str) and v in levels}


def save(path: Path, data: dict) -> str | None:
    """Write the settings. Returns a plain sentence on failure, else None."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        ignore = path.parent / ".gitignore"
        if not ignore.exists():
            ignore.write_text("*\n", encoding="utf-8")
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=1, sort_keys=True), encoding="utf-8")
        os.replace(tmp, path)
    except OSError as e:
        return f"could not save the settings ({e.__class__.__name__})"
    return None
