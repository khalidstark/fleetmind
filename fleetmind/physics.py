"""Site physics: every timing, battery and fleet-size number, derived from cited sources.

data/sources.json holds the measured or published values (a forklift data sheet, a warehouse
time study, battery and messaging standards, an industry fleet-sizing rule), each with its
reference. This module turns them into what the simulation and the agents use, by formula, for
a given site. The derivations are written out next to each field so they can be checked.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

SOURCES_FILE = Path(__file__).resolve().parent.parent / "data" / "sources.json"
SQFT_PER_M2 = 10.763910416709722          # exact: 1 ft = 0.3048 m
SECONDS_PER_HOUR = 3600


@lru_cache(maxsize=1)
def sources() -> dict:
    return json.loads(SOURCES_FILE.read_text())


def value(section: str, key: str):
    return sources()[section][key]["value"]


@dataclass(frozen=True)
class Physics:
    cell_m: tuple[float, float]       # size of one grid square, metres (x, y)
    size_m: tuple[float, float]       # inside length and width of the building, metres
    measured: bool                    # False for a hand-drawn site measured at the real site's square
    speed_ms: float                   # mean travel speed
    tick_s: float                     # one simulation step: the time to drive one square
    turn_ticks: int                   # steps for a quarter turn on the spot
    handle_ticks: int                 # steps to pick up, or to put down, one pallet
    handle_sd_ticks: float            # spread of the handling time, steps
    drain_per_tick: float             # battery percent used per working step
    charge_per_tick: float            # battery percent gained per step on the charger
    recharge_at: float                # battery percent at which a forklift must go to charge
    heartbeat_ticks: int              # steps of silence after which a forklift counts as offline
    obstacle_confirm_ticks: int       # steps an empty square must stay blocked to be an obstacle
    traffic_yield_ticks: int          # steps a forklift waits behind another before re-planning
    traffic_force_ticks: int          # steps the forklift with right of way waits before re-planning
    fleet_size: int                   # forklifts the industry rule gives for this floor area
    chargers_needed: int              # chargers so that charging never queues, from the energy balance

    @property
    def blocked_hold_ticks(self) -> int:
        """How long a blocked forklift is expected to stay put: the Monitor re-plans it at the latest
        after traffic_force_ticks, so it will not stand there longer than that."""
        return self.traffic_force_ticks

    @property
    def run_hours(self) -> float:
        """Hours of work between charges: usable energy over consumption."""
        f = sources()["forklift"]
        kwh = f["battery_voltage_v"]["value"] * f["battery_capacity_ah"]["value"] / 1000
        return kwh * value("battery", "max_depth_of_discharge") / f["energy_kwh_per_h"]["value"]


def drawn_cell_m() -> tuple[float, float]:
    return tuple(value("drawn_sites", "cell_m"))


def for_layout(layout: dict) -> Physics:
    """Physics of one site. A site drawn to scale brings its square size and building size; a
    hand-drawn site is measured at the real site's square."""
    return _for(json.dumps({k: layout.get(k) for k in ("scale",)}, sort_keys=True),
                len(layout["grid"][0]), len(layout["grid"]))


@lru_cache(maxsize=64)
def _for(scale_json: str, w: int, h: int) -> Physics:
    sc = json.loads(scale_json).get("scale") or {}
    f, ops, bat, msg = (sources()[k] for k in ("forklift", "operations", "battery", "messaging"))
    v = lambda d, k: d[k]["value"]

    if sc.get("cell_m"):
        cell, measured = tuple(sc["cell_m"]), True
        size = tuple(sc.get("building_m") or ((w - 2) * cell[0], (h - 2) * cell[1]))
    else:
        cell, measured = drawn_cell_m(), False
        size = (round((w - 2) * cell[0]), round((h - 2) * cell[1]))

    # Travel: mean speed of the data sheet's acceleration test (10 m from standstill). Forklifts in
    # the simulation stop at every turn, so this, not the top speed, is the speed of a typical leg.
    speed = v(f, "acceleration_distance_m") / v(f, "acceleration_time_laden_s")
    tick = (cell[0] + cell[1]) / 2 / speed

    # A quarter turn on the spot sweeps a quarter circle of the turning radius at that speed.
    turn = max(1, math.ceil(math.pi / 2 * v(f, "turning_radius_m") / speed / tick))

    # Handling: the time study's fixed time covers one pick and one drop.
    handle_s = v(ops, "handling_fixed_s") / 2
    handle = max(1, round(handle_s / tick))
    handle_sd = v(ops, "handling_noise_sd_s") / math.sqrt(2) / tick   # the trip's spread, split over two actions

    # Battery: VDI-cycle energy use against the battery's energy.
    kwh = v(f, "battery_voltage_v") * v(f, "battery_capacity_ah") / 1000
    drain = 100 * v(f, "energy_kwh_per_h") * tick / SECONDS_PER_HOUR / kwh
    recharge_at = 100 * (1 - v(bat, "max_depth_of_discharge"))
    charge_s = v(bat, "charge_shifts") * v(ops, "shift_hours") * SECONDS_PER_HOUR
    charge = (100 - recharge_at) / (charge_s / tick)

    # Messaging: VDA 5050 requires a state message at the latest every 30 s.
    heartbeat = math.ceil(v(msg, "state_max_interval_s") / tick)

    # Traffic: a square stays busy without a planned stop for at most a U-turn (two quarter turns);
    # after one more step the vehicle in front has had time to clear it.
    obstacle_confirm = 2 * turn
    traffic_yield = 2 * turn + 1
    # The longest planned stop in front of a forklift is a pallet being handled.
    traffic_force = traffic_yield + handle

    # Fleet size: Yale's 80 to 100 forklifts per million sq ft, at the middle of the range.
    lo, hi = value("fleet_sizing", "forklifts_per_million_sqft")
    sqft = size[0] * size[1] * SQFT_PER_M2
    fleet = max(1, round(sqft * (lo + hi) / 2 / 1e6))

    # Chargers: each forklift spends charge/(charge + run) of its time on a charger (Little's law).
    run_h = kwh * v(bat, "max_depth_of_discharge") / v(f, "energy_kwh_per_h")
    share = (charge_s / SECONDS_PER_HOUR) / (charge_s / SECONDS_PER_HOUR + run_h)
    chargers = max(1, math.ceil(fleet * share))

    return Physics(cell, size, measured, speed, tick, turn, handle, handle_sd, drain, charge,
                   recharge_at, heartbeat, obstacle_confirm, traffic_yield, traffic_force, fleet, chargers)


def low_battery(p: Physics, worst_trip_ticks: int) -> float:
    """Battery level at which a forklift is sent to charge: the 80% depth-of-discharge floor, plus
    the energy to finish a pallet (pick, the longest trip, drop) and then reach a charger."""
    reserve = (2 * p.handle_ticks + 2 * worst_trip_ticks) * p.drain_per_tick
    return p.recharge_at + reserve
