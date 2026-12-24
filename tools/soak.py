"""Soak test: random orders and random surprises on every layout. Reports runs that do not finish."""
import asyncio
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))   # runs from anywhere, no PYTHONPATH needed

from fleetmind.simulation import Simulation  # noqa: E402


async def one(layout: str, seed: int, limit: int = 2600) -> tuple[bool, str]:
    rng = random.Random(seed)
    s = Simulation(layout, use_llm=False, delays=True, seed=seed, time_limit_ms=30)
    shelves, trucks, robots = s.world.grid.shelf_names(), list(s.fleet.s.trucks), list(s.world.robots)
    for _ in range(rng.randint(2, 3)):
        demand = s.layout.get("demand")     # on a real site, order from racks as often as they were really picked
        shelf = rng.choices(list(demand), weights=list(demand.values()))[0] if demand else rng.choice(shelves)
        await s.say(f"Move {rng.randint(3, 8)} pallets from shelf {shelf} to {rng.choice(trucks)}")
    need = lambda: sum(t.needed for t in s.fleet.s.trucks.values())
    log = []
    phys = s.fleet.s.phys
    full_charge = int((100 - phys.recharge_at) / phys.charge_per_tick)     # a real charge takes a shift
    last_charge = 0
    for tick in range(2 * limit + full_charge):
        if any(r.status == "charging" for r in s.world.robots.values()):
            last_charge = tick
        if tick >= last_charge + limit:
            break            # a full limit with nobody on a charger and work left: a real jam
        await s.step()
        pos = [r.pos for r in s.world.robots.values()]
        if len(pos) != len(set(pos)):
            return False, f"collision at tick {tick}"
        if tick < 500 and rng.random() < 0.03:
            kind = rng.choice(["block_route", "block_route", "breakdown", "disconnect", "drain", "prio", "obstacle"])
            rid = rng.choice(robots)
            if kind == "prio":
                await s.say(f"prioritize {rng.choice(trucks)}")
            elif kind == "obstacle":
                free = [(x, y) for y in range(s.world.grid.h) for x in range(s.world.grid.w) if s.world.static_free((x, y))]
                s.event("toggle_obstacle", cell=rng.choice(free))
            elif kind == "block_route":
                s.event("block_route")
            else:
                s.event(kind, robot=rid)
            log.append((tick, kind, rid))
        if tick % 60 == 59:  # a technician comes round
            for rid, r in s.world.robots.items():
                if r.broken and rng.random() < 0.7:
                    s.event("repair", robot=rid)
                if r.offline and rng.random() < 0.7:
                    s.event("reconnect", robot=rid)
        if tick == 900:      # the floor is tidied once
            s.event("clear_obstacles")
            for rid, r in s.world.robots.items():
                s.event("repair", robot=rid); s.event("reconnect", robot=rid)
        if s.fleet.s.kpi["delivered"] >= need() and not s.fleet.s.open_tasks():
            return True, f"done at {tick}"
    st = s.fleet.s
    return False, (f"stuck: delivered {st.kpi['delivered']}/{need()} | "
                   + " ".join(f"{r.id[-1]}:{w.status}@{w.pos} key={r.order_key} q={len(r.queue)}"
                              for r, w in zip(st.robots.values(), s.world.robots.values()))
                   + f" | obst={sorted(s.world.obstacles)} known={sorted(st.known_obstacles)} events={log[-6:]}")


LAYOUTS = ("crossdock", "compact", "megahub", "footwear")


async def main():
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 6
    bad = 0
    for layout in LAYOUTS:
        for seed in range(n):
            ok, msg = await one(layout, seed)
            if not ok:
                bad += 1
                print(f"FAIL {layout} seed {seed}: {msg}")
    print(f"{bad} failures out of {len(LAYOUTS) * n} runs")

asyncio.run(main())
