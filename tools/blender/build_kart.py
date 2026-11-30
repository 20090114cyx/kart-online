# 无界面生成 F1 赛车车身模型（bpy 脚本）
# 用法： blender.exe --background --python build_kart.py
# 预览： 设置环境变量 KART_PREVIEW=1 后再跑，会渲染 4 张检查图到 tools/blender/preview/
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
PREVIEW_DIR = os.path.join(HERE, "preview")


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


def finish(ob, mat, bevel=0.0, bevel_seg=3, smooth=True, smooth_angle=38.0):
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
            bpy.ops.object.shade_auto_smooth(angle=math.radians(smooth_angle))
        except Exception:
            bpy.ops.object.shade_smooth()
    return ob


def new_obj(name, verts, faces, mat, smooth=True, bevel=0.0, smooth_angle=38.0):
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
    return finish(ob, mat, bevel=bevel, smooth=smooth, smooth_angle=smooth_angle)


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


def pod_section(hw, zc, h, n=20, e=3.0, under=0.58):
    """侧箱截面：下半部分向内收，做出 undercut（下缘往里缩）"""
    pts = superellipse(hw, zc, h, n=n, e=e)
    z0 = zc - h * 0.5
    out = []
    for x, z in pts:
        t = max(0.0, min(1.0, (z - z0) / h))
        k = under + (1.0 - under) * min(1.0, t / 0.5)
        out.append((x * k, z))
    return out


def loft(name, sections, mat, cap0=True, cap1=True, smooth=True, smooth_angle=38.0):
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
    return new_obj(name, verts, faces, mat, smooth, smooth_angle=smooth_angle)


def box(name, size, loc, mat, bevel=0.0, rot=(0, 0, 0), smooth=True, seg=3):
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=loc)
    ob = bpy.context.object
    ob.name = name
    ob.scale = size
    ob.rotation_euler = rot
    activate(ob)
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    return finish(ob, mat, bevel=bevel, bevel_seg=seg, smooth=smooth)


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


def torus(name, R, r, loc, mat, major=56, minor=24):
    """水平圆环（躺在 XY 面，绕 Z 轴）：用于 Halo 主环"""
    bpy.ops.mesh.primitive_torus_add(
        location=loc, major_radius=R, minor_radius=r,
        major_segments=major, minor_segments=minor,
    )
    ob = bpy.context.object
    ob.name = name
    return finish(ob, mat)


def wing(name, y_le, z_le, y_te, z_te, hw, t, mat, bevel=0.005):
    """一片翼面：前缘 / 后缘各给一个 (y,z)，沿 X 展开到 ±hw，厚度 t 沿 Z。
    比旋转 box 更好控制「后缘盖住下一片前缘」的重叠量。"""
    verts = [
        (-hw, y_le, z_le + t * 0.5), (-hw, y_le, z_le - t * 0.5),
        (-hw, y_te, z_te - t * 0.5), (-hw, y_te, z_te + t * 0.5),
        (hw, y_le, z_le + t * 0.5), (hw, y_le, z_le - t * 0.5),
        (hw, y_te, z_te - t * 0.5), (hw, y_te, z_te + t * 0.5),
    ]
    faces = [
        (0, 1, 2, 3), (7, 6, 5, 4), (0, 3, 7, 4),
        (1, 5, 6, 2), (0, 4, 5, 1), (2, 6, 7, 3),
    ]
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
    return finish(ob, mat, bevel=bevel, bevel_seg=2)


def plate_x(name, pts_yz, thick, mat, bevel=0.0):
    """把 (y,z) 多边形沿 X 挤出 thick，用于鲨鱼鳍 / 中央吊架这类薄板"""
    n = len(pts_yz)
    hx = thick * 0.5
    verts = [(-hx, y, z) for y, z in pts_yz] + [(hx, y, z) for y, z in pts_yz]
    faces = []
    for i in range(n):
        j = (i + 1) % n
        faces.append((i, j, n + j, n + i))
    faces.append(tuple(range(n - 1, -1, -1)))
    faces.append(tuple(range(n, 2 * n)))
    return new_obj(name, verts, faces, mat, bevel=bevel)


# ---------------------------------------------------------------- 场景
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.scene.unit_settings.system = "METRIC"

MAT_BODY = make_material("KartBody", 0xE63946, rough=0.26, metal=0.30, coat=1.0)
MAT_ACCENT = make_material("KartAccent", 0xF2F4F7, rough=0.32, metal=0.08, coat=0.7)
MAT_DARK = make_material("KartDark", 0x24272C, rough=0.62, metal=0.20)
MAT_METAL = make_material("KartMetal", 0xD7DBE1, rough=0.20, metal=1.0)
MAT_HELMET = make_material("KartHelmet", 0x37D3FF, rough=0.16, metal=0.10, coat=1.0)
MAT_VISOR = make_material("KartVisor", 0x0B0F14, rough=0.06, metal=0.55, coat=1.0)
MAT_CARBON = make_material("KartCarbon", 0x15181C, rough=0.55, metal=0.10)
MAT_LIGHT = make_material("KartLight", 0xC81E1E, rough=0.35)

