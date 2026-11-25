"""Real MQTT round trip. Skipped when no broker is listening on localhost:1883."""
import asyncio
import time
import uuid

import pytest

from fleetmind.bus.base import MqttBus, broker_reachable
from fleetmind.simulation import Simulation

pytestmark = pytest.mark.skipif(not broker_reachable(), reason="no MQTT broker on :1883")


def test_each_message_is_delivered_once_despite_overlapping_patterns():
    tag = uuid.uuid4().hex[:6]
    a, b = MqttBus(f"t-a-{tag}"), MqttBus(f"t-b-{tag}")
    got = []
    b.subscribe(f"t{tag}/+/state", lambda t, m: got.append(m))
    b.subscribe(f"t{tag}/#", lambda t, m: got.append(m))
    time.sleep(0.3)
    a.publish(f"t{tag}/r1/state", {"n": 1})
    time.sleep(0.4)
    b.pump()
    a.close(); b.close()
    assert len(got) == 2  # once per matching handler, not once per broker subscription


def test_job_completes_over_real_mqtt():
    async def go():
        tag = uuid.uuid4().hex[:6]
        buses = (MqttBus(f"robots-{tag}"), MqttBus(f"core-{tag}"), "mqtt test")
        s = Simulation("compact", use_llm=False, delays=False, time_limit_ms=40, namespace=f"test{tag}", buses=buses)
        await asyncio.sleep(0.3)
        await s.settle()
        await s.fleet.handle_command("Move 2 pallets from shelf B to Truck 1")
        for _ in range(400):
            s.world.step()
            await asyncio.sleep(0.01)   # let the broker deliver
            await s.settle()
            await asyncio.sleep(0.005)
            await s.settle()
            if s.fleet.s.trucks["Truck 1"].loaded == 2:
                break
        for b in buses[:2]:
            b.close()
        assert s.fleet.s.trucks["Truck 1"].loaded == 2
        assert s.fleet.s.kpi["delivered"] == 2
    asyncio.run(go())
