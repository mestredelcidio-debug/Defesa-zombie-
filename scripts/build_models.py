"""Headless Blender script to build stylized 3D .glb models for Bastiao Azul."""
import os
import math
import bpy
import bmesh
from mathutils import Vector, Matrix

OUT_DIR = "/workspace/assets/models"
os.makedirs(OUT_DIR, exist_ok=True)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def make_mat(name: str, rgba, roughness=0.42, metallic=0.0, emission=None):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = rgba
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if emission is not None:
        bsdf.inputs["Emission Color"].default_value = emission
        bsdf.inputs["Emission Strength"].default_value = 0.8
    return mat


def bake_ao_and_uv(obj):
    """Apply smooth shading, simple box UV projection, and vertical AO vertex colors."""
    mesh = obj.data
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bm.verts.ensure_lookup_table()

    # Compute Z bounds in local space
    zs = [v.co.z for v in bm.verts]
    z_min = min(zs) if zs else 0.0
    z_max = max(zs) if zs else 1.0
    z_span = max(z_max - z_min, 1e-4)

    color_layer = bm.loops.layers.color.verify()
    uv_layer = bm.loops.layers.uv.verify()

    for f in bm.faces:
        f.smooth = True
        n = f.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in f.loops:
            v = loop.vert
            # Vertical gradient AO (darker near base, brighter on top)
            t = (v.co.z - z_min) / z_span
            ao = 0.72 + 0.28 * t
            loop[color_layer] = (ao, ao, ao, 1.0)
            # Box-projected UVs
            if az >= ax and az >= ay:
                loop[uv_layer].uv = (v.co.x * 0.5 + 0.5, v.co.y * 0.5 + 0.5)
            elif ax >= ay:
                loop[uv_layer].uv = (v.co.y * 0.5 + 0.5, v.co.z * 0.5 + 0.5)
            else:
                loop[uv_layer].uv = (v.co.x * 0.5 + 0.5, v.co.z * 0.5 + 0.5)

    bm.to_mesh(mesh)
    bm.free()
    # Ensure color attribute is named "Col"
    if mesh.color_attributes:
        mesh.color_attributes[0].name = "Col"


def create_capsule(name: str, radius: float, length: float, mat, location=(0, 0, 0), rotation=(0, 0, 0), pivot_top=False):
    """Create a smooth rounded capsule along Z (length is cylinder section; total height = length + 2*radius)."""
    bm = bmesh.new()
    segs = 14
    rings = 5
    half_l = length * 0.5

    # Build lathed profile
    profile = []
    # Bottom hemisphere
    for i in range(rings + 1):
        ang = -math.pi * 0.5 + (math.pi * 0.5) * (i / rings)
        r = math.cos(ang) * radius
        z = -half_l + math.sin(ang) * radius
        profile.append((r, z))
    # Top hemisphere
    for i in range(rings + 1):
        ang = (math.pi * 0.5) * (i / rings)
        r = math.cos(ang) * radius
        z = half_l + math.sin(ang) * radius
        profile.append((r, z))

    verts_rings = []
    for r, z in profile:
        if r < 1e-5:
            v = bm.verts.new((0.0, 0.0, z))
            verts_rings.append([v])
        else:
            ring = []
            for s in range(segs):
                a = 2.0 * math.pi * s / segs
                ring.append(bm.verts.new((math.cos(a) * r, math.sin(a) * r, z)))
            verts_rings.append(ring)

    for i in range(len(verts_rings) - 1):
        r0 = verts_rings[i]
        r1 = verts_rings[i + 1]
        if len(r0) == 1 and len(r1) > 1:
            for s in range(segs):
                bm.faces.new((r0[0], r1[(s + 1) % segs], r1[s]))
        elif len(r1) == 1 and len(r0) > 1:
            for s in range(segs):
                bm.faces.new((r0[s], r0[(s + 1) % segs], r1[0]))
        elif len(r0) > 1 and len(r1) > 1:
            for s in range(segs):
                sn = (s + 1) % segs
                bm.faces.new((r0[s], r0[sn], r1[sn], r1[s]))

    # Shift vertices so pivot is at top if requested (for hanging legs/arms)
    if pivot_top:
        shift = -(half_l + radius * 0.4)
        for v in bm.verts:
            v.co.z += shift

    mesh = bpy.data.meshes.new(name + "_mesh")
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = location
    obj.rotation_euler = rotation
    obj.data.materials.append(mat)
    bake_ao_and_uv(obj)
    return obj