parts = []

# ================================================================ 单体壳 + 鼻锥
# 沿 Y 放样：前窄后宽、前低后高，最前端收成尖头；e 控制截面圆润程度
TUB = [
    # 鼻尖：截面很薄，下缘 0.185 正好压在主翼上表面（0.17）上方 1.5cm
    (-1.45, 0.040, 0.210, 0.050, 3.0),
    (-1.40, 0.050, 0.216, 0.062, 3.0),
    (-1.33, 0.062, 0.230, 0.080, 3.0),
    (-1.25, 0.075, 0.244, 0.096, 3.0),
    (-1.15, 0.090, 0.256, 0.112, 3.0),
    (-1.00, 0.105, 0.278, 0.130, 3.0),
    (-0.80, 0.125, 0.300, 0.185, 3.0),
    (-0.55, 0.200, 0.325, 0.225, 3.0),
    (-0.40, 0.250, 0.342, 0.280, 3.05),
    (-0.22, 0.310, 0.364, 0.345, 3.2),
    (0.00, 0.340, 0.375, 0.390, 3.2),
    (0.22, 0.335, 0.372, 0.385, 3.2),
    (0.45, 0.305, 0.366, 0.345, 3.1),
    (0.72, 0.245, 0.351, 0.280, 3.0),
    (1.05, 0.165, 0.335, 0.210, 2.8),
]
body = loft("Mono", [(y, superellipse(hw, zc, h, n=24, e=e)) for y, hw, zc, h, e in TUB], MAT_BODY)
parts.append(body)

# 座舱开口：布尔挖掉单体壳上部，前方留出脚踏空间
bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.03, 0.735))
cutter = bpy.context.object
cutter.name = "Cutter"
cutter.scale = (0.60, 0.90, 0.55)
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

# 座舱地板（深色，避免从开口看进去露出车漆色）
parts.append(box("CockpitFloor", (0.58, 0.88, 0.04), (0.0, 0.03, 0.475), MAT_CARBON, bevel=0.01, seg=2))
# 座椅：底板 + 后靠背
parts.append(box("SeatBase", (0.42, 0.36, 0.06), (0.0, 0.30, 0.515), MAT_CARBON, bevel=0.02, seg=2))
parts.append(
    box(
        "SeatBack",
        (0.40, 0.10, 0.34),
        (0.0, 0.40, 0.60),
        MAT_CARBON,
        bevel=0.03,
        rot=(math.radians(20), 0, 0),
        seg=2,
    )
)

# ================================================================ 侧箱
# 外侧面更平（e=7.5）、下缘收得更狠（under=0.34）；尾部一路内收进车身，不留垂直白断面
POD = [
    # y, hw, zc, h, x偏移（尾部向车身中线收）
    (-0.36, 0.150, 0.420, 0.215, 0.000),
    (-0.20, 0.185, 0.424, 0.275, 0.000),
    (0.10, 0.208, 0.424, 0.285, 0.000),
    (0.45, 0.198, 0.420, 0.270, -0.010),
    (0.70, 0.160, 0.412, 0.230, -0.030),
    (0.84, 0.120, 0.404, 0.180, -0.070),
    (0.96, 0.075, 0.398, 0.125, -0.130),
    (1.06, 0.032, 0.392, 0.070, -0.200),
]
for sx in (-1, 1):
    tag = "L" if sx < 0 else "R"
    secs = []
    for y, hw, zc, h, dx in POD:
        pts = pod_section(hw, zc, h, n=20, e=7.5, under=0.34)
        secs.append((y, [(x + sx * dx, z) for x, z in pts]))
    pod = loft(f"Sidepod{tag}", secs, MAT_ACCENT)
    pod.location.x = sx * 0.45
    parts.append(pod)
    # 前端进气口：纯黑开口，比侧箱前脸略小、往前凸 2cm，读起来是「吃进去」的嘴
    parts.append(
        box(f"PodIntake{tag}", (0.160, 0.050, 0.170), (sx * 0.450, -0.355, 0.432), MAT_VISOR,
            bevel=0.014, seg=2)
    )
    # 顶面车身色薄壳：贴合侧箱上半部（z > zc + h*0.25），外沿内缩 1cm、顶面比白壳高 8mm，
    # 侧壁保持白色，红白分界落在顶肩线上；y 从 -0.20 铺到 +0.70
    cap_secs = []
    for y, hw, zc, h, dx in POD:
        if y < -0.20 - 1e-6 or y > 0.70 + 1e-6:
            continue
        z_top = zc + h * 0.5 + 0.008
        z_bot = zc + h * 0.25
        pts = superellipse(hw - 0.010, (z_top + z_bot) * 0.5, z_top - z_bot, n=20, e=7.5)
        cap_secs.append((y, [(x + sx * dx, z) for x, z in pts]))
    cap = loft(f"PodTop{tag}", cap_secs, MAT_BODY)
    cap.location.x = sx * 0.45
    parts.append(cap)
    # 下缘碳黑裙边，强化 undercut
    parts.append(
        box(f"PodSkirt{tag}", (0.050, 0.62, 0.045), (sx * 0.500, 0.100, 0.290), MAT_CARBON,
            bevel=0.006, seg=2)
    )

