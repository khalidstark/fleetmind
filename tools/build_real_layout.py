"""Build layouts/footwear.json from a real warehouse survey.

Source: "Order Picking Dataset from a Warehouse of a Footwear Manufacturing Company"
(Mendeley Data, doi:10.17632/pf2w725pw3.1, CC BY 4.0). It was exported from the company's
warehouse management system and holds the coordinates of 2,292 storage positions, the
navigation points of every aisle, and about 215,000 pick lines from 2023.

What is real here: where every rack row and aisle is, the two-block shape of the building, and
how often each rack was picked from. What we add: truck doors, chargers and forklifts, which the
dataset does not describe. They go in the open floor the real drawing leaves empty.

    python tools/build_real_layout.py            # rebuild the layout from data/footwear/
    python tools/build_real_layout.py --profile  # also rebuild pick_profile.json from the raw pick file
                                                 # (downloads Picking_Wave.csv, 9.7 MB, if missing)

Units: the dataset calls its coordinates metres, but adjacent positions are 16 apart and the site
spans 666 x 1,500, so we read them as decimetres (a 67 m x 150 m building). One grid square is
then one third of a rack-to-rack pitch along the building (3.0 m) and half a rack bay across it (2.5 m).
"""
from __future__ import annotations

import csv
import json
import re
import sys
import urllib.request
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "footwear"
OUT = ROOT / "layouts" / "footwear.json"
RAW_PICKS = DATA / "raw" / "Picking_Wave.csv"
PICKS_URL = ("https://data.mendeley.com/public-files/datasets/pf2w725pw3/files/"
             "dff20565-5df8-4b77-ad9d-8b034069bcca/file_downloaded")

CENTRE_X = 403          # the central cross aisle; the few end-cap positions on it are left out
WIDE_AISLE_Y = 631      # the main cross aisle between the two rack blocks, twice as wide as the others
BAY = 50                # one rack bay (three positions and an upright) in dataset units
SOURCE = {
    "title": "Order Picking Dataset from a Warehouse of a Footwear Manufacturing Company",
    "doi": "10.17632/pf2w725pw3.1",
    "url": "https://data.mendeley.com/datasets/pf2w725pw3/1",
    "licence": "CC BY 4.0",
    "changes": "Rack rows and aisles are snapped to a grid; truck doors, chargers and forklifts are added.",
}


def read_locations() -> dict[str, tuple[int, int, int]]:
    with open(DATA / "Storage_Location.csv") as f:
        return {r["originalLocation"].strip(): (int(r["x"]), int(r["y"]), int(r["z"])) for r in csv.DictReader(f)}


def read_aisle_ys() -> list[int]:
    """The y of every aisle, from the navigation points along the left cross aisle (labels LC-01...)."""
    text = (DATA / "Support_Points_Navigation.csv").read_text()
    ys = {int(float(y)) for _, y, label in re.findall(r"\(([-\d.]+), ([-\d.]+), [\d.]+\);(\w+)-\d+", text)
          if label == "LC"}
    return sorted(ys)


