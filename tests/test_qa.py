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
