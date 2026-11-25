"""Message bus: the only link between robots and FleetMind.

Two backends with identical behaviour:
  * MqttBus   - real MQTT through a broker (Mosquitto), via paho-mqtt.
  * MemoryBus - in-process fallback so the demo runs with no broker.

Messages are queued on arrival and delivered when the owner calls pump(), so all
handlers run on the caller's thread regardless of backend.
"""
from __future__ import annotations

import json
import queue
import socket
import threading
from collections import defaultdict
from typing import Callable

Handler = Callable[[str, dict], None]


def topic_matches(pattern: str, topic: str) -> bool:
    p, t = pattern.split("/"), topic.split("/")
    for i, part in enumerate(p):
        if part == "#":
            return True
        if i >= len(t):
            return False
        if part != "+" and part != t[i]:
            return False
    return len(p) == len(t)


class MessageBus:
    kind = "base"

    def __init__(self):
        self._subs: list[tuple[str, Handler]] = []
        self._inbox: queue.Queue = queue.Queue()
        self.published = 0
        self.received = 0

    def subscribe(self, pattern: str, handler: Handler) -> None:
        self._subs.append((pattern, handler))
        self._on_subscribe(pattern)

    def _on_subscribe(self, pattern: str) -> None:  # backend hook
        pass

    def publish(self, topic: str, payload: dict) -> None:
        raise NotImplementedError

    def pump(self, limit: int = 2000) -> int:
        """Deliver queued messages to handlers. Returns how many were delivered."""
        n = 0
        while n < limit:
            try:
                topic, payload = self._inbox.get_nowait()
            except queue.Empty:
                break
            n += 1
            self.received += 1
            for pattern, handler in list(self._subs):
                if topic_matches(pattern, topic):
                    handler(topic, payload)
        return n

    def close(self) -> None:
        pass


class _MemoryHub:
    def __init__(self):
        self.endpoints: list["MemoryBus"] = []


class MemoryBus(MessageBus):
    """In-process bus. Endpoints created from the same hub see each other's messages."""

    kind = "memory"

    def __init__(self, hub: _MemoryHub | None = None):
        super().__init__()
        self.hub = hub or _MemoryHub()
        self.hub.endpoints.append(self)

    def peer(self) -> "MemoryBus":
        return MemoryBus(self.hub)

    def publish(self, topic: str, payload: dict) -> None:
        self.published += 1
        data = json.dumps(payload)  # serialise exactly as MQTT would
        for ep in self.hub.endpoints:
            if any(topic_matches(p, topic) for p, _ in ep._subs):
                ep._inbox.put((topic, json.loads(data)))

    def close(self) -> None:
        if self in self.hub.endpoints:
            self.hub.endpoints.remove(self)


class MqttBus(MessageBus):
    kind = "mqtt"

    def __init__(self, client_id: str, host: str = "127.0.0.1", port: int = 1883):
        super().__init__()
        import paho.mqtt.client as mqtt

        self.host, self.port = host, port
        self._roots: set[str] = set()
        self._connected = threading.Event()
        self._client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=client_id, clean_session=True)
        self._client.on_connect = self._on_connect
        self._client.on_message = self._on_message
        self._client.connect(host, port, keepalive=30)
        self._client.loop_start()
        if not self._connected.wait(3.0):
            self._client.loop_stop()
            raise ConnectionError(f"MQTT broker at {host}:{port} did not accept the connection")

    def _on_connect(self, client, userdata, flags, reason_code, properties=None):
        for root in self._roots:
            client.subscribe(root, qos=0)
        self._connected.set()

    def _on_message(self, client, userdata, msg):
        try:
            self._inbox.put((msg.topic, json.loads(msg.payload.decode())))
        except (ValueError, UnicodeDecodeError):
            pass

    def _on_subscribe(self, pattern: str) -> None:
        # One broker subscription per namespace; handlers are matched locally. Overlapping broker
        # subscriptions would make the broker deliver the same message more than once.
        root = pattern.split("/")[0] + "/#"
        if root not in self._roots:
            self._roots.add(root)
            self._client.subscribe(root, qos=0)

    def publish(self, topic: str, payload: dict) -> None:
        self.published += 1
        self._client.publish(topic, json.dumps(payload), qos=0)

    def close(self) -> None:
        self._client.loop_stop()
        self._client.disconnect()


def broker_reachable(host: str = "127.0.0.1", port: int = 1883) -> bool:
    try:
        with socket.create_connection((host, port), timeout=0.4):
            return True
    except OSError:
        return False


def create_bus_pair(prefer_mqtt: bool = True, host: str = "127.0.0.1", port: int = 1883,
                    tag: str = "") -> tuple[MessageBus, MessageBus, str]:
    """Return (robot-side bus, FleetMind-side bus, description).

    Uses the MQTT broker when one is reachable; otherwise the in-process bus.
    """
    if prefer_mqtt and broker_reachable(host, port):
        try:
            a = MqttBus(f"fleetmind-robots{tag}", host, port)
            b = MqttBus(f"fleetmind-core{tag}", host, port)
            return a, b, f"MQTT broker {host}:{port}"
        except Exception:
            pass
    a = MemoryBus()
    return a, a.peer(), "in-process bus (no MQTT broker found)"