# ================================================================ 引擎盖 + 进气口
# 一条连续脊线：从座舱后沿 y≈0.24 一路收到尾翼吊架根部 y≈1.22，
# 顶部 0.73 -> 0.57，中途不再断掉（座舱到尾翼之间不能露空洞）
COVER = [
    (0.24, 0.300, 0.545, 0.360),
    (0.45, 0.285, 0.548, 0.375),
    (0.70, 0.245, 0.540, 0.345),
    (0.92, 0.200, 0.525, 0.295),
    (1.10, 0.160, 0.505, 0.235),
    (1.22, 0.110, 0.478, 0.175),
]
parts.append(
    loft("EngineCover", [(y, superellipse(hw, zc, h, n=20, e=2.9)) for y, hw, zc, h in COVER], MAT_BODY)
)

# 尾部变速箱 / 防撞结构：起点 y=1.16 与引擎盖尾端重叠 6cm，
# 末端 y=1.30 直接平切（收口面 z≈0.30~0.49），不再收成圆锥尖
TAIL = [
    (1.16, 0.118, 0.455, 0.185),
    (1.24, 0.112, 0.435, 0.200),
    (1.30, 0.108, 0.415, 0.215),
]
tail = loft("TailBody", [(y, superellipse(hw, zc, h, n=16, e=3.2)) for y, hw, zc, h in TAIL], MAT_BODY)
parts.append(tail)
# 排气口：布尔在收口面上挖洞，再把深色尾管缩进去 3cm（不再是露在外面的银圆盘）
bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=0.050, depth=0.22, location=(0.0, 1.21, 0.430))
exh_cut = bpy.context.object
exh_cut.rotation_euler = (math.pi / 2.0, 0.0, 0.0)
activate(exh_cut)
bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
activate(tail)
eboo = tail.modifiers.new("exhaust", "BOOLEAN")
eboo.operation = "DIFFERENCE"
eboo.object = exh_cut
eboo.solver = "EXACT"
try:
    bpy.ops.object.modifier_apply(modifier=eboo.name)
except Exception as exc:
    print("EXHAUST BOOLEAN FAILED:", exc)
    tail.modifiers.remove(eboo)
bpy.data.objects.remove(exh_cut, do_unlink=True)

# 进气口：沿 Y 放样的锥形（4 截面），前脸大、中段鼓起、尾端收细，顶 0.915 < 0.93
AIRBOX = [
    (0.28, 0.070, 0.760, 0.170),
    (0.36, 0.082, 0.800, 0.230),
    (0.46, 0.078, 0.790, 0.220),
    (0.56, 0.050, 0.755, 0.150),
]
parts.append(
    loft("Airbox", [(y, superellipse(hw, zc, h, n=24, e=2.9)) for y, hw, zc, h in AIRBOX],
         MAT_BODY, smooth_angle=64.0)
)
# 前脸椭圆黑口：压扁的球嵌在进气口前脸上
parts.append(sphere("AirboxMouth", 0.062, (0.0, 0.278, 0.800), MAT_VISOR,
                    scale=(1.0, 0.30, 1.0), segs=24, rings=14))
# 防滚架：碳黑，收小，藏在进气口下面
parts.append(box("RollHoop", (0.24, 0.07, 0.12), (0.0, 0.50, 0.70), MAT_CARBON, bevel=0.03, seg=2))

