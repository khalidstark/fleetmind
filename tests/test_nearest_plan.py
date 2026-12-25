"""An order that cannot be met: FleetMind says so, offers the nearest plan that works, and does nothing
until the supervisor agrees."""
import asyncio

import pytest

from fleetmind.agents.command import parse_rules
from fleetmind.simulation import Simulation

ASK = "Load 100 pallets from shelf I onto Truck 2 in 5 minutes"


def make(layout="crossdock"):
    return Simulation(layout, use_llm=False, delays=False, time_limit_ms=30)


def choices(s):
    return s.fleet.s.chat[-1]["meta"]["choices"]


CTX = {"shelves": list("ABCDEFGHIJ"), "trucks": ["Truck 1", "Truck 2", "Truck 3"], "robots": ["Forklift A"], "aisles": [],
       "pending": None, "history": []}


@pytest.mark.parametrize("text,minutes", [
    ("Load 100 pallets from shelf A onto Truck 1 in 5 minutes", 5),
    ("In 5 minutes load 100 pallets from shelf A onto Truck 1", 5),
    ("Load 100 pallets from shelf A onto Truck 1, within half an hour", 30),
    ("Load 100 pallets from shelf A onto Truck 1 in less than ten minutes", 10),
    ("Load 100 pallets from shelf A onto Truck 1 within 2 hours", 120)])
def test_a_time_limit_on_the_loading_is_never_dropped(text, minutes):
    got = parse_rules(text, CTX)
    assert len(got) == 1 and got[0]["pallets"] == 100 and got[0]["departs_in_minutes"] == minutes, got


def test_an_impossible_order_is_refused_with_a_plan_and_nothing_changes_before_the_answer():
    async def go():
        s = make()
        f = s.fleet.s
        t = f.trucks["Truck 2"]
        before = (t.departs, t.departs_tick, t.rank, t.needed, len(f.jobs), len(f.tasks))
        await s.say(ASK)
        m = f.chat[-1]
        assert m["text"].startswith("I can't load 100 pallets") and "Nearest plan that works" in m["text"]
        assert m["text"].endswith("Go ahead? (yes / no)") and m["kind"] == "confirm"
        assert [c["text"] for c in choices(s)][0] == "yes" and choices(s)[-1]["text"] == "no"
        assert (t.departs, t.departs_tick, t.rank, t.needed, len(f.jobs), len(f.tasks)) == before
        await s.say("no")
        assert (t.departs, t.departs_tick, t.rank, t.needed, len(f.jobs), len(f.tasks)) == before
    asyncio.run(go())


@pytest.mark.parametrize("layout,text,truck", [
    ("crossdock", "Load 20 pallets from shelf A onto Truck 1 in 5 minutes", "Truck 1"),
    ("footwear", "Load 40 pallets from shelf I onto Truck 2 in 5 minutes", "Truck 2")])
def test_the_plan_offered_is_kept_on_the_floor(layout, text, truck):
    async def go():
        s = make(layout)
        f = s.fleet.s
        t = f.trucks[truck]
        await s.say(text)
        offered = choices(s)[0]["label"].rsplit(" ", 1)[-1]
        await s.say("yes")
        assert t.departs == offered and t.eta <= t.departs_tick
        while t.remaining:
            await s.step()
            assert f.tick <= t.departs_tick, "the truck left before it was loaded"
    asyncio.run(go())


def test_the_smaller_order_that_fits_is_on_time_too():
    async def go():
        s = make()
        f = s.fleet.s
        await s.say(ASK)
        fewer = choices(s)[1]
        assert fewer["label"].startswith("Only ")
        await s.say(fewer["text"])
        t = f.trucks["Truck 2"]
        assert s.fleet.pending is None and 0 < t.needed < 100 and t.departs == "13:35"
        while t.remaining:
            await s.step()
            assert f.tick <= t.departs_tick
    asyncio.run(go())


def test_two_impossible_orders_in_one_message_share_the_forklifts():
    async def go():
        s = make()
        f = s.fleet.s
        await s.say("move 60 pallets, 30 to truck 2 and 30 to truck 1, from shelf a, within 5 minutes")
        assert [c["text"] for c in choices(s)] == ["yes", "no"]
        await s.say("yes")
        for t in (f.trucks["Truck 1"], f.trucks["Truck 2"]):
            assert t.needed == 30 and t.eta <= t.departs_tick, (t.id, t.eta, t.departs_tick)
    asyncio.run(go())


def test_a_late_yes_moves_the_time_instead_of_breaking_the_promise():
    async def go():
        s = make()
        f = s.fleet.s
        t = f.trucks["Truck 1"]
        await s.say("Load 20 pallets from shelf A onto Truck 1 in 5 minutes")
        old = choices(s)[0]["label"].rsplit(" ", 1)[-1]
        await s.step(round(12 * 60 / f.phys.tick_s))
        await s.say("yes")
        assert t.departs > old and t.eta <= t.departs_tick
    asyncio.run(go())


def test_with_no_forklift_working_it_says_so_and_offers_to_wait():
    async def go():
        s = make()
        f = s.fleet.s
        for r in s.world.robots:
            s.event("breakdown", robot=r)
        await s.step(3)
        await s.say(ASK)
        assert "are broken" in f.chat[-1]["text"] and not f.jobs
        await s.say("yes")
        assert f.trucks["Truck 2"].needed == 100
    asyncio.run(go())


def test_an_order_that_can_be_met_is_not_questioned():
    async def go():
        s = make()
        await s.say("Load 6 pallets from shelf A onto Truck 1 within 30 minutes")
        assert s.fleet.pending is None and s.fleet.s.trucks["Truck 1"].needed == 6
    asyncio.run(go())
