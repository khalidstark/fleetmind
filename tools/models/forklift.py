# Driverless counterbalance forklift for the 3D view (cinema / ?hq mode).
# Run: Blender -b -P tools/models/forklift.py -- web/models/forklift.glb [preview.png]
# Metres, forward = +X, up = +Z (glTF export turns it Y-up). Nodes the viewer animates:
#   Lift (carriage + forks, moves up), Load (pallet + cartons, child of Lift), Beacon.
# Materials the viewer recolours: "Body" (paint, per theme), "Accent" (the forklift's identity
# colour: side bands, rear band, roof rails), "Status" (light bars: working / blocked / broken).
import bpy, bmesh, math, sys

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
OUT = argv[0] if argv else "/tmp/forklift.glb"
PREVIEW = argv[1] if len(argv) > 1 else None

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

def mat(name, color, rough=0.5, metal=0.0, emit=None, emit_strength=4.0, alpha=1.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (*color, 1)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    if emit:
        b.inputs["Emission Color"].default_value = (*emit, 1)
        b.inputs["Emission Strength"].default_value = emit_strength
    return m

def srgb(h):
    h = h.lstrip("#")
    c = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple(((x + 0.055) / 1.055) ** 2.4 if x > 0.04045 else x / 12.92 for x in c)

M = {
    "body": mat("Body", srgb("#e7e5e0"), 0.34),
    "weight": mat("Weight", srgb("#30353d"), 0.42, 0.15),
    "accent": mat("Accent", srgb("#1fa3a3"), 0.32),
    "dark": mat("Dark", srgb("#23272e"), 0.55),
    "frame": mat("Frame", srgb("#2c3139"), 0.45, 0.35),
    "steel": mat("Steel", srgb("#6b727c"), 0.4, 0.7),
    "chrome": mat("Chrome", srgb("#d9dde2"), 0.12, 1.0),
    "rubber": mat("Rubber", srgb("#141518"), 0.92),
    "hub": mat("Hub", srgb("#c9ccd1"), 0.3, 0.85),
    "glass": mat("Glass", srgb("#0b0f14"), 0.06, 0.2),
    "lamp": mat("Lamp", srgb("#fff6dc"), 0.2, 0, emit=srgb("#fff3d0"), emit_strength=6),
    "tail": mat("Tail", srgb("#b3161b"), 0.25, 0, emit=srgb("#ff2a2a"), emit_strength=3),
    "amber": mat("Amber", srgb("#ff8a1f"), 0.25, 0, emit=srgb("#ff7a10"), emit_strength=5),
    "blue": mat("Status", srgb("#18c6c6"), 0.25, 0, emit=srgb("#18c6c6"), emit_strength=5),
    "tread": mat("Tread", srgb("#9aa0a8"), 0.35, 0.8),
    "stripe": mat("Stripe", srgb("#16181c"), 0.5),
    "wood": mat("Wood", srgb("#c49a62"), 0.88),
    "wood_d": mat("WoodDark", srgb("#9b7646"), 0.9),
    "card": mat("Carton", srgb("#c69a5f"), 0.85),
    "card2": mat("Carton2", srgb("#b88a52"), 0.85),
    "tape": mat("Tape", srgb("#e8e0c8"), 0.5),
    "label": mat("Label", srgb("#f4f2ec"), 0.6),
}

def link(obj, parent=None):
    bpy.context.collection.objects.link(obj)
    if parent:
        obj.parent = parent
    return obj

def empty(name, parent=None, loc=(0, 0, 0)):
    e = bpy.data.objects.new(name, None)
    e.location = loc
    return link(e, parent)

def finish(o, m, bevel=0.0, seg=3, smooth=True, parent=None):
    o.data.materials.append(m)
    if bevel > 0:
        b = o.modifiers.new("bevel", "BEVEL")
        b.width = bevel; b.segments = seg; b.limit_method = "ANGLE"; b.harden_normals = False
    if smooth:
        for p in o.data.polygons:
            p.use_smooth = True
        try:
            o.modifiers.new("smooth", "SMOOTH_BY_ANGLE")
        except Exception:
            pass
    if parent:
        o.parent = parent
    return o

def box(name, x0, x1, y0, y1, z0, z1, m, bevel=0.0, seg=3, parent=None, taper=None):
    me = bpy.data.meshes.new(name)
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        v.co.x = x0 + (v.co.x + 0.5) * (x1 - x0)
        v.co.y = y0 + (v.co.y + 0.5) * (y1 - y0)
        v.co.z = z0 + (v.co.z + 0.5) * (z1 - z0)
        if taper and v.co.x > x1 - 1e-6:            # thinner tip at +x (fork blades)
            v.co.z = z0 + (v.co.z - z0) * taper
    bm.to_mesh(me); bm.free()
    o = link(bpy.data.objects.new(name, me))
    return finish(o, m, bevel, seg, parent=parent)

def cyl(name, r, depth, loc, axis="Z", m=None, verts=40, bevel=0.0, seg=3, parent=None, r2=None):
    me = bpy.data.meshes.new(name)
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=verts, radius1=r, radius2=r if r2 is None else r2, depth=depth)
    bm.to_mesh(me); bm.free()
    o = link(bpy.data.objects.new(name, me))
    if axis == "X":
        o.rotation_euler = (0, math.pi / 2, 0)
    elif axis == "Y":
        o.rotation_euler = (math.pi / 2, 0, 0)
    o.location = loc
    return finish(o, m, bevel, seg, parent=parent)