# ================================================================ 前翼
# 三片厚度统一 0.020；后缘各自盖住下一片前缘约 1.8cm，不再是三层白台阶
parts.append(wing("FrontWingMain", -1.470, 0.142, -1.330, 0.160, 0.780, 0.020, MAT_ACCENT))
parts.append(wing("FrontWingFlap1", -1.348, 0.168, -1.250, 0.194, 0.775, 0.020, MAT_ACCENT))
parts.append(wing("FrontWingFlap2", -1.268, 0.200, -1.198, 0.222, 0.770, 0.020, MAT_ACCENT))
# 端板：前高后低的斜四边形，下缘抬到 0.105 不贴地；y 只到 -1.19，避免插进前轮
FWPLATE = [(-1.480, 0.105), (-1.480, 0.315), (-1.360, 0.300), (-1.190, 0.255), (-1.190, 0.115)]
for sx in (-1, 1):
    tag = "L" if sx < 0 else "R"
    ep = plate_x(f"FrontWingPlate{tag}", FWPLATE, 0.028, MAT_ACCENT, bevel=0.006)
    ep.location.x = sx * 0.768
    parts.append(ep)
    # 端板外侧一条车身色斜条，打破整块白（贴在端板外表面 x=±0.782）
    parts.append(
        box(f"FrontWingStripe{tag}", (0.030, 0.26, 0.040), (sx * 0.782, -1.335, 0.208), MAT_BODY,
            bevel=0.004, rot=(math.radians(4), 0, 0), seg=2)
    )
    # 鼻锥与主翼之间的竖直薄立柱：宽 0.012（Y）、厚 0.030（X），不倾斜
    parts.append(
        plate_x(f"NoseStrut{tag}", [(-1.306, 0.160), (-1.294, 0.160), (-1.294, 0.210), (-1.306, 0.210)],
                0.030, MAT_CARBON, bevel=0.003)
    )
    parts[-1].location.x = sx * 0.055

# ================================================================ 底板 + 扩散器
# 中央龙骨：把单体壳底面和底板连起来，侧面看不会漏空
parts.append(box("Keel", (0.36, 1.30, 0.15), (0.0, 0.10, 0.155), MAT_CARBON, bevel=0.02, seg=2))
# 主底板：圆角薄板放样，前端 28cm 向内斜切（不再是方头硬直角）
FLOOR = [
    (-0.62, 0.300),
    (-0.52, 0.352),
    (-0.42, 0.412),
    (-0.34, 0.450),
    (0.20, 0.450),
    (0.70, 0.450),
    (1.02, 0.450),
    (1.10, 0.440),
]
parts.append(
    loft("Floor", [(y, superellipse(hw, 0.100, 0.030, n=20, e=7.0)) for y, hw in FLOOR], MAT_CARBON)
)
# 底板边缘薄立板：让底板看起来有厚度（只在全宽段，高度降到 4.5cm）
for sx in (-1, 1):
    tag = "L" if sx < 0 else "R"
    parts.append(
        box(f"FloorEdge{tag}", (0.02, 1.08, 0.045), (sx * 0.450, 0.260, 0.115), MAT_CARBON,
            bevel=0.005, seg=2)
    )
    # 底板前外侧延伸板：给侧导流板一个落脚面（F1 底板前缘本来就是宽的）
    parts.append(
        box(f"FloorWing{tag}", (0.26, 0.46, 0.018), (sx * 0.515, -0.245, 0.104), MAT_CARBON,
            bevel=0.006, seg=2)
    )
    # 侧导流板（bargeboard）：前轮后方、侧箱前方的两片竖直碳黑板，外倾 8°
    bb_a = plate_x(f"BargeboardA{tag}",
                   [(-0.415, 0.115), (-0.400, 0.330), (-0.320, 0.345), (-0.230, 0.300), (-0.195, 0.115)],
                   0.018, MAT_CARBON, bevel=0.004)
    bb_a.location = (sx * 0.560, 0.0, 0.0)
    bb_a.rotation_euler = (0.0, sx * math.radians(8), 0.0)
    parts.append(bb_a)
    bb_b = plate_x(f"BargeboardB{tag}",
                   [(-0.245, 0.115), (-0.235, 0.290), (-0.170, 0.300), (-0.080, 0.260), (-0.060, 0.115)],
                   0.018, MAT_CARBON, bevel=0.004)
    bb_b.location = (sx * 0.600, 0.0, 0.0)
    bb_b.rotation_euler = (0.0, sx * math.radians(8), 0.0)
    parts.append(bb_b)
# 尾部上翘的扩散器斜面：加大后正好罩住整个扩散器出口，正后方只剩一条上翘通道
parts.append(
    box("DiffuserRamp", (0.88, 0.44, 0.024), (0.0, 1.07, 0.150), MAT_CARBON,
        bevel=0.008, rot=(math.radians(16), 0, 0), seg=2)
)