def create_bevel_box(name: str, size, mat, location=(0, 0, 0), rotation=(0, 0, 0), bevel=0.04):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        v.co.x *= size[0]
        v.co.y *= size[1]
        v.co.z *= size[2]
    if bevel > 0:
        bmesh.ops.bevel(bm, geom=bm.edges[:], offset=bevel, segments=2, affect='EDGES', clamp_overlap=True)
    mesh = bpy.data.meshes.new(name + "_mesh")
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = location
    obj.rotation_euler = rotation
    obj.data.materials.append(mat)
    bake_ao_and_uv(obj)
    return obj


def create_cylinder(name: str, radius_bottom: float, radius_top: float, depth: float, segs: int, mat, location=(0, 0, 0), rotation=(0, 0, 0)):
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segs,
        radius1=radius_bottom,
        radius2=radius_top,
        depth=depth,
    )
    mesh = bpy.data.meshes.new(name + "_mesh")
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = location
    obj.rotation_euler = rotation
    obj.data.materials.append(mat)
    bake_ao_and_uv(obj)
    return obj


def export_glb(filename: str):
    path = os.path.join(OUT_DIR, filename)
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_format='GLB',
        export_lights=False,
        export_cameras=False,
        export_yup=True,
        export_materials='EXPORT',
        export_vertex_color='ACTIVE',
    )
    print("Exported:", path)


def build_stickman(filename: str, body_rgba, accent_rgba=None, has_helmet=False, lean_forward=False):
    clear_scene()
    body_mat = make_mat("BodyMat", body_rgba, roughness=0.34, metallic=0.05)

    root = bpy.data.objects.new("CharacterRoot", None)
    bpy.context.scene.collection.objects.link(root)

    # Legs (pivot at hip z=0.58, bottom touches z=0)
    leg_l = create_capsule("leg_l", 0.115, 0.36, body_mat, location=(-0.15, 0, 0.56), pivot_top=True)
    leg_r = create_capsule("leg_r", 0.115, 0.36, body_mat, location=(0.15, 0, 0.56), pivot_top=True)
    leg_l.parent = root
    leg_r.parent = root

    # Torso (rounded pill body)
    torso = create_capsule("torso", 0.25, 0.34, body_mat, location=(0, 0, 0.88))
    if lean_forward:
        torso.rotation_euler = (math.radians(-14), 0, 0)
    torso.parent = root

    # Head (slightly oversized playful sphere/capsule)
    head = create_capsule("head", 0.25, 0.04, body_mat, location=(0, 0.03 if lean_forward else 0.0, 1.48))
    head.parent = root

    if has_helmet and accent_rgba:
        helmet_mat = make_mat("HelmetMat", accent_rgba, roughness=0.45, metallic=0.1)
        helmet = create_cylinder("helmet", 0.275, 0.21, 0.19, 14, helmet_mat, location=(0, 0, 1.61))
        helmet.parent = root

    # Arms (pivoted at shoulder z=1.12)
    arm_l = create_capsule("arm_l", 0.095, 0.32, body_mat, location=(-0.30, 0.02, 1.12), pivot_top=True)
    arm_r = create_capsule("arm_r", 0.095, 0.32, body_mat, location=(0.30, 0.02, 1.12), pivot_top=True)
    if lean_forward:
        arm_l.rotation_euler = (math.radians(72), 0, math.radians(-8))
        arm_r.rotation_euler = (math.radians(72), 0, math.radians(8))
    else:
        arm_l.rotation_euler = (math.radians(52), 0, math.radians(18))
        arm_r.rotation_euler = (math.radians(66), 0, math.radians(-12))
    arm_l.parent = root
    arm_r.parent = root

    # Weapon mount empty (front-right hand position, facing +Y in Blender => -Z/+Z in glTF)
    mount = bpy.data.objects.new("weapon_mount", None)
    bpy.context.scene.collection.objects.link(mount)
    mount.location = (0.14, 0.34, 0.94)
    mount.parent = root

    export_glb(filename)