def tube(name, a, b, size, m, parent=None):
    """square tube from point a to point b"""
    import mathutils
    A, B = mathutils.Vector(a), mathutils.Vector(b)
    d = B - A
    o = box(name, -size / 2, size / 2, -size / 2, size / 2, 0, d.length, m, bevel=size * 0.18, seg=2, parent=parent)
    o.rotation_mode = "QUATERNION"
    o.rotation_quaternion = mathutils.Vector((0, 0, 1)).rotation_difference(d.normalized())
    o.location = A
    return o

root = empty("Forklift")

# ---------------- chassis and body
box("Frame", -1.08, 0.5, -0.47, 0.47, 0.11, 0.42, M["frame"], 0.03, parent=root)
box("BodyMain", -0.92, 0.42, -0.53, 0.53, 0.38, 0.96, M["body"], 0.045, 4, parent=root)
box("Counterweight", -1.38, -0.78, -0.545, 0.545, 0.14, 1.04, M["weight"], 0.14, 6, parent=root)
box("AccentRear", -1.393, -1.37, -0.34, 0.34, 0.6, 0.7, M["accent"], 0.006, 1, parent=root)
box("RearBumper", -1.43, -1.3, -0.46, 0.46, 0.16, 0.34, M["dark"], 0.05, 4, parent=root)
box("DeckTop", -0.86, 0.32, -0.47, 0.47, 0.955, 0.985, M["dark"], 0.02, 2, parent=root)
for s in (-1, 1):
    box(f"Stripe{s}", -0.76, 0.4, s * 0.531 - 0.008, s * 0.531 + 0.008, 0.62, 0.74, M["accent"], 0.004, 1, parent=root)
    box(f"Step{s}", 0.02, 0.4, s * 0.47 - 0.07, s * 0.47 + 0.07, 0.3, 0.33, M["tread"], 0.01, 1, parent=root)
    box(f"Fender{s}", 0.02, 0.5, s * 0.555 - 0.02, s * 0.555 + 0.02, 0.48, 0.56, M["dark"], 0.015, 2, parent=root)
    # tail lights in the counterweight corners
    box(f"Tail{s}", -1.392, -1.37, s * 0.4 - 0.05, s * 0.4 + 0.05, 0.84, 0.9, M["tail"], 0.008, 1, parent=root)