def build_profile() -> None:
    """Condense the raw pick file into picks per location and a sample of real picking waves."""
    if not RAW_PICKS.exists():
        RAW_PICKS.parent.mkdir(parents=True, exist_ok=True)
        req = urllib.request.Request(PICKS_URL, headers={"User-Agent": "Mozilla/5.0"})
        RAW_PICKS.write_bytes(urllib.request.urlopen(req, timeout=120).read())
    known = read_locations()
    picks: Counter[str] = Counter()
    waves: dict[str, list[str]] = defaultdict(list)
    lines = 0
    with open(RAW_PICKS, encoding="utf-8-sig") as f:
        for r in csv.DictReader(f, delimiter=";"):
            lines += 1
            loc = r["locations"].strip()
            if loc not in known:
                continue
            picks[loc] += 1
            if not waves[r["waveNumber"]] or waves[r["waveNumber"]][-1] != loc:
                waves[r["waveNumber"]].append(loc)
    ordered = [w for _, w in sorted(waves.items(), key=lambda kv: int(kv[0])) if len(w) >= 4]
    sample = ordered[:: max(1, len(ordered) // 400)][:400]
    profile = {"source": SOURCE["doi"], "pick_lines": lines, "pick_lines_located": sum(picks.values()),
               "waves": len(waves), "picks": dict(sorted(picks.items())), "wave_sample": sample}
    (DATA / "pick_profile.json").write_text(json.dumps(profile, separators=(",", ":")) + "\n")
    print(f"pick_profile.json: {lines:,} pick lines, {len(picks):,} locations used, {len(sample)} sample waves")


def build() -> dict:
    locs = read_locations()
    profile = json.loads((DATA / "pick_profile.json").read_text())
    aisle_ys = read_aisle_ys()
    rack_ys = sorted({y for _, y, _ in locs.values()})

    # ---- columns run along the building (dataset y), rows across it (dataset x)
    col_of: dict[int, int] = {}
    aisle_cols: dict[int, list[int]] = {}
    col = 1
    for y in sorted(set(aisle_ys) | set(rack_ys)):
        if y in aisle_ys:
            aisle_cols[y] = [col, col + 1] if y == WIDE_AISLE_Y else [col]
            col += len(aisle_cols[y])
        else:
            col_of[y] = col
            col += 1
    w = col + 1

    left_x = sorted({x for x, _, _ in locs.values() if x < CENTRE_X})
    right_x = sorted({x for x, _, _ in locs.values() if x > CENTRE_X})
    left_rows = 2 * round((left_x[-1] - left_x[0] + 18) / BAY)
    right_rows = 2 * round((right_x[-1] - right_x[0] + 18) / BAY)
    top = 3                                   # row 0 wall, rows 1-2 the left cross aisle
    centre = top + left_rows                  # two rows of central cross aisle
    right_top = centre + 2
    right_end = right_top + right_rows        # then two rows of right cross aisle and the wall
    h = right_end + 3

    def row_of(x: int) -> int:
        if x < CENTRE_X:
            return top + min(left_rows - 1, (x - left_x[0]) * 2 // BAY)
        return right_top + min(right_rows - 1, (x - right_x[0]) * 2 // BAY)

    g = [["." for _ in range(w)] for _ in range(h)]
    for x in range(w):
        g[0][x] = g[h - 1][x] = "#"
    for y in range(h):
        g[y][0] = g[y][w - 1] = "#"

    letters: dict[tuple[int, int], Counter] = defaultdict(Counter)
    racks: dict[tuple[int, int], dict] = {}
    where: dict[str, list[int]] = {}          # storage position -> grid square, kept for the solver benchmark
    for name, (x, y, z) in locs.items():
        if x == CENTRE_X:
            continue
        cell = (col_of[y], row_of(x))
        where[name] = list(cell)
        letters[cell][name.split("-")[0]] += 1
        r = racks.setdefault(cell, {"bay": name.rsplit("-", 1)[0], "positions": 0, "levels": 0, "picks": 0})
        r["positions"] += 1
        r["levels"] = max(r["levels"], z)
        r["picks"] += profile["picks"].get(name, 0)
    for (cx, cy), cnt in letters.items():
        g[cy][cx] = cnt.most_common(1)[0][0]

    # ---- named aisles: the narrow ones between rack rows, numbered along the building
    aisles = []
    for y in aisle_ys:
        if y == WIDE_AISLE_Y:
            continue
        cx = aisle_cols[y][0]
        cells = [[cx, r] for r in range(top, right_end)
                 if any(g[r][n] not in ".#" for n in (cx - 1, cx + 1) if 0 < n < w - 1)]
        aisles.append({"name": f"Aisle {len(aisles) + 1}", "cells": cells})

    # ---- what the dataset does not have: doors, chargers, forklifts, in the open floor of the drawing
    wide = aisle_cols[WIDE_AISLE_Y][0]
    docks = []
    for n, cx in enumerate(range(3, wide - 3, max(4, (wide - 4) // 4))):
        if n == 4:
            break
        g[h - 1][cx] = g[h - 1][cx + 1] = str(n + 1)
        docks.append(cx)
    for r in range(right_top + 1, right_top + 7):
        g[r][1] = "c"
    park = [(3 + 2 * (i % 3), right_top + 1 + 3 * (i // 3)) for i in range(6)]
    staging = [1, right_top, wide - 1, h - 2]

    (DATA / "location_cells.json").write_text(json.dumps(where, separators=(",", ":")) + "\n")

    demand = Counter()
    for (cx, cy), r in racks.items():
        demand[g[cy][cx]] += r["picks"]
    total = sum(demand.values()) or 1
    busiest = [s for s, _ in demand.most_common(4)]
    grid = ["".join(r) for r in g]
    return {
        "id": "footwear",
        "name": "Footwear DC (real site)",
        "description": ("Rack rows and aisles surveyed in a real footwear manufacturer's warehouse: "
                        f"{len(locs):,} storage positions, {len(aisles)} aisles. Doors and forklifts are ours."),
        "source": SOURCE,
        "scale": {"cell_m": [3.0, 2.5], "building_m": [round((w - 2) * 3.0), round((h - 2) * 2.5)],
                  "rack_levels": max(r["levels"] for r in racks.values())},
        "seconds_per_tick": 2,
        "grid": grid,
        "aisles": aisles,
        "staging": staging,
        "racks": {f"{cx},{cy}": r for (cx, cy), r in sorted(racks.items())},
        "demand": {s: round(100 * n / total, 1) for s, n in sorted(demand.items())},
        "trucks": [
            {"id": "Truck 1", "dock": "1", "departs": "14:05"},
            {"id": "Truck 2", "dock": "2", "departs": "13:50"},
            {"id": "Truck 3", "dock": "3", "departs": "14:15"},
            {"id": "Truck 4", "dock": "4", "departs": "14:30"},
        ][: len(docks)],
        "forklifts": [{"id": f"forklift{s}", "name": f"Forklift {s}", "pos": list(p), "battery": b}
                      for s, p, b in zip("ABCDEF", park, (96, 88, 79, 71, 64, 92))],
        "scenario": {
            "clock": "13:30",
            "commands": [
                f"Move 8 pallets from shelf {busiest[0]} to Truck 2 with 3 forklifts",
                f"Load 6 pallets from shelf {busiest[1]} onto Truck 3",
                f"Move 6 pallets from shelf {busiest[2]} to Truck 4",
                "Truck 2 is late, prioritize Truck 4",
            ],
        },
    }


def main():
    if "--profile" in sys.argv or not (DATA / "pick_profile.json").exists():
        build_profile()
    data = build()
    assert len({len(r) for r in data["grid"]}) == 1, "grid is not rectangular"
    OUT.write_text(json.dumps(data, indent=1) + "\n")
    print(f"{data['id']}: {len(data['grid'][0])} x {len(data['grid'])} squares, {len(data['racks'])} rack squares")
    print("\n".join(data["grid"]))
    print("demand %:", data["demand"])


if __name__ == "__main__":
    main()
