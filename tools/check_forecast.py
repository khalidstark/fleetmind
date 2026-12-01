"""Compare the forecast shown as "ready by" with the real finish time in the simulation.

    PYTHONPATH=. python tools/check_forecast.py [layout]
"""
import asyncio, sys, time
sys.path.insert(0, "tests")
LAYOUT = sys.argv[1] if len(sys.argv) > 1 else "footwear"
from test_scenarios import sim
ORDERS = {
 "60 from I, 1 truck": ["Move 60 pallets from shelf I to Truck 2, leaving in 6 hours"],
 "100 from I, 1 truck": ["Move 100 pallets from shelf I to Truck 2, leaving in 6 hours"],
 "120 from 5 shelves, 1 truck": ["Move 120 pallets from shelf e,f,g,n,k to Truck 2, leaving in 6 hours"],
 "150+150 from 5 shelves, 2 trucks": ["move 300 pallets, 150 to truck 2 and 150 to truck 4, from shelf e,f,g,n,k, the trucks leave in 6 hours"],
 "60 B->T1 and 60 N->T3": ["Move 60 pallets from shelf B to Truck 1, leaving in 6 hours", "Move 60 pallets from shelf N to Truck 3, leaving in 6 hours"],
 "40 from A with 3 forklifts": ["Move 40 pallets from shelf A to Truck 1 with 3 forklifts, leaving in 6 hours"],

 "200 from Q, 1 truck": ["Move 200 pallets from shelf Q to Truck 4, leaving in 9 hours"],
 "80 from A,R to truck 1": ["Move 80 pallets from shelf a,r to Truck 1, leaving in 9 hours"],
 "4 trucks, 50 each, 8 shelves": ["move 200 pallets, 50 to truck 1 and 50 to truck 2 and 50 to truck 3 and 50 to truck 4, from shelf b,d,f,h,j,l,n,p, the trucks leave in 9 hours"],
 "30 from M with 2 forklifts": ["Move 30 pallets from shelf M to Truck 3 with 2 forklifts, leaving in 9 hours"],
 "90 from H,I,J, 1 truck": ["Move 90 pallets from shelf h,i,j to Truck 2, leaving in 9 hours"],
} if LAYOUT == "footwear" else {
 "40 from A, 1 truck": ["Move 40 pallets from shelf A to Truck 1, leaving in 9 hours"],
 "60 from C,K to truck 2": ["Move 60 pallets from shelf c,k to Truck 2, leaving in 9 hours"],
}
async def run(cmds):
    s = sim(LAYOUT, delays=True); f = s.fleet.s
    for c in cmds: await s.say(c)
    await s.step()
    need = sum(t.needed for t in f.trucks.values())
    guess = max((t.eta or 0) for t in f.trucks.values() if t.needed)       # what the screen shows as "ready by"
    t0 = time.perf_counter()
    for i in range(12000):
        await s.step()
        if f.kpi["delivered"] == need: break
    return guess, f.tick, f.phys.tick_s, f.kpi["delivered"] == need, time.perf_counter() - t0
async def main():
    print(f"{'order':34s} {'guessed':>8s} {'real':>8s}  gap")
    for name, cmds in ORDERS.items():
        g, real, ts, ok, sec = await run(cmds)
        print(f"{name:34s} {g*ts/60:6.0f} m {real*ts/60:6.0f} m  real is {real/g:.2f}x the guess{'' if ok else '  (NOT FINISHED)'}   [{sec:.0f}s]", flush=True)
asyncio.run(main())