def build_sentry_tower():
    clear_scene()
    wood_mat = make_mat("WoodOrange", (0.94, 0.56, 0.12, 1.0), roughness=0.55)
    dark_wood = make_mat("WoodDark", (0.72, 0.38, 0.08, 1.0), roughness=0.62)
    gunner_mat = make_mat("GunnerOrange", (1.0, 0.52, 0.08, 1.0), roughness=0.35)
    helmet_mat = make_mat("GunnerHelmet", (0.48, 0.53, 0.56, 1.0), roughness=0.45, metallic=0.2)
    gun_mat = make_mat("GunDark", (0.22, 0.25, 0.32, 1.0), roughness=0.38, metallic=0.55)

    root = bpy.data.objects.new("SentryRoot", None)
    bpy.context.scene.collection.objects.link(root)

    # 4 splayed wooden scaffold legs (grounded at z=0, platform at z=1.35)
    leg_coords = [(-0.55, -0.55), (0.55, -0.55), (-0.55, 0.55), (0.55, 0.55)]
    for i, (lx, ly) in enumerate(leg_coords):
        leg = create_bevel_box(
            f"scaffold_leg_{i}",
            (0.14, 0.14, 1.42),
            wood_mat,
            location=(lx * 0.85, ly * 0.85, 0.69),
            rotation=(ly * 0.18, -lx * 0.18, 0),
            bevel=0.02,
        )
        leg.parent = root

    # Cross braces
    for i, (bx, by, rotz) in enumerate([(0, -0.46, 0), (0, 0.46, 0), (-0.46, 0, math.pi * 0.5), (0.46, 0, math.pi * 0.5)]):
        brace = create_bevel_box(f"brace_{i}", (0.95, 0.10, 0.11), dark_wood, location=(bx, by, 0.55), rotation=(0, 0, rotz), bevel=0.015)
        brace.parent = root

    # Top wooden platform deck
    deck = create_bevel_box("platform_deck", (1.28, 1.28, 0.16), wood_mat, location=(0, 0, 1.38), bevel=0.03)
    deck.parent = root

    # Rotating gunner pivot on top of deck
    pivot = bpy.data.objects.new("gunner_pivot", None)
    bpy.context.scene.collection.objects.link(pivot)
    pivot.location = (0, 0, 1.46)
    pivot.parent = root

    # Orange gunner character standing on deck
    gl_l = create_capsule("g_leg_l", 0.10, 0.28, gunner_mat, location=(-0.13, 0, 0.48), pivot_top=True)
    gl_r = create_capsule("g_leg_r", 0.10, 0.28, gunner_mat, location=(0.13, 0, 0.48), pivot_top=True)
    gtorso = create_capsule("g_torso", 0.22, 0.30, gunner_mat, location=(0, 0, 0.76))
    ghead = create_capsule("g_head", 0.22, 0.03, gunner_mat, location=(0, 0, 1.28))
    ghelmet = create_cylinder("g_helmet", 0.245, 0.18, 0.17, 14, helmet_mat, location=(0, 0, 1.40))
    garm_l = create_capsule("g_arm_l", 0.085, 0.28, gunner_mat, location=(-0.26, 0.04, 0.96), rotation=(math.radians(65), 0, math.radians(16)), pivot_top=True)
    garm_r = create_capsule("g_arm_r", 0.085, 0.28, gunner_mat, location=(0.26, 0.04, 0.96), rotation=(math.radians(72), 0, math.radians(-12)), pivot_top=True)
    grifle = create_bevel_box("g_rifle", (0.12, 0.85, 0.16), gun_mat, location=(0.10, 0.48, 0.86), bevel=0.02)

    for part in (gl_l, gl_r, gtorso, ghead, ghelmet, garm_l, garm_r, grifle):
        part.parent = pivot

    export_glb("sentry_tower.glb")


