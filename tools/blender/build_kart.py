# 无界面生成卡丁车车身模型（bpy 脚本）
# 用法： blender.exe --background --python build_kart.py
#
# 坐标约定（Blender）：X = 左右，Y = 前后（-Y 是车头），Z = 上下（0 是地面）
# glTF 导出后会自动转成 Y-up：车头朝 +Z，和 three.js 里的约定一致。
import bpy
import bmesh
import math
import os
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
OUT = os.path.join(ROOT, "public", "models", "kart.glb")


# ---------------------------------------------------------------- 基础工具
def srgb(hexv):
    """sRGB 十六进制 -> 线性色（Blender / glTF 的 baseColor 都是线性的）"""
    def f(c):
        c = c / 255.0
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return (f((hexv >> 16) & 255), f((hexv >> 8) & 255), f(hexv & 255))


def make_material(name, hexv, rough=0.4, metal=0.0, coat=0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes.get("Principled BSDF")
    b.inputs["Base Color"].default_value = (*srgb(hexv), 1.0)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    # 清漆层：车漆的关键，glTF 会导出成 KHR_materials_clearcoat
    if coat > 0 and "Coat Weight" in b.inputs:
        b.inputs["Coat Weight"].default_value = coat
        b.inputs["Coat Roughness"].default_value = 0.04
    return m


def activate(ob):
    bpy.ops.object.select_all(action="DESELECT")
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob


def apply_all_mods(ob):
    activate(ob)
    for mod in list(ob.modifiers):
        bpy.ops.object.modifier_apply(modifier=mod.name)


def finish(ob, mat, bevel=0.0, bevel_seg=3, smooth=True):
    """赋材质 + 倒角 + 平滑着色"""
    ob.data.materials.append(mat)
    if bevel > 0:
        m = ob.modifiers.new("bev", "BEVEL")
        m.width = bevel
        m.segments = bevel_seg
        m.limit_method = "ANGLE"
        m.angle_limit = math.radians(35)
        apply_all_mods(ob)
    if smooth:
        activate(ob)
        try:
            bpy.ops.object.shade_auto_smooth(angle=math.radians(38))
        except Exception:
            bpy.ops.object.shade_smooth()
    return ob


def new_obj(name, verts, faces, mat, smooth=True):
    me = bpy.data.meshes.new(name)
    me.from_pydata(verts, [], faces)
    me.validate()
    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(me)
    bm.free()
    ob = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(ob)
    return finish(ob, mat, smooth=smooth)


def superellipse(hw, zc, h, n=20, e=3.4):
    """圆角矩形截面，e 越大越方"""
    pts = []
    for i in range(n):
        t = 2.0 * math.pi * i / n
        c, s = math.cos(t), math.sin(t)
        x = hw * math.copysign(abs(c) ** (2.0 / e), c)
        z = (h * 0.5) * math.copysign(abs(s) ** (2.0 / e), s)
        pts.append((x, zc + z))
    return pts


def loft(name, sections, mat, cap0=True, cap1=True, smooth=True):
    """sections = [(y, [(x,z), ...]), ...]，所有截面点数必须一致"""
    n = len(sections[0][1])
    verts = []
    for y, pts in sections:
        for x, z in pts:
            verts.append((x, y, z))
    faces = []
    for s in range(len(sections) - 1):
        a, b = s * n, (s + 1) * n
        for i in range(n):
            j = (i + 1) % n
            faces.append((a + i, a + j, b + j, b + i))
    if cap0:
        y0, pts0 = sections[0]
        c = len(verts)
        verts.append((0.0, y0, sum(p[1] for p in pts0) / n))
        for i in range(n):
            faces.append((c, (i + 1) % n, i))
    if cap1:
        y1, pts1 = sections[-1]
        c = len(verts)
        verts.append((0.0, y1, sum(p[1] for p in pts1) / n))
        a = (len(sections) - 1) * n
        for i in range(n):
            faces.append((c, a + i, a + (i + 1) % n))
    return new_obj(name, verts, faces, mat, smooth)


def box(name, size, loc, mat, bevel=0.0, rot=(0, 0, 0), smooth=True):
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=loc)
    ob = bpy.context.object
    ob.name = name
    ob.scale = size
    ob.rotation_euler = rot
    activate(ob)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    return finish(ob, mat, bevel=bevel, smooth=smooth)


def cyl(name, r, depth, loc, mat, axis="Z", segs=24, rot=None, bevel=0.0):
    bpy.ops.mesh.primitive_cylinder_add(vertices=segs, radius=r, depth=depth, location=loc)
    ob = bpy.context.object
    ob.name = name
    if axis == "X":
        ob.rotation_euler = (0.0, math.pi / 2.0, 0.0)
    elif axis == "Y":
        ob.rotation_euler = (math.pi / 2.0, 0.0, 0.0)
    if rot:
        ob.rotation_euler = rot
    activate(ob)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    return finish(ob, mat, bevel=bevel)


