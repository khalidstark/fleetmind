from fleetmind.bus.base import MemoryBus, topic_matches
from fleetmind.bus.topics import Topics, make_order
from fleetmind.layout import GridMap, list_layouts, load_layout
from fleetmind.sim.world import World


def make_world(layout_id="crossdock"):
    bus = MemoryBus()
    fleet_bus = bus.peer()
    world = World(load_layout(layout_id), bus, Topics(), delays=False)
    return world, bus, fleet_bus


def test_topic_matching():
    assert topic_matches("fleet/+/state", "fleet/forkliftA/state")
    assert not topic_matches("fleet/+/state", "fleet/forkliftA/order")
    assert topic_matches("fleet/#", "fleet/site/clock")


def test_layouts_are_valid():
    for meta in list_layouts():
        layout = load_layout(meta["id"])
        g = GridMap(layout)
        assert len({len(r) for r in layout["grid"]}) == 1
        for shelf in g.shelf_names():
            assert g.shelf_slots(shelf), f"shelf {shelf} has no access cell"
        for t in layout["trucks"]:
            assert g.drop_cells(t["dock"]), f"{t['id']} has no drop cell"
        for f in layout["forklifts"]:
            assert g.drivable(tuple(f["pos"]))
        assert g.chargers()


def test_robot_follows_order_and_reports():
    world, bus, fleet_bus = make_world()
    states = []
    fleet_bus.subscribe("fleet/forkliftA/state", lambda t, m: states.append(m))
    r = world.robots["forkliftA"]
    x, y = r.pos
    cells = [(x, y), (x, y - 1), (x - 1, y - 1), (x - 2, y - 1)]
    order = make_order("o1", "forkliftA", cells, {3: [{"type": "pick", "taskId": "T1", "truck": "Truck 1", "duration": 2}]})
    fleet_bus.publish(Topics().order("forkliftA"), order)
    for _ in range(10):
        bus.pump(); fleet_bus.pump()
        world.step()
    bus.pump(); fleet_bus.pump()
    assert r.pos == cells[-1]
    assert r.load and r.load["taskId"] == "T1"
    kinds = [e["type"] for s in states for e in s["events"]]
    assert "picked" in kinds and "orderFinished" in kinds
    assert states[-1]["status"] == "idle"


def test_robot_reports_blocked_and_never_enters_obstacle():
    world, bus, fleet_bus = make_world()
    states = []
    fleet_bus.subscribe("fleet/forkliftA/state", lambda t, m: states.append(m))
    r = world.robots["forkliftA"]
    x, y = r.pos
    cells = [(x, y), (x - 1, y), (x - 2, y)]
    assert world.add_obstacle((x - 2, y))
    fleet_bus.publish(Topics().order("forkliftA"), make_order("o1", "forkliftA", cells, {}))
    for _ in range(6):
        bus.pump(); fleet_bus.pump()
        world.step()
    fleet_bus.pump()
    assert r.pos == (x - 1, y)
    assert states[-1]["status"] == "blocked" and states[-1]["obstacle"] == [x - 2, y]


def test_robots_never_share_a_cell_head_on():
    world, bus, fleet_bus = make_world()
    a, b = world.robots["forkliftA"], world.robots["forkliftB"]
    a.pos, b.pos = (17, 6), (21, 6)
    t = Topics()
    fleet_bus.publish(t.order(a.id), make_order("oa", a.id, [(x, 6) for x in range(17, 22)], {}))
    fleet_bus.publish(t.order(b.id), make_order("ob", b.id, [(x, 6) for x in range(21, 16, -1)], {}))
    for _ in range(10):
        bus.pump(); fleet_bus.pump()
        world.step()
        assert a.pos != b.pos
    assert a.status == "blocked" and b.status == "blocked"


def test_robot_gives_way_when_the_truck_ahead_turns_out_sideways():
    world, bus, fleet_bus = make_world()
    a, b = world.robots["forkliftA"], world.robots["forkliftB"]
    a.pos, b.pos = (18, 6), (18, 7)
    a.heading, b.heading = (1, 0), (0, -1)
    t = Topics()
    fleet_bus.publish(t.order(a.id), make_order("oa", a.id, [(18, 6), (19, 6), (20, 6)], {}))   # leaves to the side
    fleet_bus.publish(t.order(b.id), make_order("ob", b.id, [(18, 7), (18, 6), (18, 5)], {}))   # drives into A's square
    bus.pump(); fleet_bus.pump()
    world.step()
    assert a.pos == (19, 6) and b.pos == (18, 7), "B must hold while A clears the corner"
    assert b.status == "moving" and b.obstacle is None, "giving way is not a blockage"
    world.step()
    assert b.pos == (18, 6)


def test_robot_keeps_a_square_behind_the_truck_ahead():
    world, bus, fleet_bus = make_world()
    a, b = world.robots["forkliftA"], world.robots["forkliftB"]
    a.pos, b.pos = (19, 6), (18, 6)
    a.heading = b.heading = (1, 0)
    t = Topics()
    fleet_bus.publish(t.order(a.id), make_order("oa", a.id, [(19, 6), (20, 6), (21, 6)], {}))
    fleet_bus.publish(t.order(b.id), make_order("ob", b.id, [(18, 6), (19, 6), (20, 6)], {}))
    bus.pump(); fleet_bus.pump()
    world.step()
    assert a.pos == (20, 6) and b.pos == (18, 6), "B may not enter a square A had not left yet"
    assert b.status == "moving" and b.obstacle is None, "keeping distance is not a blockage"
    world.step()
    assert a.pos == (21, 6) and b.pos == (19, 6)


def test_robot_stops_to_turn_before_driving_sideways():
    world, bus, fleet_bus = make_world()
    a = world.robots["forkliftA"]
    a.pos, a.heading = (18, 6), (1, 0)
    fleet_bus.publish(Topics().order(a.id), make_order("oa", a.id, [(18, 6), (19, 6), (19, 5), (19, 6)], {}))
    bus.pump(); fleet_bus.pump()
    seen = []
    for _ in range(6):
        world.step()
        seen.append((a.pos, a.heading))
    assert seen == [((19, 6), (1, 0)),                       # straight ahead
                    ((19, 6), (0, -1)), ((19, 5), (0, -1)),  # a quarter turn costs one tick
                    ((19, 5), (1, 0)), ((19, 5), (0, 1)),    # a U-turn costs two
                    ((19, 6), (0, 1))]


def test_offline_robot_is_silent():
    world, bus, fleet_bus = make_world()
    n = []
    fleet_bus.subscribe("fleet/forkliftB/state", lambda t, m: n.append(m))
    world.set_offline("forkliftB", True)
    for _ in range(3):
        world.step(); fleet_bus.pump()
    assert n == []