# ================================================================ 尾翼
# 主翼面 + 上层翼片，前缘低后缘高（正迎角）；整体压低，最高不超过 1.12
parts.append(
    box("RearWingMain", (1.40, 0.34, 0.040), (0.0, 1.20, 0.950), MAT_ACCENT,
        bevel=0.009, rot=(math.radians(11), 0, 0), seg=2)
)
parts.append(
    box("RearWingUpper", (1.28, 0.19, 0.032), (0.0, 1.17, 1.020), MAT_ACCENT,
        bevel=0.007, rot=(math.radians(26), 0, 0), seg=2)
)
# 端板：白色主体 + 下缘一条碳黑压条（外沿 ±0.698，顶 ≈1.09）
for sx in (-1, 1):
    tag = "L" if sx < 0 else "R"
    parts.append(
        box(f"RearWingPlate{tag}", (0.036, 0.40, 0.24), (sx * 0.680, 1.200, 0.968), MAT_ACCENT,
            bevel=0.010, seg=2)
    )
    parts.append(
        box(f"RearWingStripe{tag}", (0.044, 0.38, 0.05), (sx * 0.680, 1.200, 0.878), MAT_CARBON,
            bevel=0.004, seg=2)
    )
# 中央吊架：鹅颈式碳纤板，从引擎盖脊线平滑上弯，末端压在主翼下表面
PYLON = [
    (0.960, 0.470),
    (1.020, 0.610),
    (1.060, 0.760),
    (1.095, 0.855),
    (1.130, 0.912),
    (1.170, 0.938),
    (1.205, 0.952),
    (1.215, 0.932),
    (1.180, 0.900),
    (1.140, 0.856),
    (1.100, 0.780),
    (1.065, 0.620),
    (1.035, 0.470),
]
parts.append(plate_x("RearWingPylon", PYLON, 0.085, MAT_CARBON))
# 主翼两根碳黑细杆支撑：下端埋进引擎盖 / 尾锥，上端顶到主翼下表面
for sx in (-1, 1):
    tag = "L" if sx < 0 else "R"
    parts.append(
        tube(f"RearWingStrut{tag}", (sx * 0.130, 1.130, 0.550), (sx * 0.185, 1.215, 0.950),
             0.014, MAT_CARBON, segs=10)
    )
# 下层梁翼：一根薄翼片（无端板），两根细吊架从尾锥接到翼端
parts.append(
    box("BeamWing", (0.88, 0.18, 0.028), (0.0, 1.26, 0.640), MAT_CARBON,
        bevel=0.006, rot=(math.radians(10), 0, 0), seg=2)
)
for sx in (-1, 1):
    tag = "L" if sx < 0 else "R"
    parts.append(
        tube(f"BeamWingHanger{tag}", (sx * 0.125, 1.22, 0.44), (sx * 0.30, 1.26, 0.64),
             0.012, MAT_CARBON, segs=10)
    )

# ================================================================ 排气
# 深色尾管整个缩进尾锥收口面以内（末端 y=1.268，比收口面 1.30 深 3.2cm）
parts.append(cyl("Exhaust", 0.045, 0.16, (0.0, 1.188, 0.430), MAT_DARK, axis="Y", segs=24))
# 尾灯：贴在收口面下半部（y≈1.297）
parts.append(box("TailLight", (0.055, 0.02, 0.055), (0.0, 1.297, 0.335), MAT_LIGHT, bevel=0.006, seg=2))

# ================================================================ Halo
# 完整圆环：主半径 0.32、管半径 0.020，水平躺在 XY 面，圆心 (0, 0.02, 0.855)
# 环内半径 0.30 > 头盔水平半径 0.164 + 圆心偏移 0.02，不会切到头盔
parts.append(torus("HaloRing", 0.32, 0.020, (0.0, 0.02, 0.855), MAT_CARBON, major=56, minor=24))
# 中央前支柱：从环前端 (0,-0.30,0.855) 垂直向下接到单体壳
parts.append(tube("HaloPillar", (0.0, -0.300, 0.855), (0.0, -0.320, 0.560), 0.018, MAT_CARBON, segs=24))