def build_upgrade_bench():
    clear_scene()
    wood_mat = make_mat("TableWood", (0.64, 0.43, 0.22, 1.0), roughness=0.65)
    dark_wood = make_mat("TableLegs", (0.45, 0.28, 0.14, 1.0), roughness=0.7)
    white_mat = make_mat("MedkitWhite", (0.95, 0.96, 0.98, 1.0), roughness=0.35)
    red_mat = make_mat("MedkitRed", (0.90, 0.16, 0.16, 1.0), roughness=0.35)
    crate_mat = make_mat("AmmoGreen", (0.28, 0.48, 0.22, 1.0), roughness=0.55)
    hat_mat = make_mat("HatYellow", (0.96, 0.78, 0.18, 1.0), roughness=0.45)
    vendor_mat = make_mat("VendorDark", (0.28, 0.30, 0.34, 1.0), roughness=0.4)

    root = bpy.data.objects.new("BenchRoot", None)
    bpy.context.scene.collection.objects.link(root)

    # Table legs (grounded z=0)
    for i, (lx, ly) in enumerate([(-1.05, -0.45), (1.05, -0.45), (-1.05, 0.45), (1.05, 0.45)]):
        leg = create_bevel_box(f"tleg_{i}", (0.14, 0.14, 0.88), dark_wood, location=(lx, ly, 0.44), bevel=0.02)
        leg.parent = root

    # Table top
    top = create_bevel_box("table_top", (2.45, 1.15, 0.14), wood_mat, location=(0, 0, 0.92), bevel=0.03)
    top.parent = root

    # Medkit box on left side of table
    medkit = create_bevel_box("medkit", (0.64, 0.46, 0.28), white_mat, location=(-0.62, 0.04, 1.13), bevel=0.04)
    cross_h = create_bevel_box("cross_h", (0.26, 0.09, 0.04), red_mat, location=(-0.62, 0.04, 1.28), bevel=0.008)
    cross_v = create_bevel_box("cross_v", (0.09, 0.26, 0.04), red_mat, location=(-0.62, 0.04, 1.28), bevel=0.008)
    for o in (medkit, cross_h, cross_v):
        o.parent = root

    # Green ammo crate on right side + floor
    crate1 = create_bevel_box("crate_1", (0.62, 0.42, 0.32), crate_mat, location=(0.64, 0.02, 1.15), rotation=(0, 0, 0.12), bevel=0.03)
    crate2 = create_bevel_box("crate_2", (0.58, 0.40, 0.34), crate_mat, location=(1.42, -0.15, 0.17), rotation=(0, 0, -0.25), bevel=0.03)
    crate1.parent = root
    crate2.parent = root

    # Friendly supply keeper behind table with yellow wide-brim hat (from screenshot 2!)
    v_body = create_capsule("vendor_body", 0.22, 0.42, vendor_mat, location=(0.05, -0.82, 0.85))
    v_head = create_capsule("vendor_head", 0.21, 0.02, vendor_mat, location=(0.05, -0.82, 1.44))
    hat_brim = create_cylinder("hat_brim", 0.46, 0.46, 0.06, 16, hat_mat, location=(0.05, -0.82, 1.58))
    hat_top = create_cylinder("hat_top", 0.24, 0.18, 0.24, 14, hat_mat, location=(0.05, -0.82, 1.72))
    for o in (v_body, v_head, hat_brim, hat_top):
        o.parent = root

    export_glb("upgrade_bench.glb")