# ---------------- wheels (cushion tyres: smooth, as on electric trucks)
def wheel(name, x, y, r, w):
    g = empty(name, root, (x, y, r))
    cyl(name + "Tyre", r, w, (0, 0, 0), "Y", M["rubber"], 56, bevel=0.035, seg=4, parent=g)
    s = 1 if y > 0 else -1
    cyl(name + "Hub", r * 0.62, w * 0.2, (0, s * w * 0.42, 0), "Y", M["hub"], 40, bevel=0.01, parent=g)
    cyl(name + "Cap", r * 0.22, w * 0.12, (0, s * w * 0.52, 0), "Y", M["steel"], 24, bevel=0.006, parent=g)
    for k in range(6):
        a = k * math.pi / 3
        cyl(name + f"Nut{k}", 0.018, 0.04, (math.cos(a) * r * 0.38, s * w * 0.53, math.sin(a) * r * 0.38), "Y", M["steel"], 12, parent=g)
for s in (-1, 1):
    wheel(f"Front{s}", 0.24, s * 0.43, 0.27, 0.23)
    wheel(f"Rear{s}", -1.0, s * 0.39, 0.2, 0.17)

# ---------------- overhead guard (no seat: nobody drives it)
for s in (-1, 1):
    tube(f"PostF{s}", (0.36, s * 0.47, 0.9), (0.28, s * 0.47, 2.02), 0.07, M["frame"], root)
    tube(f"PostR{s}", (-0.86, s * 0.47, 0.98), (-0.86, s * 0.47, 2.02), 0.07, M["frame"], root)
box("RoofF", 0.22, 0.34, -0.51, 0.51, 1.99, 2.07, M["frame"], 0.02, parent=root)
box("RoofR", -0.92, -0.8, -0.51, 0.51, 1.99, 2.07, M["frame"], 0.02, parent=root)
for s in (-1, 1):
    box(f"RoofSide{s}", -0.92, 0.34, s * 0.47 - 0.04, s * 0.47 + 0.04, 1.99, 2.07, M["accent"], 0.02, parent=root)
for k in range(7):
    y = -0.36 + k * 0.12
    box(f"Slat{k}", -0.8, 0.22, y - 0.018, y + 0.018, 2.0, 2.05, M["frame"], 0.008, 1, parent=root)
# sensors: 3D lidar on the roof, stereo camera under the front of the roof, safety scanners low
cyl("LidarBase", 0.085, 0.05, (0.2, 0, 2.1), "Z", M["dark"], 40, 0.01, parent=root)
cyl("Lidar", 0.07, 0.09, (0.2, 0, 2.17), "Z", M["glass"], 40, 0.01, parent=root)
cyl("LidarCap", 0.074, 0.025, (0.2, 0, 2.225), "Z", M["steel"], 40, 0.008, parent=root)
box("Camera", 0.3, 0.36, -0.17, 0.17, 1.9, 1.96, M["dark"], 0.012, parent=root)
for s in (-1, 1):
    cyl(f"Lens{s}", 0.02, 0.012, (0.362, s * 0.11, 1.93), "X", M["glass"], 24, parent=root)
box("ScannerF", 0.44, 0.52, -0.16, 0.16, 0.16, 0.26, M["dark"], 0.015, parent=root)
box("ScannerFWin", 0.519, 0.524, -0.13, 0.13, 0.19, 0.235, M["glass"], parent=root)
box("ScannerR", -1.46, -1.42, -0.18, 0.18, 0.2, 0.3, M["glass"], 0.01, parent=root)
for s in (-1, 1):
    box(f"Lamp{s}", 0.31, 0.37, s * 0.47 - 0.05, s * 0.47 + 0.05, 1.72, 1.8, M["dark"], 0.01, parent=root)
    box(f"LampLens{s}", 0.368, 0.374, s * 0.47 - 0.04, s * 0.47 + 0.04, 1.73, 1.79, M["lamp"], parent=root)
    box(f"LightBar{s}", -0.9, -0.84, s * 0.47 - 0.03, s * 0.47 + 0.03, 1.4, 1.75, M["blue"], 0.01, parent=root)