# ================================================================ 悬挂
# 前：上下叉臂各两根管 + 推杆；末端插进轮毂（x≈0.775）
for sx in (-1, 1):
    tag = "L" if sx < 0 else "R"
    # 前上叉臂（内端埋进鼻锥侧面，不再从车身表面冒出「爪尖」；外端/轮心不动）
    parts.append(tube(f"FUpF{tag}", (sx * 0.115, -0.590, 0.320), (sx * 0.775, -0.885, 0.395), 0.018, MAT_CARBON, segs=10))
    parts.append(tube(f"FUpR{tag}", (sx * 0.080, -0.710, 0.312), (sx * 0.775, -0.845, 0.395), 0.018, MAT_CARBON, segs=10))
    # 前下叉臂
    parts.append(tube(f"FLoF{tag}", (sx * 0.145, -0.590, 0.262), (sx * 0.775, -0.885, 0.245), 0.018, MAT_CARBON, segs=10))
    parts.append(tube(f"FLoR{tag}", (sx * 0.095, -0.710, 0.268), (sx * 0.775, -0.845, 0.245), 0.018, MAT_CARBON, segs=10))
    # 前推杆
    parts.append(tube(f"FPush{tag}", (sx * 0.755, -0.875, 0.255), (sx * 0.110, -0.605, 0.330), 0.016, MAT_CARBON, segs=10))
    # 前 upright（轴沿 X，插进轮毂）
    parts.append(cyl(f"FHub{tag}", 0.070, 0.075, (sx * 0.775, -0.865, 0.320), MAT_CARBON, axis="X", segs=16))
    # 前刹车导风罩：藏在轮胎内侧，不穿出胎面
    parts.append(
        box(f"FBrakeDuct{tag}", (0.10, 0.20, 0.22), (sx * 0.700, -0.860, 0.300), MAT_CARBON,
            bevel=0.03, seg=3)
    )
    # 后上叉臂
    parts.append(tube(f"RUpF{tag}", (sx * 0.20, 0.70, 0.425), (sx * 0.795, 0.895, 0.395), 0.018, MAT_CARBON, segs=10))
    parts.append(tube(f"RUpR{tag}", (sx * 0.20, 0.82, 0.405), (sx * 0.795, 0.945, 0.395), 0.018, MAT_CARBON, segs=10))
    # 后下叉臂
    parts.append(tube(f"RLoF{tag}", (sx * 0.20, 0.70, 0.255), (sx * 0.795, 0.895, 0.245), 0.018, MAT_CARBON, segs=10))
    parts.append(tube(f"RLoR{tag}", (sx * 0.20, 0.82, 0.240), (sx * 0.795, 0.945, 0.245), 0.018, MAT_CARBON, segs=10))
    # 后推杆
    parts.append(tube(f"RPush{tag}", (sx * 0.775, 0.905, 0.255), (sx * 0.29, 0.74, 0.445), 0.016, MAT_CARBON, segs=10))
    # 后 upright
    parts.append(cyl(f"RHub{tag}", 0.070, 0.075, (sx * 0.795, 0.905, 0.320), MAT_CARBON, axis="X", segs=16))

# ================================================================ 后视镜
# 细碳黑支杆 + 小椭圆镜壳（白）+ 深色镜面，不再是两颗红骰子
for sx in (-1, 1):
    tag = "L" if sx < 0 else "R"
    parts.append(tube(f"MirrorStalk{tag}", (sx * 0.320, -0.095, 0.545), (sx * 0.395, -0.100, 0.650),
                      0.008, MAT_CARBON, segs=8))
    parts.append(sphere(f"Mirror{tag}", 0.030, (sx * 0.400, -0.100, 0.660), MAT_ACCENT,
                        scale=(1.0, 0.60, 0.75), segs=20, rings=12))
    parts.append(sphere(f"MirrorGlass{tag}", 0.021, (sx * 0.400, -0.090, 0.660), MAT_VISOR,
                        scale=(1.0, 0.50, 0.80), segs=18, rings=10))

# ================================================================ 座舱头枕
# 头盔左右 + 后方深色软垫，把座舱口填满，不让头盔悬空
parts.append(box("HeadrestBack", (0.44, 0.14, 0.26), (0.0, 0.275, 0.675), MAT_CARBON, bevel=0.05, seg=3))
for sx in (-1, 1):
    tag = "L" if sx < 0 else "R"
    parts.append(
        box(f"Headrest{tag}", (0.095, 0.30, 0.22), (sx * 0.205, 0.135, 0.665), MAT_CARBON,
            bevel=0.04, seg=3)
    )