def build_weapons():
    clear_scene()
    gun_dark = make_mat("GunMetal", (0.24, 0.27, 0.34, 1.0), roughness=0.35, metallic=0.6)
    gun_purple = make_mat("GunAccent", (0.56, 0.42, 0.78, 1.0), roughness=0.38, metallic=0.35)
    wood_mat = make_mat("GunWood", (0.68, 0.36, 0.16, 1.0), roughness=0.55)
    orange_mat = make_mat("FlameOrange", (0.96, 0.44, 0.12, 1.0), roughness=0.35, metallic=0.25)
    green_mat = make_mat("TankGreen", (0.35, 0.62, 0.32, 1.0), roughness=0.4)
    yellow_mat = make_mat("RocketYellow", (0.95, 0.78, 0.16, 1.0), roughness=0.38, metallic=0.3)

    # 1. Rifle (pointing along +Y)
    rifle = bpy.data.objects.new("weapon_rifle", None)
    bpy.context.scene.collection.objects.link(rifle)
    r_body = create_bevel_box("r_body", (0.12, 0.62, 0.15), gun_purple, location=(0, 0.18, 0), bevel=0.02)
    r_barrel = create_cylinder("r_barrel", 0.036, 0.036, 0.46, 10, gun_dark, location=(0, 0.64, 0.02), rotation=(math.pi * 0.5, 0, 0))
    r_mag = create_bevel_box("r_mag", (0.07, 0.12, 0.24), gun_dark, location=(0, 0.28, -0.14), rotation=(0.2, 0, 0), bevel=0.015)
    r_stock = create_bevel_box("r_stock", (0.10, 0.26, 0.14), gun_dark, location=(0, -0.20, -0.02), bevel=0.02)
    for o in (r_body, r_barrel, r_mag, r_stock):
        o.parent = rifle

    # 2. Shotgun
    shotgun = bpy.data.objects.new("weapon_shotgun", None)
    bpy.context.scene.collection.objects.link(shotgun)
    s_stock = create_bevel_box("s_stock", (0.11, 0.44, 0.14), wood_mat, location=(0, -0.02, -0.03), bevel=0.02)
    s_barrel = create_cylinder("s_barrel", 0.052, 0.052, 0.68, 10, gun_dark, location=(0, 0.48, 0.03), rotation=(math.pi * 0.5, 0, 0))
    s_pump = create_bevel_box("s_pump", (0.13, 0.26, 0.11), wood_mat, location=(0, 0.45, -0.04), bevel=0.02)
    for o in (s_stock, s_barrel, s_pump):
        o.parent = shotgun

    # 3. SMG / Minigun
    smg = bpy.data.objects.new("weapon_smg", None)
    bpy.context.scene.collection.objects.link(smg)
    m_body = create_bevel_box("m_body", (0.18, 0.46, 0.20), gun_dark, location=(0, 0.14, 0), bevel=0.03)
    m_drum = create_cylinder("m_drum", 0.13, 0.13, 0.14, 12, orange_mat, location=(0, 0.22, -0.14), rotation=(0, math.pi * 0.5, 0))
    for i, (bx, bz) in enumerate([(-0.045, 0.04), (0.045, 0.04), (0, -0.03)]):
        b = create_cylinder(f"m_bar_{i}", 0.026, 0.026, 0.52, 8, gun_dark, location=(bx, 0.58, bz), rotation=(math.pi * 0.5, 0, 0))
        b.parent = smg
    for o in (m_body, m_drum):
        o.parent = smg

    # 4. Flamethrower
    flame = bpy.data.objects.new("weapon_flamethrower", None)
    bpy.context.scene.collection.objects.link(flame)
    f_tank = create_cylinder("f_tank", 0.11, 0.11, 0.42, 12, green_mat, location=(0, 0.18, -0.12), rotation=(math.pi * 0.5, 0, 0))
    f_pipe = create_cylinder("f_pipe", 0.055, 0.065, 0.72, 10, gun_dark, location=(0, 0.42, 0.04), rotation=(math.pi * 0.5, 0, 0))
    f_nozzle = create_cylinder("f_nozzle", 0.075, 0.095, 0.18, 10, orange_mat, location=(0, 0.80, 0.04), rotation=(math.pi * 0.5, 0, 0))
    for o in (f_tank, f_pipe, f_nozzle):
        o.parent = flame

    # 5. Rocket Launcher
    rocket = bpy.data.objects.new("weapon_rocket", None)
    bpy.context.scene.collection.objects.link(rocket)
    rk_tube = create_cylinder("rk_tube", 0.11, 0.11, 0.96, 12, gun_purple, location=(0, 0.26, 0.06), rotation=(math.pi * 0.5, 0, 0))
    rk_tip = create_cylinder("rk_tip", 0.135, 0.135, 0.16, 12, yellow_mat, location=(0, 0.74, 0.06), rotation=(math.pi * 0.5, 0, 0))
    rk_back = create_cylinder("rk_back", 0.13, 0.11, 0.16, 12, orange_mat, location=(0, -0.22, 0.06), rotation=(math.pi * 0.5, 0, 0))
    for o in (rk_tube, rk_tip, rk_back):
        o.parent = rocket

    export_glb("weapons.glb")