beacon = empty("Beacon", root, (-0.86, 0, 2.08))
cyl("BeaconBase", 0.055, 0.03, (0, 0, 0.0), "Z", M["dark"], 32, parent=beacon)
cyl("BeaconDome", 0.045, 0.08, (0, 0, 0.055), "Z", M["amber"], 32, 0.015, parent=beacon)

# ---------------- mast: outer and inner channels, lift cylinder, tilt cylinders
MX = 0.6
for s in (-1, 1):
    y = s * 0.37
    box(f"OuterWeb{s}", MX, MX + 0.1, y - 0.012, y + 0.012, 0.1, 2.08, M["steel"], 0.004, parent=root)
    box(f"OuterFlF{s}", MX + 0.085, MX + 0.1, y - 0.05, y + 0.05, 0.1, 2.08, M["steel"], 0.004, parent=root)
    box(f"OuterFlR{s}", MX, MX + 0.015, y - 0.05, y + 0.05, 0.1, 2.08, M["steel"], 0.004, parent=root)
    yi = s * 0.29
    box(f"InnerWeb{s}", MX + 0.1, MX + 0.18, yi - 0.01, yi + 0.01, 0.14, 2.14, M["steel"], 0.004, parent=root)
    box(f"InnerFl{s}", MX + 0.165, MX + 0.18, yi - 0.04, yi + 0.04, 0.14, 2.14, M["steel"], 0.004, parent=root)
    tube(f"Tilt{s}", (0.38, s * 0.3, 0.72), (MX + 0.02, s * 0.3, 0.98), 0.05, M["chrome"], root)
    cyl(f"Roller{s}", 0.035, 0.03, (MX + 0.14, s * 0.2, 2.12), "Y", M["dark"], 24, parent=root)
for z in (0.2, 1.1, 2.06):
    box(f"Tie{z}", MX, MX + 0.1, -0.37, 0.37, z - 0.04, z + 0.04, M["steel"], 0.01, parent=root)
cyl("LiftBarrel", 0.055, 1.45, (MX + 0.05, 0, 0.92), "Z", M["frame"], 32, 0.008, parent=root)
cyl("LiftRod", 0.035, 0.4, (MX + 0.05, 0, 1.85), "Z", M["chrome"], 32, parent=root)

# ---------------- lift: carriage, backrest, chains, forks (moves up and down)
lift = empty("Lift", root, (0, 0, 0))
CX = MX + 0.19
box("Carriage", CX, CX + 0.05, -0.52, 0.52, 0.1, 0.56, M["frame"], 0.012, parent=lift)
for z in (0.14, 0.5):
    box(f"CarBar{z}", CX + 0.04, CX + 0.075, -0.53, 0.53, z - 0.025, z + 0.025, M["steel"], 0.008, parent=lift)
for k in range(6):
    y = -0.45 + k * 0.18
    box(f"Rest{k}", CX + 0.005, CX + 0.03, y - 0.012, y + 0.012, 0.56, 1.22, M["frame"], 0.006, parent=lift)
box("RestTop", CX, CX + 0.035, -0.5, 0.5, 1.2, 1.25, M["frame"], 0.01, parent=lift)
for s in (-1, 1):
    box(f"Chain{s}", CX - 0.04, CX - 0.01, s * 0.2 - 0.02, s * 0.2 + 0.02, 0.5, 2.1, M["dark"], 0.004, parent=root)
    y = s * 0.27
    box(f"Shank{s}", CX + 0.075, CX + 0.12, y - 0.055, y + 0.055, 0.03, 0.6, M["frame"], 0.01, parent=lift)
    box(f"Hook{s}", CX + 0.05, CX + 0.12, y - 0.055, y + 0.055, 0.46, 0.54, M["frame"], 0.01, parent=lift)
    box(f"Blade{s}", CX + 0.075, CX + 1.12, y - 0.055, y + 0.055, 0.03, 0.08, M["frame"], 0.008, parent=lift, taper=0.45)

