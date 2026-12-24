"""Regression tests for the faults found when the merged build was tested as a whole."""
import asyncio
import json

import pytest

from fleetmind.simulation import Simulation


def run(coro):
    return asyncio.run(coro)


def make(layout="crossdock", **kw):
    return Simulation(layout, use_llm=False, delays=False, time_limit_ms=30, **kw)


def test_auto_resolved_never_exceeds_incidents_when_an_alert_comes_back():
    async def go():
        s = make()
        rid = next(iter(s.world.robots))
        for _ in range(4):                        # inside the cool-down the same alert is reopened
            s.event("breakdown", robot=rid)
            await s.step(2)
            s.event("repair", robot=rid)
            await s.step(2)
            k = s.fleet.s.kpi
            assert k["auto_resolved"] <= k["incidents"]
        assert (k["incidents"], k["auto_resolved"]) == (4, 4)
    run(go())


@pytest.mark.parametrize("how", ["cancel", "undo"])
def test_a_truck_never_shows_more_loaded_than_ordered_after_a_cancel(how):
    async def go():
        s = make()
        st = s.fleet.s
        await s.say("Move 4 pallets from shelf A to Truck 1")
        for _ in range(200):
            await s.step()
            carrying = [r.id for r in st.robots.values() if r.load]
            if carrying:
                break
        s.event("breakdown", robot=carrying[0])   # its pallet goes back to the pool, but stays on its fork
        await s.step(3)
        if how == "cancel":
            await s.say("cancel Truck 1")
            await s.say("yes")
        else:
            await s.say("undo")
        s.event("repair", robot=carrying[0])
        for _ in range(200):
            await s.step()
            assert st.trucks["Truck 1"].loaded <= st.trucks["Truck 1"].needed
        assert not st.open_tasks()
        assert st.trucks["Truck 1"].remaining == 0
    run(go())


def test_a_forklift_that_missed_the_resume_while_offline_drives_again():
    async def go():
        s = make()
        rid = list(s.world.robots)[1]
        await s.say("Move 6 pallets from shelf A to Truck 1")
        await s.step(4)
        await s.say("stop all")
        await s.step(2)
        s.event("disconnect", robot=rid)
        await s.step(5)
        await s.say("resume all")
        await s.step(2)
        s.event("reconnect", robot=rid)
        await s.step(3)
        assert not s.world.robots[rid].paused
        assert s.fleet.s.robots[rid].usable
    run(go())


def test_a_forklift_that_missed_the_stop_while_offline_stops_when_it_is_back():
    async def go():
        s = make()
        rid = list(s.world.robots)[1]
        await s.say("Move 6 pallets from shelf A to Truck 1")
        await s.step(4)
        s.event("disconnect", robot=rid)
        await s.step(5)
        await s.say("stop all")
        await s.step(2)
        s.event("reconnect", robot=rid)
        await s.step(1)
        at = s.world.robots[rid].pos
        await s.step(20)
        assert s.world.robots[rid].paused
        assert s.world.robots[rid].pos == at
    run(go())


class Page:
    """A page's socket. A stalled one never finishes taking a message."""

    def __init__(self, stalled=False):
        self.stalled, self.got, self.closed = stalled, [], False

    async def send_text(self, text):
        if self.stalled:
            await asyncio.Event().wait()
        self.got.append(json.loads(text))

    async def close(self, code=1000):
        self.closed = True


def test_a_page_that_stops_reading_does_not_freeze_the_others(monkeypatch):
    from fleetmind.server import app as server
    monkeypatch.setenv("FLEETMIND_BUS", "memory")
    monkeypatch.setenv("FLEETMIND_LLM", "off")
    monkeypatch.setattr(server, "STALL_S", 0.6)

    async def go():
        rt = server.Runtime()
        good, stuck = Page(), Page(stalled=True)
        for p in (stuck, good):
            rt.clients[p] = {"timeline": 0, "chat": 0, "msg": 0, "init": False}
        rt.act({"type": "control", "action": "speed", "value": 8})
        loop = asyncio.create_task(rt.loop())
        await asyncio.sleep(1.8)
        loop.cancel()
        assert good.got[-1]["fleet"]["tick"] > 10
        ids = [r["id"] for m in good.got for r in m["timeline"]]
        assert ids == sorted(set(ids))            # nothing lost or sent twice
        assert stuck.closed and stuck not in rt.clients and good in rt.clients
    run(go())