# ================================================================ 车手（半躺）
# 躯干：从髋部 y≈0.34,z≈0.49 斜靠到肩部 y≈0.03,z≈0.70
parts.append(
    box("DriverTorso", (0.32, 0.22, 0.40), (0.0, 0.185, 0.595), MAT_ACCENT,
        bevel=0.08, rot=(math.radians(52), 0, 0), seg=3)
)
# 胸前一道车身色条纹
parts.append(
    box("SuitStripe", (0.085, 0.02, 0.24), (0.0, 0.045, 0.675), MAT_BODY,
        bevel=0.006, rot=(math.radians(52), 0, 0), seg=2)
)
for sx in (-1, 1):
    tag = "L" if sx < 0 else "R"
    parts.append(sphere(f"Shoulder{tag}", 0.068, (sx * 0.185, 0.045, 0.650), MAT_ACCENT, segs=18, rings=12))
    # 上臂：肩 -> 肘（袖子收细）
    parts.append(tube(f"UpperArm{tag}", (sx * 0.185, 0.040, 0.650), (sx * 0.195, -0.045, 0.622), 0.043, MAT_ACCENT, segs=12))
    # 前臂：肘 -> 手
    parts.append(tube(f"ForeArm{tag}", (sx * 0.195, -0.045, 0.622), (sx * 0.122, -0.135, 0.612), 0.040, MAT_ACCENT, segs=12))
    # 袖口一圈深色
    parts.append(tube(f"Cuff{tag}", (sx * 0.140, -0.112, 0.614), (sx * 0.128, -0.126, 0.613),
                      0.043, MAT_DARK, segs=14))
    # 手套：明确深色
    parts.append(sphere(f"Glove{tag}", 0.054, (sx * 0.110, -0.152, 0.610), MAT_DARK, segs=16, rings=10))

# 脖子 + 头盔
parts.append(cyl("Neck", 0.065, 0.14, (0.0, 0.075, 0.765), MAT_DARK, segs=16))
parts.append(sphere("Helmet", 0.155, (0.0, 0.040, 0.860), MAT_HELMET, scale=(1.0, 1.06, 1.02), segs=30, rings=18))

# 面罩：略大球壳切掉后半 + Solidify，贴合在脸前
bpy.ops.mesh.primitive_uv_sphere_add(radius=0.157, location=(0.0, 0.040, 0.865), segments=30, ring_count=18)
visor = bpy.context.object
visor.name = "Visor"
visor.scale = (1.03, 1.02, 0.55)
activate(visor)
bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
vbm = bmesh.new()
vbm.from_mesh(visor.data)
vbm.verts.ensure_lookup_table()
bmesh.ops.delete(vbm, geom=[v for v in vbm.verts if v.co.y > 0.03], context="VERTS")
vbm.to_mesh(visor.data)
vbm.free()
sol = visor.modifiers.new("sol", "SOLIDIFY")
sol.thickness = 0.010
sol.offset = 1.0
apply_all_mods(visor)
finish(visor, MAT_VISOR)
parts.append(visor)

# ================================================================ 方向盘
# F1 方形小盘 + 两个握把，位置 (0,-0.14,0.62)，略后仰
parts.append(tube("SteerColumn", (0.0, -0.16, 0.575), (0.0, -0.03, 0.520), 0.026, MAT_CARBON, segs=10))
parts.append(
    box("SteerWheel", (0.255, 0.045, 0.155), (0.0, -0.145, 0.620), MAT_CARBON,
        bevel=0.022, rot=(math.radians(-18), 0, 0), seg=3)
)
for sx in (-1, 1):
    tag = "L" if sx < 0 else "R"
    parts.append(
        box(f"SteerGrip{tag}", (0.048, 0.085, 0.105), (sx * 0.128, -0.135, 0.598), MAT_DARK,
            bevel=0.02, rot=(math.radians(-18), 0, 0), seg=3)
    )

# ================================================================ 合并 + 导出
bpy.context.scene.cursor.location = (0.0, 0.0, 0.0)
bpy.ops.object.select_all(action="DESELECT")
for ob in parts:
    ob.select_set(True)
bpy.context.view_layer.objects.active = body
bpy.ops.object.join()
kart = bpy.context.object
kart.name = "KartBody"
bpy.ops.object.origin_set(type="ORIGIN_CURSOR")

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
bb = [kart.matrix_world @ Vector(c) for c in kart.bound_box]
bmin = Vector((min(v.x for v in bb), min(v.y for v in bb), min(v.z for v in bb)))
bmax = Vector((max(v.x for v in bb), max(v.y for v in bb), max(v.z for v in bb)))
print(
    f"KART_EXPORT_OK verts={len(kart.data.vertices)} tris={tris} size={os.path.getsize(OUT)} "
    f"bbox=({bmin.x:.3f},{bmin.y:.3f},{bmin.z:.3f})..({bmax.x:.3f},{bmax.y:.3f},{bmax.z:.3f})"
)


# ================================================================ 预览渲染（可选）
# 设置 KART_PREVIEW=1 才会跑：三点光 + 灰背景 + 地平面，4 个角度
def aim_at(ob, target):
    d = Vector(target) - ob.location
    ob.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()