def tube(name, p0, p1, r, mat, segs=12, bevel=0.0):
    p0, p1 = Vector(p0), Vector(p1)
    d = p1 - p0
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=segs, radius=r, depth=d.length, location=(p0 + p1) * 0.5
    )
    ob = bpy.context.object
    ob.name = name
    ob.rotation_mode = "QUATERNION"
    ob.rotation_quaternion = d.to_track_quat("Z", "Y")
    activate(ob)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    return finish(ob, mat, bevel=bevel)


def sphere(name, r, loc, mat, scale=(1, 1, 1), segs=32, rings=18):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=segs, ring_count=rings, radius=r, location=loc)
    ob = bpy.context.object
    ob.name = name
    ob.scale = scale
    activate(ob)
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    return finish(ob, mat)


# ---------------------------------------------------------------- 场景
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.scene.unit_settings.system = "METRIC"

MAT_BODY = make_material("KartBody", 0xE63946, rough=0.26, metal=0.30, coat=1.0)
MAT_ACCENT = make_material("KartAccent", 0xF2F4F7, rough=0.32, metal=0.08, coat=0.7)
MAT_DARK = make_material("KartDark", 0x24272C, rough=0.62, metal=0.20)
MAT_METAL = make_material("KartMetal", 0xD7DBE1, rough=0.20, metal=1.0)
MAT_HELMET = make_material("KartHelmet", 0x37D3FF, rough=0.16, metal=0.10, coat=1.0)
MAT_VISOR = make_material("KartVisor", 0x0B0F14, rough=0.06, metal=0.55, coat=1.0)

parts = []

# ---------------- 主车体：沿 Y 轴放样，前窄后宽 ----------------
tub = [
    (-1.45, superellipse(0.10, 0.40, 0.10)),
    (-1.41, superellipse(0.20, 0.40, 0.18)),
    (-1.30, superellipse(0.28, 0.41, 0.24)),
    (-1.06, superellipse(0.42, 0.42, 0.33)),
    (-0.76, superellipse(0.52, 0.45, 0.42)),
    (-0.46, superellipse(0.60, 0.46, 0.48)),
    (-0.10, superellipse(0.64, 0.47, 0.50)),
    (0.36, superellipse(0.64, 0.47, 0.50)),
    (0.82, superellipse(0.62, 0.46, 0.48)),
    (1.16, superellipse(0.55, 0.44, 0.44)),
    (1.40, superellipse(0.40, 0.42, 0.37)),
]
body = loft("Body", tub, MAT_BODY, smooth=True)
parts.append(body)

# ---------------- 座舱开口：布尔挖洞 ----------------
bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.24, 0.86))
cutter = bpy.context.object
cutter.name = "Cutter"
cutter.scale = (0.68, 1.08, 0.80)
activate(cutter)
bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)

activate(body)
boo = body.modifiers.new("cockpit", "BOOLEAN")
boo.operation = "DIFFERENCE"
boo.object = cutter
boo.solver = "EXACT"
try:
    bpy.ops.object.modifier_apply(modifier=boo.name)
except Exception as exc:
    print("BOOLEAN FAILED:", exc)
    body.modifiers.remove(boo)
bpy.data.objects.remove(cutter, do_unlink=True)

# 座舱内衬（深色地板，避免露出车漆色）
parts.append(box("CockpitFloor", (0.665, 1.06, 0.05), (0.0, 0.24, 0.505), MAT_DARK, bevel=0.012))

# ---------------- 座椅 ----------------
parts.append(
    box("SeatBase", (0.54, 0.46, 0.10), (0.0, 0.52, 0.56), MAT_DARK, bevel=0.035)
)
parts.append(
    box(
        "SeatBack",
        (0.52, 0.12, 0.52),
        (0.0, 0.70, 0.80),
        MAT_DARK,
        bevel=0.045,
        rot=(math.radians(-16), 0, 0),
    )
)
for sx in (-1, 1):
    parts.append(
        box(
            f"SeatBolster{'L' if sx < 0 else 'R'}",
            (0.09, 0.40, 0.22),
            (sx * 0.27, 0.60, 0.68),
            MAT_DARK,
            bevel=0.035,
            rot=(math.radians(-10), 0, 0),
        )
    )

