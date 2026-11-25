"""Generate the demo warehouse layout files in layouts/.

The layouts are plain data (see layouts/*.json). This script only exists so the
ASCII grids stay rectangular and consistent; edit the JSON by hand if you prefer.

Grid legend:  '#' wall   '.' aisle (drivable)   'A'-'Z' shelf   '1'-'9' truck dock   'c' charger
"""
from __future__ import annotations

import json
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "layouts"


class Canvas:
    def __init__(self, w: int, h: int):
        self.w, self.h = w, h
        self.g = [["." for _ in range(w)] for _ in range(h)]
        for x in range(w):
            self.g[0][x] = self.g[h - 1][x] = "#"
        for y in range(h):
            self.g[y][0] = self.g[y][w - 1] = "#"

    def rect(self, x0, y0, x1, y1, ch):
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                self.g[y][x] = ch

    def rows(self):
        return ["".join(r) for r in self.g]


def crossdock():
    c = Canvas(26, 15)
    letters = "ABCDEFGHIJ"
    for i in range(5):
        x = 2 + 3 * i
        c.rect(x, 2, x + 1, 5, letters[i])
        c.rect(x, 8, x + 1, 11, letters[5 + i])
    aisles = []
    for i, x in enumerate([1, 4, 7, 10, 13]):
        cells = [[x, y] for y in list(range(2, 6)) + list(range(8, 12))]
        aisles.append({"name": f"Aisle {i + 1}", "cells": cells})
    for y in (2, 3, 4):
        c.g[y][24] = "c"
    c.rect(3, 14, 4, 14, "1")
    c.rect(10, 14, 11, 14, "2")
    c.rect(17, 14, 18, 14, "3")
    return {
        "id": "crossdock",
        "name": "Cross-Dock Central",
        "description": "Ten shelf blocks, five narrow aisles, three truck doors on the south wall.",
        "grid": c.rows(),
        "aisles": aisles,
        "trucks": [
            {"id": "Truck 1", "dock": "1", "departs": "14:40"},
            {"id": "Truck 2", "dock": "2", "departs": "14:00"},
            {"id": "Truck 3", "dock": "3", "departs": "15:00"},
        ],
        "forklifts": [
            {"id": "forkliftA", "name": "Forklift A", "pos": [20, 2], "battery": 94},
            {"id": "forkliftB", "name": "Forklift B", "pos": [20, 6], "battery": 81},
            {"id": "forkliftC", "name": "Forklift C", "pos": [22, 9], "battery": 67},
        ],
        "scenario": {
            "clock": "13:30",
            "commands": [
                "Move 6 pallets from shelf A to Truck 2 with 2 forklifts",
                "Load 4 pallets from shelf H onto Truck 3",
                "Truck 2 is late, prioritize Truck 3",
                "When will Truck 3 be ready?",
            ],
        },
    }


def compact():
    c = Canvas(19, 12)
    names = iter("ABCDEF")
    for y in (2, 5, 8):
        c.rect(2, y, 6, y + 1, next(names))
        c.rect(8, y, 12, y + 1, next(names))
    aisles = []
    for i, y in enumerate([1, 4, 7, 10]):
        aisles.append({"name": f"Aisle {i + 1}", "cells": [[x, y] for x in range(2, 13)]})
    c.g[1][17] = "c"
    c.g[10][17] = "c"
    c.rect(18, 3, 18, 4, "1")
    c.rect(18, 7, 18, 8, "2")
    return {
        "id": "compact",
        "name": "Compact Depot",
        "description": "A small site with horizontal racking and two doors on the east wall.",
        "grid": c.rows(),
        "aisles": aisles,
        "trucks": [
            {"id": "Truck 1", "dock": "1", "departs": "14:10"},
            {"id": "Truck 2", "dock": "2", "departs": "14:30"},
        ],
        "forklifts": [
            {"id": "forkliftA", "name": "Forklift A", "pos": [15, 1], "battery": 90},
            {"id": "forkliftB", "name": "Forklift B", "pos": [15, 10], "battery": 74},
        ],
        "scenario": {
            "clock": "13:30",
            "commands": [
                "Move 5 pallets from shelf C to Truck 1",
                "Load 3 pallets from shelf F onto Truck 2",
                "Prioritize Truck 2",
            ],
        },
    }


def megahub():
    c = Canvas(36, 19)
    letters = "ABCDEFGHIJKLMNOP"
    for i in range(8):
        x = 2 + 3 * i
        c.rect(x, 2, x + 1, 7, letters[i])
        c.rect(x, 10, x + 1, 15, letters[8 + i])
    aisles = []
    for i, x in enumerate([1, 4, 7, 10, 13, 16, 19, 22]):
        cells = [[x, y] for y in list(range(2, 8)) + list(range(10, 16))]
        aisles.append({"name": f"Aisle {i + 1}", "cells": cells})
    for y in (2, 3, 4, 5):
        c.g[y][34] = "c"
    for n, x in enumerate([3, 11, 19, 27]):
        c.rect(x, 18, x + 1, 18, str(n + 1))
    fl = [("A", [28, 2], 96), ("B", [30, 2], 88), ("C", [28, 5], 79),
          ("D", [30, 5], 71), ("E", [28, 11], 64), ("F", [30, 11], 92)]
    return {
        "id": "megahub",
        "name": "Mega Hub",
        "description": "Sixteen shelf blocks, eight narrow aisles, four doors and six forklifts.",
        "grid": c.rows(),
        "aisles": aisles,
        "trucks": [
            {"id": "Truck 1", "dock": "1", "departs": "14:20"},
            {"id": "Truck 2", "dock": "2", "departs": "14:00"},
            {"id": "Truck 3", "dock": "3", "departs": "14:45"},
            {"id": "Truck 4", "dock": "4", "departs": "15:10"},
        ],
        "forklifts": [
            {"id": f"forklift{s}", "name": f"Forklift {s}", "pos": p, "battery": b} for s, p, b in fl
        ],
        "scenario": {
            "clock": "13:30",
            "commands": [
                "Move 12 pallets from shelf B to Truck 2",
                "Load 8 pallets from shelf K onto Truck 3 with 2 forklifts",
                "Move 8 pallets from shelf O to Truck 4",
                "Truck 2 is late, prioritize Truck 4",
            ],
        },
    }


def main():
    OUT.mkdir(exist_ok=True)
    for build in (crossdock, compact, megahub):
        data = build()
        widths = {len(r) for r in data["grid"]}
        assert len(widths) == 1, f"{data['id']} grid is not rectangular"
        (OUT / f"{data['id']}.json").write_text(json.dumps(data, indent=1) + "\n")
        print(data["id"])
        print("\n".join(data["grid"]))


if __name__ == "__main__":
    main()