def preview_render():
    scene = bpy.context.scene
    os.makedirs(PREVIEW_DIR, exist_ok=True)

    # 地平面（只在预览里出现，导出已经完成）
    bpy.ops.mesh.primitive_plane_add(size=16, location=(0, 0, 0))
    ground = bpy.context.object
    ground.name = "PreviewGround"
    ground.data.materials.append(make_material("PreviewGround", 0x8C9199, rough=0.9))

    # 预览用的占位轮胎（不参与导出，只为看清比例和穿插）
    tire_mat = make_material("PreviewTire", 0x1B1C1E, rough=0.85)
    rim_mat = make_material("PreviewRim", 0x9AA0A8, rough=0.25, metal=1.0)
    for sx, wy, wx, ww in ((-1, -0.86, 0.86, 0.23), (1, -0.86, 0.86, 0.23),
                           (-1, 0.90, 0.88, 0.33), (1, 0.90, 0.88, 0.33)):
        bpy.ops.mesh.primitive_cylinder_add(vertices=36, radius=0.32, depth=ww, location=(sx * wx, wy, 0.32))
        tw = bpy.context.object
        tw.name = "PreviewTire"
        tw.rotation_euler = (0.0, math.pi / 2.0, 0.0)
        activate(tw)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        tw.data.materials.append(tire_mat)
        bpy.ops.mesh.primitive_cylinder_add(vertices=28, radius=0.185, depth=ww + 0.012, location=(sx * wx, wy, 0.32))
        rw = bpy.context.object
        rw.name = "PreviewRim"
        rw.rotation_euler = (0.0, math.pi / 2.0, 0.0)
        activate(rw)
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        rw.data.materials.append(rim_mat)

    # 世界背景：中灰
    world = bpy.data.worlds.new("PreviewWorld")
    world.use_nodes = True
    scene.world = world
    bgn = world.node_tree.nodes.get("Background")
    bgn.inputs[0].default_value = (0.055, 0.060, 0.070, 1.0)
    bgn.inputs[1].default_value = 1.0

    # 三点光
    def area(name, loc, energy, size):
        bpy.ops.object.light_add(type="AREA", location=loc)
        lt = bpy.context.object
        lt.name = name
        lt.data.energy = energy
        lt.data.size = size
        aim_at(lt, (0.0, 0.0, 0.55))
        return lt

    area("KeyLight", (3.2, -3.6, 3.8), 1100, 3.2)
    area("FillLight", (-3.8, -1.6, 2.2), 380, 4.5)
    area("RimLight", (-1.0, 4.2, 3.2), 750, 2.6)
    area("TopLight", (0.0, 0.0, 5.5), 420, 5.0)

    # 相机
    bpy.ops.object.camera_add(location=(3.6, -3.8, 2.0))
    cam = bpy.context.object
    cam.name = "PreviewCam"
    cam.data.lens = 50
    scene.camera = cam

    scene.render.resolution_x = 1000
    scene.render.resolution_y = 700
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.film_transparent = False

    # 引擎：优先 EEVEE Next，失败退回 Workbench
    engine = None
    for cand in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        try:
            scene.render.engine = cand
            engine = cand
            break
        except Exception:
            continue
    if engine is None:
        scene.render.engine = "BLENDER_WORKBENCH"
        engine = "BLENDER_WORKBENCH"
    if engine != "BLENDER_WORKBENCH":
        try:
            scene.eevee.taa_render_samples = 32
        except Exception:
            pass

    views = [
        ("front34", (4.3, -4.5, 2.4), 50),
        ("rear34", (-4.3, 4.6, 2.5), 50),
        ("side", (5.9, 0.06, 1.00), 50),
        ("top", (0.0, 0.0, 8.2), 50),
        # 游戏追车视角：车后 5.2m、高 1.55m，35mm，和游戏内实际镜头一致
        ("chase", (0.0, 5.2, 1.55), 35),
    ]

    def shoot(eng):
        scene.render.engine = eng
        for name, loc, lens in views:
            cam.location = loc
            cam.data.lens = lens
            if name == "top":
                cam.rotation_euler = (0.0, 0.0, math.pi)
            else:
                aim_at(cam, (0.0, 0.0, 0.55))
            scene.render.filepath = os.path.join(PREVIEW_DIR, f"kart_{name}.png")
            bpy.ops.render.render(write_still=True)

    try:
        shoot(engine)
        print(f"KART_PREVIEW_OK engine={engine} dir={PREVIEW_DIR}")
    except Exception as exc:
        print("PREVIEW EEVEE FAILED:", exc)
        scene.render.engine = "BLENDER_WORKBENCH"
        scene.display.shading.light = "STUDIO"
        scene.display.shading.color_type = "MATERIAL"
        scene.display.shading.show_shadows = True
        scene.display.shading.show_cavity = True
        shoot("BLENDER_WORKBENCH")
        print(f"KART_PREVIEW_OK engine=BLENDER_WORKBENCH dir={PREVIEW_DIR}")


if os.environ.get("KART_PREVIEW") == "1":
    preview_render()