# ---------------- 侧箱 ----------------
pod = [
    (-0.32, superellipse(0.095, 0.42, 0.24)),
    (-0.10, superellipse(0.115, 0.44, 0.33)),
    (0.40, superellipse(0.115, 0.44, 0.34)),
    (0.86, superellipse(0.105, 0.44, 0.32)),
    (1.06, superellipse(0.075, 0.43, 0.25)),
]
for sx in (-1, 1):
    p = loft(f"Sidepod{'L' if sx < 0 else 'R'}", pod, MAT_ACCENT)
    p.location.x = sx * 0.585
    parts.append(p)
    # 进气口：侧箱前端的黑色凹槽
    parts.append(
        box(
            f"Intake{'L' if sx < 0 else 'R'}",
            (0.17, 0.05, 0.20),
            (sx * 0.585, -0.325, 0.43),
            MAT_DARK,
            bevel=0.018,
        )
    )
    # 侧箱外侧一道细长车身色饰线（贴在白色侧箱表面）
    parts.append(
        box(
            f"PodLine{'L' if sx < 0 else 'R'}",
            (0.028, 0.86, 0.035),
            (sx * 0.697, 0.30, 0.47),
            MAT_BODY,
            bevel=0.006,
        )
    )
# ---------------- 车头：白色饰条 + 前翼 ----------------
stripe = [
    (-1.29, superellipse(0.050, 0.505, 0.030)),
    (-1.06, superellipse(0.095, 0.575, 0.030)),
    (-0.76, superellipse(0.135, 0.652, 0.030)),
    (-0.46, superellipse(0.165, 0.692, 0.030)),
    (-0.14, superellipse(0.175, 0.714, 0.030)),
]
parts.append(loft("NoseStripe", stripe, MAT_ACCENT))

# 前翼主翼面 + 端板
parts.append(box("FrontWing", (1.30, 0.18, 0.07), (0.0, -1.34, 0.30), MAT_ACCENT, bevel=0.02))
for sx in (-1, 1):
    parts.append(
        box(
            f"FrontWingPlate{'L' if sx < 0 else 'R'}",
            (0.05, 0.22, 0.17),
            (sx * 0.63, -1.33, 0.315),
            MAT_ACCENT,
            bevel=0.016,
        )
    )
    parts.append(
        tube(
            f"FrontWingStrut{'L' if sx < 0 else 'R'}",
            (sx * 0.30, -1.24, 0.29),
            (sx * 0.28, -1.04, 0.38),
            0.028,
            MAT_DARK,
            segs=10,
        )
    )

# 底盘护板：从侧面看不会露出「空心」，也压住车身下缘
parts.append(box("UnderTray", (1.14, 2.34, 0.05), (0.0, -0.02, 0.185), MAT_DARK, bevel=0.02))

# ---------------- 尾部：尾翼 + 保险杠 + 排气 ----------------
parts.append(
    box(
        "RearWing",
        (1.50, 0.36, 0.05),
        (0.0, 1.16, 1.06),
        MAT_ACCENT,
        bevel=0.018,
        rot=(math.radians(-8), 0, 0),
    )
)
for sx in (-1, 1):
    parts.append(
        box(
            f"RearWingPlate{'L' if sx < 0 else 'R'}",
            (0.045, 0.42, 0.22),
            (sx * 0.73, 1.16, 1.03),
            MAT_ACCENT,
            bevel=0.014,
        )
    )
    parts.append(
        box(
            f"RearWingStrut{'L' if sx < 0 else 'R'}",
            (0.05, 0.10, 0.34),
            (sx * 0.34, 1.12, 0.89),
            MAT_DARK,
            bevel=0.012,
        )
    )
# 下层梁翼
parts.append(box("BeamWing", (1.18, 0.18, 0.04), (0.0, 1.24, 0.80), MAT_DARK, bevel=0.012))

# 后保险杠
parts.append(box("RearBumper", (1.26, 0.13, 0.13), (0.0, 1.42, 0.46), MAT_DARK, bevel=0.04))

# 排气：金属管 + 黑色管口
for sx in (-1, 1):
    parts.append(
        cyl(
            f"Exhaust{'L' if sx < 0 else 'R'}",
            0.072,
            0.30,
            (sx * 0.30, 1.42, 0.60),
            MAT_METAL,
            axis="Y",
            segs=20,
        )
    )
    parts.append(
        cyl(
            f"ExhaustTip{'L' if sx < 0 else 'R'}",
            0.058,
            0.02,
            (sx * 0.30, 1.565, 0.60),
            MAT_DARK,
            axis="Y",
            segs=20,
        )
    )

# 尾部扩散器鳍片
for i, fx in enumerate((-0.26, 0.0, 0.26)):
    parts.append(
        box(f"Diffuser{i}", (0.028, 0.44, 0.16), (fx, 1.16, 0.20), MAT_DARK, bevel=0.008)
    )