# ---------------- load: euro pallet and a stack of taped cartons (child of Lift)
load = empty("Load", lift, (0, 0, 0))
PX0, PX1 = CX + 0.14, CX + 1.14          # pallet along the forks, 1.0 m
PZ = 0.085
for k in range(3):                       # bottom boards
    y = -0.4 + k * 0.4
    box(f"PBot{k}", PX0, PX1, y - 0.05, y + 0.05, PZ, PZ + 0.022, M["wood_d"], 0.004, 1, parent=load)
for i in range(3):                       # blocks
    for k in range(3):
        x = PX0 + 0.07 + i * (PX1 - PX0 - 0.14) / 2
        y = -0.4 + k * 0.4
        box(f"PBlk{i}{k}", x - 0.07, x + 0.07, y - 0.06, y + 0.06, PZ + 0.022, PZ + 0.1, M["wood_d"], 0.005, 1, parent=load)
for i in range(3):                       # stringer boards
    x = PX0 + 0.07 + i * (PX1 - PX0 - 0.14) / 2
    box(f"PStr{i}", x - 0.07, x + 0.07, -0.47, 0.47, PZ + 0.1, PZ + 0.122, M["wood"], 0.004, 1, parent=load)
for k in range(7):                       # top deck
    y = -0.44 + k * (0.88 / 6)
    box(f"PTop{k}", PX0, PX1, y - 0.045, y + 0.045, PZ + 0.122, PZ + 0.144, M["wood"], 0.004, 1, parent=load)
CZ = PZ + 0.144
for i in range(2):
    for k in range(2):
        for L in range(2):
            x0 = PX0 + 0.02 + i * 0.49; y0 = -0.46 + k * 0.47; z0 = CZ + L * 0.33
            mm = M["card"] if (i + k + L) % 2 == 0 else M["card2"]
            box(f"Ctn{i}{k}{L}", x0, x0 + 0.47, y0, y0 + 0.45, z0, z0 + 0.32, mm, 0.012, 2, parent=load)
            box(f"Tape{i}{k}{L}", x0 + 0.2, x0 + 0.27, y0 - 0.002, y0 + 0.452, z0 + 0.318, z0 + 0.323, M["tape"], parent=load)
            if L == 1:
                box(f"Lbl{i}{k}", x0 + 0.06, x0 + 0.16, y0 + 0.452, y0 + 0.454, z0 + 0.12, z0 + 0.2, M["label"], parent=load)

# ---------------- export
bpy.ops.export_scene.gltf(filepath=OUT, export_format="GLB", export_apply=True, export_yup=True,
                          use_selection=False, export_lights=False, export_cameras=False)
print("exported", OUT)

if PREVIEW:
    import mathutils
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam")); link(cam)
    cam.location = (3.6, -3.4, 2.4)
    cam.rotation_euler = (mathutils.Vector((0.1, 0, 0.9)) - cam.location).to_track_quat("-Z", "Y").to_euler()
    cam.data.lens = 50
    scene.camera = cam
    sun = bpy.data.objects.new("Sun", bpy.data.lights.new("Sun", "SUN")); link(sun)
    sun.rotation_euler = (math.radians(50), math.radians(10), math.radians(-30)); sun.data.energy = 4
    w = bpy.data.worlds.new("W"); scene.world = w; w.use_nodes = True
    w.node_tree.nodes["Background"].inputs[0].default_value = (0.75, 0.77, 0.8, 1)
    w.node_tree.nodes["Background"].inputs[1].default_value = 0.8
    bpy.ops.mesh.primitive_plane_add(size=20); fl = bpy.context.active_object
    fl.data.materials.append(mat("Floor", srgb("#cdcac2"), 0.7))
    scene.render.engine = "BLENDER_EEVEE" if "BLENDER_EEVEE" in [e.identifier for e in bpy.types.RenderSettings.bl_rna.properties["engine"].enum_items] else "BLENDER_EEVEE_NEXT"
    scene.render.resolution_x, scene.render.resolution_y = 1000, 750
    scene.render.filepath = PREVIEW
    bpy.ops.render.render(write_still=True)
    print("preview", PREVIEW)