def build_env_props():
    clear_scene()
    trunk_mat = make_mat("TrunkBrown", (0.48, 0.30, 0.16, 1.0), roughness=0.75)
    pine_mat = make_mat("PineGreen", (0.18, 0.58, 0.22, 1.0), roughness=0.58)
    pine_dark = make_mat("PineDark", (0.12, 0.46, 0.18, 1.0), roughness=0.6)
    rock_mat = make_mat("RockGray", (0.56, 0.60, 0.64, 1.0), roughness=0.78)
    cactus_mat = make_mat("CactusGreen", (0.26, 0.72, 0.26, 1.0), roughness=0.5)
    coin_mat = make_mat("CoinGold", (1.0, 0.80, 0.12, 1.0), roughness=0.22, metallic=0.65, emission=(0.55, 0.38, 0.02, 1.0))
    gem_mat = make_mat("GemPurple", (0.82, 0.20, 0.96, 1.0), roughness=0.15, metallic=0.2, emission=(0.55, 0.08, 0.75, 1.0))

    # 1. Stylized Tiered Pine Tree (grounded z=0)
    pine = bpy.data.objects.new("pine_tree", None)
    bpy.context.scene.collection.objects.link(pine)
    trunk = create_cylinder("trunk", 0.28, 0.20, 0.95, 8, trunk_mat, location=(0, 0, 0.475))
    c1 = create_cylinder("cone1", 1.35, 0.08, 1.55, 7, pine_dark, location=(0, 0, 1.45))
    c2 = create_cylinder("cone2", 1.05, 0.06, 1.40, 7, pine_mat, location=(0, 0, 2.35))
    c3 = create_cylinder("cone3", 0.72, 0.02, 1.15, 7, pine_mat, location=(0, 0, 3.15))
    for o in (trunk, c1, c2, c3):
        o.parent = pine

    # 2. Low-Poly Rock (grounded z=0)
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=1, radius=1.0)
    for v in bm.verts:
        v.co.x *= 1.25
        v.co.y *= 1.0
        v.co.z = max(0.0, v.co.z * 0.78 + 0.45)
    mesh = bpy.data.meshes.new("rock_mesh")
    bm.to_mesh(mesh)
    bm.free()
    rock = bpy.data.objects.new("rock_prop", mesh)
    bpy.context.scene.collection.objects.link(rock)
    rock.data.materials.append(rock_mat)
    bake_ao_and_uv(rock)

    # 3. Stylized Desert Cactus (grounded z=0)
    cactus = bpy.data.objects.new("cactus_prop", None)
    bpy.context.scene.collection.objects.link(cactus)
    c_main = create_capsule("c_main", 0.28, 1.65, cactus_mat, location=(0, 0, 1.10))
    c_arm_l = create_capsule("c_arm_l", 0.19, 0.62, cactus_mat, location=(-0.50, 0, 1.28), rotation=(0, 0.1, 0))
    c_join_l = create_capsule("c_join_l", 0.18, 0.34, cactus_mat, location=(-0.28, 0, 1.02), rotation=(0, math.pi * 0.5, 0))
    c_arm_r = create_capsule("c_arm_r", 0.19, 0.52, cactus_mat, location=(0.50, 0, 1.48), rotation=(0, -0.1, 0))
    c_join_r = create_capsule("c_join_r", 0.18, 0.34, cactus_mat, location=(0.28, 0, 1.25), rotation=(0, math.pi * 0.5, 0))
    for o in (c_main, c_arm_l, c_join_l, c_arm_r, c_join_r):
        o.parent = cactus

    # 4. Gold Coin (vertical disc)
    coin = create_cylinder("coin_prop", 0.32, 0.32, 0.10, 14, coin_mat, location=(0, 0, 0.32), rotation=(math.pi * 0.5, 0, 0))

    # 5. Purple Gem (diamond octahedron)
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=1, radius=0.34)
    for v in bm.verts:
        v.co.z *= 1.35
        v.co.z += 0.46
    gmesh = bpy.data.meshes.new("gem_mesh")
    bm.to_mesh(gmesh)
    bm.free()
    gem = bpy.data.objects.new("gem_prop", gmesh)
    bpy.context.scene.collection.objects.link(gem)
    gem.data.materials.append(gem_mat)
    bake_ao_and_uv(gem)

    export_glb("env_props.glb")


if __name__ == "__main__":
    # Bright blue player stickman
    build_stickman("player.glb", (0.08, 0.62, 1.0, 1.0), lean_forward=False)
    # Vibrant green enemy stickman
    build_stickman("enemy.glb", (0.16, 0.80, 0.22, 1.0), lean_forward=True)
    # Sentry tower + orange gunner
    build_sentry_tower()
    # Upgrade bench + medkit + supply keeper
    build_upgrade_bench()
    # All 5 weapons
    build_weapons()
    # Environment props + coin + gem
    build_env_props()
    print("All GLB models built successfully!")