# ---------------- 方向盘 ----------------
parts.append(tube("SteerColumn", (0.0, -0.06, 0.66), (0.0, -0.30, 0.88), 0.035, MAT_DARK, segs=12))
bpy.ops.mesh.primitive_torus_add(
    major_radius=0.145,
    minor_radius=0.028,
    major_segments=32,
    minor_segments=10,
    location=(0.0, -0.31, 0.90),
    rotation=(math.radians(58), 0.0, 0.0),
)
sw = bpy.context.object
sw.name = "SteeringWheel"
finish(sw, MAT_DARK)
parts.append(sw)
# 轮毂
parts.append(cyl("SteerHub", 0.05, 0.05, (0.0, -0.31, 0.90), MAT_DARK, axis="Y", segs=16, rot=(math.radians(58), 0, 0)))

# ---------------- 车手 ----------------
parts.append(box("DriverTorso", (0.40, 0.30, 0.44), (0.0, 0.45, 0.84), MAT_ACCENT, bevel=0.09))
# 胸前一道车身色条纹，避免车手整块白
parts.append(box("SuitStripe", (0.10, 0.02, 0.30), (0.0, 0.295, 0.86), MAT_BODY, bevel=0.008))
for sx in (-1, 1):
    parts.append(
        sphere(
            f"Shoulder{'L' if sx < 0 else 'R'}",
            0.105,
            (sx * 0.185, 0.40, 0.99),
            MAT_ACCENT,
            segs=20,
            rings=12,
        )
    )
    # 手臂分两段：肩 -> 肘 -> 手，比一根直管子自然
    parts.append(
        tube(
            f"UpperArm{'L' if sx < 0 else 'R'}",
            (sx * 0.185, 0.39, 0.99),
            (sx * 0.225, 0.04, 0.93),
            0.045,
            MAT_ACCENT,
            segs=12,
        )
    )
    parts.append(
        tube(
            f"ForeArm{'L' if sx < 0 else 'R'}",
            (sx * 0.225, 0.04, 0.93),
            (sx * 0.13, -0.26, 0.90),
            0.042,
            MAT_ACCENT,
            segs=12,
        )
    )
    # 手套
    parts.append(sphere(f"Glove{'L' if sx < 0 else 'R'}", 0.056, (sx * 0.13, -0.28, 0.90), MAT_DARK, segs=16, rings=10))

# 脖子 + 头盔
parts.append(cyl("Neck", 0.07, 0.13, (0.0, 0.40, 1.06), MAT_DARK, segs=16))
parts.append(sphere("Helmet", 0.17, (0.0, 0.38, 1.20), MAT_HELMET, scale=(1.0, 1.06, 1.02)))

# 面罩：取一个比头盔略大的球壳、只留前半部分，加厚后贴合在脸上
bpy.ops.mesh.primitive_uv_sphere_add(
    radius=0.172, location=(0.0, 0.38, 1.205), segments=32, ring_count=18
)
visor = bpy.context.object
visor.name = "Visor"
visor.scale = (1.03, 1.02, 0.52)
activate(visor)
bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
vbm = bmesh.new()
vbm.from_mesh(visor.data)
vbm.verts.ensure_lookup_table()
bmesh.ops.delete(vbm, geom=[v for v in vbm.verts if v.co.y > 0.40], context="VERTS")
vbm.to_mesh(visor.data)
vbm.free()
sol = visor.modifiers.new("sol", "SOLIDIFY")
sol.thickness = 0.012
sol.offset = 1.0
apply_all_mods(visor)
finish(visor, MAT_VISOR)
parts.append(visor)

# ---------------------------------------------------------------- 合并 + 导出
bpy.ops.object.select_all(action="DESELECT")
for ob in parts:
    ob.select_set(True)
bpy.context.view_layer.objects.active = body
bpy.ops.object.join()
kart = bpy.context.object
kart.name = "KartBody"
bpy.ops.object.origin_set(type="ORIGIN_CURSOR")
bpy.context.scene.cursor.location = (0.0, 0.0, 0.0)

os.makedirs(os.path.dirname(OUT), exist_ok=True)

bpy.ops.object.select_all(action="SELECT")
bpy.ops.export_scene.gltf(
    filepath=OUT,
    export_format="GLB",
    use_selection=True,
    export_apply=True,
    export_yup=True,
    export_texcoords=False,
    export_normals=True,
    export_materials="EXPORT",
    export_cameras=False,
    export_lights=False,
    export_extras=False,
)

tris = sum(len(p.vertices) - 2 for p in kart.data.polygons)
print(f"KART_EXPORT_OK verts={len(kart.data.vertices)} tris={tris} size={os.path.getsize(OUT)}")
