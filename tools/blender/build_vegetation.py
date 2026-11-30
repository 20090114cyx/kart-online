# 无界面生成赛道两侧的程序化针叶树 / 灌木（bpy 脚本）
# 用法： blender.exe --background --python build_vegetation.py
# 预览： 设置环境变量 VEG_PREVIEW=1 后再跑，会渲染 10 张检查图到 tools/blender/preview/
#
# 坐标约定（Blender）：X = 左右，Y = 前后，Z = 上下（0 是地面）
# 原点在底部中心，所有几何 z >= 0，导出 export_yup=True 后 three.js 里底部贴地。
#
# 造型思路（不是几根圆锥叠起来）：
#   树干 = 带根部外扩、渐细、轻微弯曲的锥形管（环 + 桥接）
#   侧枝 = 从主干分出的锥形管，再分小枝
#   树冠 = 一堆压扁的二十面体「枝叶团」，按分层锥形轮廓摆放，
#          每团独立色相/明度，团内部外亮内暗，团与团接触处压暗
# 明暗全部烘进顶点色（COLOR_0），不贴图。
import bpy
import bmesh
import math
import os
import random
from mathutils import Vector, Euler

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
OUT_DIR = os.path.join(ROOT, "public", "models", "veg")
PREVIEW_DIR = os.path.join(HERE, "preview")


# ---------------------------------------------------------------- 基础工具
def clamp01(x):
    return 0.0 if x < 0.0 else (1.0 if x > 1.0 else x)


def smoothstep(e0, e1, x):
    if e1 == e0:
        return 1.0 if x >= e1 else 0.0
    t = clamp01((x - e0) / (e1 - e0))
    return t * t * (3.0 - 2.0 * t)


def mix(a, b, t):
    t = clamp01(t)
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t)


def hash01(i, j, seed):
    i = int(i)
    j = int(j)
    seed = int(seed) & 0x7FFFFFFF
    n = (i * 374761393 + j * 668265263 + seed * 1442695041) & 0xFFFFFFFF
    n = ((n ^ (n >> 13)) * 1274126177) & 0xFFFFFFFF
    return ((n ^ (n >> 16)) & 0xFFFFFF) / 16777215.0


def vnoise(x, z, seed):
    """二维值噪声，返回 0..1。"""
    xi = math.floor(x)
    zi = math.floor(z)
    xf = x - xi
    zf = z - zi
    u = xf * xf * (3.0 - 2.0 * xf)
    v = zf * zf * (3.0 - 2.0 * zf)
    a = hash01(xi, zi, seed)
    b = hash01(xi + 1, zi, seed)
    c = hash01(xi, zi + 1, seed)
    d = hash01(xi + 1, zi + 1, seed)
    return (a * (1.0 - u) + b * u) * (1.0 - v) + (c * (1.0 - u) + d * u) * v


def fbm(x, z, seed, octaves=3):
    amp = 1.0
    freq = 1.0
    total = 0.0
    norm = 0.0
    for o in range(octaves):
        total += amp * vnoise(x * freq, z * freq, seed + o * 37)
        norm += amp
        amp *= 0.5
        freq *= 2.07
    return total / norm


# ---------------------------------------------------------------- 颜色
# 全部是线性 RGB（顶点色 / glTF COLOR_0 都是线性）。
BARK_DARK = (0.092, 0.065, 0.047)
BARK_MID = (0.130, 0.094, 0.067)
BARK_LIGHT = (0.172, 0.122, 0.088)
BARK_ROOT = (0.055, 0.039, 0.029)
LEAF_DEEP = (0.026, 0.062, 0.028)


def bark_color(p, t, sh, seed):
    """树皮：沿高度 + 朝向斑驳，根部压深，凹缝压深。"""
    ang = math.atan2(p.y, p.x)
    # 竖向条纹：用角度当横坐标，噪声沿树干拉长
    streak = fbm(ang * 1.25 + 4.0, p.z * 1.35, seed, 3)
    # 细碎斑驳
    fine = fbm(p.x * 6.5, p.z * 6.5 + p.y * 3.2, seed + 13, 2)
    f = 0.20 + 0.72 * streak + 0.28 * fine
    c = mix(BARK_DARK, BARK_LIGHT, f)
    if f < 0.5:
        c = mix(BARK_DARK, BARK_MID, f * 2.0)
    else:
        c = mix(BARK_MID, BARK_LIGHT, (f - 0.5) * 2.0)
    # 根部略深
    root = smoothstep(0.24, 0.02, t)
    c = mix(c, BARK_ROOT, root * 0.70)
    # 高处偏灰一点（风化的老枝）
    c = mix(c, (0.150, 0.116, 0.090), smoothstep(0.55, 1.0, t) * 0.30)
    return (c[0] * sh, c[1] * sh, c[2] * sh)


def leaf_base_color(rng):
    """每簇一个独立的色相 / 明度，保证整棵树不是一个色块。"""
    h = rng.uniform(-1.0, 1.0)
    v = rng.uniform(0.66, 1.24)
    vg = rng.uniform(0.82, 1.18)
    r = min(0.130, max(0.052, 0.080 * (1.0 + 0.52 * h) * v))
    g = min(0.300, max(0.160, 0.208 * (1.0 + 0.12 * h) * vg))
    b = min(0.120, max(0.055, 0.073 * (1.0 - 0.46 * h) * v))
    return (r, g, b)


def leaf_color(u, base, contact_ao, ao, seed):
    """簇内部：越靠外越亮，靠内 / 靠下越暗（假 AO）。"""
    ln = max(1e-5, u.length)
    rn = ln  # 位移后的半径，0.7~1.25
    outer = smoothstep(0.44, 1.14, rn)
    up = 0.5 + 0.5 * (u.z / ln)
    mott = 0.86 + 0.28 * vnoise(u.x * 5.1 + seed, u.z * 5.1 + u.y * 2.3, seed + 7)
    f = (0.42 + 0.94 * outer) * (0.87 + 0.27 * up) * mott
    f = min(1.46, f)
    c = (base[0] * f, base[1] * f, base[2] * f)
    # 内部 / 下部再往深绿压一层
    k = clamp01(0.58 * (1.0 - outer) + 0.34 * (1.0 - up))
    c = mix(c, LEAF_DEEP, k * 0.58)
    c = (c[0] * contact_ao * ao, c[1] * contact_ao * ao, c[2] * contact_ao * ao)
    return c


# ---------------------------------------------------------------- 网格构建器
class Builder:
    """把树干 / 枝条 / 叶团都塞进一个 mesh，逐顶点记元数据，最后统一上色。"""

    def __init__(self):
        self.verts = []
        self.faces = []
        self.kind = []      # 0 = 树皮，1 = 叶子
        self.cluster = []   # 叶子所属叶团编号
        self.local = []     # 叶子在叶团局部坐标里的单位向量
        self.t = []         # 树皮沿部件的高度比（0 底 1 顶）
        self.shade = []     # 逐顶点亮度系数
        self.clusters = []  # {'center': Vector, 'r': float, 'col': (r,g,b)}
        self.junctions = [] # (Vector, radius, strength, 作用对象 set)

    def v(self, p, kind, cluster=-1, local=None, t=0.0, shade=1.0):
        self.verts.append(Vector(p))
        self.kind.append(kind)
        self.cluster.append(cluster)
        self.local.append(local)
        self.t.append(t)
        self.shade.append(shade)
        return len(self.verts) - 1


def frames(pts):
    """沿折线生成平行传输标架，避免管子在弯处扭成麻花。"""
    n = len(pts)
    tans = []
    for i in range(n):
        if i == 0:
            t = pts[1] - pts[0]
        elif i == n - 1:
            t = pts[-1] - pts[-2]
        else:
            t = pts[i + 1] - pts[i - 1]
        if t.length < 1e-6:
            t = Vector((0.0, 0.0, 1.0))
        tans.append(t.normalized())
    ref = Vector((0.0, 0.0, 1.0))
    if abs(tans[0].dot(ref)) > 0.92:
        ref = Vector((1.0, 0.0, 0.0))
    side = tans[0].cross(ref)
    if side.length < 1e-6:
        side = Vector((1.0, 0.0, 0.0))
    side.normalize()
    out = []
    for i in range(n):
        t = tans[i]
        s = side - t * side.dot(t)
        if s.length < 1e-5:
            s = t.cross(Vector((0.0, 0.0, 1.0)))
            if s.length < 1e-5:
                s = Vector((1.0, 0.0, 0.0))
        s.normalize()
        u = s.cross(t).normalized()
        out.append((s, u, t))
        side = s
    return out


def add_tube(mb, pts, radii, sides, seed, t0=0.0, t1=1.0, shade=1.0,
             jitter=0.0, lobe_amp=0.0, lobe_n=5, lobe_phase=0.0,
             cap_start=True, cap_end=True):
    """锥形管：一圈圈顶点 + 桥接。根部用 lobe 做外扩的板根。"""
    pts = [Vector(p) for p in pts]
    n = len(pts)
    fr = frames(pts)
    rings = []
    for i in range(n):
        s, u, tan = fr[i]
        r = radii[i]
        row = []
        for k in range(sides):
            a = 2.0 * math.pi * k / sides + 0.22 * i + 0.09 * math.sin(i * 1.7 + seed)
            dirv = s * math.cos(a) + u * math.sin(a)
            rr = r
            if lobe_amp > 0.0 and i < 3:
                # 3~5 条根脊：沿圆周鼓起，越往下越明显
                lobes = max(0.0, math.cos(lobe_n * a + lobe_phase)) ** 2
                rr *= 1.0 + lobe_amp * lobes * (1.0 - i / 3.0)
            if jitter > 0.0:
                rr += (vnoise(a * 1.9 + seed, i * 1.27, seed + 5) - 0.5) * 2.0 * jitter * r
            p = pts[i] + dirv * rr
            tv = t0 + (t1 - t0) * (i / max(1, n - 1))
            sv = shade * (0.93 + 0.14 * vnoise(i * 0.87, k * 1.61, seed + 31))
            row.append(mb.v(p, 0, -1, None, tv, sv))
        rings.append(row)
    for i in range(n - 1):
        a, b = rings[i], rings[i + 1]
        for k in range(sides):
            k2 = (k + 1) % sides
            mb.faces.append((a[k], a[k2], b[k2], b[k]))
    if cap_start:
        mb.faces.append(tuple(reversed(rings[0])))
    if cap_end:
        mb.faces.append(tuple(rings[-1]))
    return rings


ICO_CACHE = {}


def ico_template(subdiv):
    if subdiv in ICO_CACHE:
        return ICO_CACHE[subdiv]
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=subdiv, radius=1.0)
    bm.verts.ensure_lookup_table()
    vs = [v.co.copy() for v in bm.verts]
    fs = [tuple(v.index for v in f.verts) for f in bm.faces]
    bm.free()
    ICO_CACHE[subdiv] = (vs, fs)
    return vs, fs


def add_blob(mb, rng, center, size, tilt, yaw, seed, subdiv=2, droop=0.0, jag=1.0):
    """一团枝叶：压扁的二十面体 + 双频噪声位移。

    低频做整体不规则，高频把轮廓撕出缺口 —— 不然 80 面也还是颗鹅卵石。
    """
    vs, fs = ico_template(subdiv)
    cid = len(mb.clusters)
    col = leaf_base_color(rng)
    mb.clusters.append({
        "center": Vector(center),
        "r": max(size) * 0.92,
        "col": col,
    })
    base = len(mb.verts)
    rot = Euler((tilt, 0.0, yaw), "XYZ").to_matrix()
    c = Vector(center)
    for u in vs:
        n1 = vnoise(u.x * 2.2 + seed * 1.7, u.z * 2.2 + u.y * 1.4, (int(seed * 13.0) + 11) % 89)
        n2 = vnoise(u.x * 5.6 - seed, u.y * 5.6 + u.z * 2.7, (int(seed * 7.0) + 41) % 97)
        nn = 0.74 + 0.42 * n1 + 0.22 * (n2 - 0.5) * jag
        # 外沿往下挂一点：针叶枝不是水平圆盘
        p = Vector((u.x * size[0] * nn, u.y * size[1] * nn, u.z * size[2] * nn))
        p.z -= 0.16 * size[2] * nn * max(0.0, abs(u.y) - 0.35)
        p = rot @ p
        p.z -= droop * (p.x * p.x + p.y * p.y)
        mb.v(p + c, 1, cid, u * nn, 0.0, 1.0)
    for f in fs:
        mb.faces.append(tuple(base + i for i in f))
    return cid


# ---------------------------------------------------------------- 上色 + 建对象
def make_veg_material(name):
    """Principled + 顶点色；Base Color 白，让 COLOR_0 决定颜色。"""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = (1.0, 1.0, 1.0, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.9
    bsdf.inputs["Metallic"].default_value = 0.0
    node = None
    kind = None
    for k in ("ShaderNodeVertexColor", "ShaderNodeAttribute"):
        try:
            node = nt.nodes.new(k)
            kind = k
            break
        except Exception:
            node = None
    if node is not None:
        if kind == "ShaderNodeVertexColor":
            node.layer_name = "Col"
        else:
            node.attribute_name = "Col"
        nt.links.new(node.outputs["Color"], bsdf.inputs["Base Color"])
    return m


def compute_colors(mb, seed):
    n = len(mb.verts)
    cols = [None] * n
    cl = mb.clusters

    # 1) 叶团之间的接触压暗（挨得越近越暗）
    contact = [1.0] * n
    for i in range(n):
        if mb.kind[i] != 1:
            continue
        p = mb.verts[i]
        ci = mb.cluster[i]
        best = 9.9
        for j, c in enumerate(cl):
            if j == ci:
                continue
            d = (p - c["center"]).length - c["r"] * 0.66
            if d < best:
                best = d
        contact[i] = 1.0 - 0.34 * (1.0 - smoothstep(0.0, 0.34, best))

    # 2) 交界处 AO（枝基、干冠交界）
    for i in range(n):
        p = mb.verts[i]
        ao = 1.0
        for jp, jr, js, kinds in mb.junctions:
            if mb.kind[i] not in kinds:
                continue
            d = (p - jp).length
            if d < jr:
                ao *= 1.0 - js * (1.0 - smoothstep(0.0, jr, d))
        if mb.kind[i] == 0:
            cols[i] = bark_color(p, mb.t[i], mb.shade[i] * ao, seed)
        else:
            cols[i] = leaf_color(mb.local[i], cl[mb.cluster[i]]["col"],
                                 contact[i], ao, seed + 3)
    return cols


def normalize_asset(mb, H, R):
    """把整体缩放到目标高度 / 冠幅半径，原点（树干底部中心）保持不动。"""
    xs = [v.x for v in mb.verts]
    ys = [v.y for v in mb.verts]
    zs = [v.z for v in mb.verts]
    maxr = max(max(abs(x) for x in xs), max(abs(y) for y in ys), 1e-4)
    zmin = min(zs)
    zmax = max(zs)
    sr = R / maxr
    sz = H / max(1e-4, zmax - zmin)
    for v in mb.verts:
        v.x *= sr
        v.y *= sr
        v.z = (v.z - zmin) * sz
    for c in mb.clusters:
        c["center"].x *= sr
        c["center"].y *= sr
        c["center"].z = (c["center"].z - zmin) * sz
        c["r"] *= (sr + sz) * 0.5
    mb.junctions = [
        (Vector((p.x * sr, p.y * sr, (p.z - zmin) * sz)), jr * (sr + sz) * 0.5, js, kinds)
        for (p, jr, js, kinds) in mb.junctions
    ]
    return sr, sz


def build_object(mb, name, mat, seed):
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(v) for v in mb.verts], [], mb.faces)
    me.validate(verbose=False)
    if len(me.vertices) != len(mb.verts):
        print(f"  WARN {name}: validate 改了顶点数 {len(mb.verts)} -> {len(me.vertices)}")

    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(me)
    bm.free()
    me.update()

    ob = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(ob)
    ob.data.materials.append(mat)

    # 全平面着色：枝叶团和树干都要读出刻面，不能是软塑料
    for p in me.polygons:
        p.use_smooth = False
    me.update()

    cols = compute_colors(mb, seed)
    attr = me.color_attributes.new(name="Col", type="FLOAT_COLOR", domain="POINT")
    for i in range(len(me.vertices)):
        c = cols[i] if i < len(cols) else (0.5, 0.5, 0.5)
        attr.data[i].color = (c[0], c[1], c[2], 1.0)
    try:
        me.color_attributes.active_color_index = len(me.color_attributes) - 1
        me.color_attributes.render_color_index = len(me.color_attributes) - 1
    except Exception:
        pass
    return ob


# ---------------------------------------------------------------- 针叶树
def trunk_radius(r0, t, rmin=0.045, power=1.15):
    return max(rmin, r0 * (1.0 - 0.90 * t) ** power)


def add_branch(mb, rng, start, direction, length, r0, seed, segments=3,
               twig_len=0.0, twigs=0, droop=0.0, t_base=0.35, sides=5):
    """从主干分出的锥形侧枝，可选再分小枝。"""
    d = Vector(direction).normalized()
    pts = []
    radii = []
    for i in range(segments + 1):
        t = i / segments
        p = Vector(start) + d * (length * t)
        p.z += droop * (t * t) * length
        p += Vector((rng.uniform(-1, 1), rng.uniform(-1, 1), rng.uniform(-0.6, 0.6))) * 0.035 * t
        pts.append(p)
        radii.append(max(0.012, r0 * (1.0 - 0.86 * t)))
    add_tube(mb, pts, radii, sides, seed, t_base, 1.0, shade=0.92,
             jitter=0.10, cap_start=True, cap_end=True)
    mb.junctions.append((Vector(start), r0 * 2.6, 0.55, {0}))

    tips = []
    for k in range(twigs):
        t = 0.55 + 0.33 * k
        base = Vector(start) + d * (length * t)
        base.z += droop * (t * t) * length
        ang = rng.uniform(-0.9, 0.9)
        side = d.cross(Vector((0.0, 0.0, 1.0)))
        if side.length < 1e-4:
            side = Vector((1.0, 0.0, 0.0))
        side.normalize()
        nd = (d + side * ang + Vector((0.0, 0.0, rng.uniform(-0.15, 0.45)))).normalized()
        ln = twig_len * rng.uniform(0.75, 1.15)
        p1 = base + nd * ln * 0.55
        p2 = base + nd * ln
        p2.z -= 0.10 * ln
        add_tube(mb, [base, p1, p2], [r0 * 0.42, r0 * 0.26, 0.010], 4, seed + k * 17,
                 t_base + 0.2, 1.0, shade=0.90, jitter=0.12)
        mb.junctions.append((base, r0 * 1.5, 0.40, {0}))
        tips.append(p2)
    return pts[-1], tips


def add_layer(mb, rng, cx, cy, z, ring_r, count, cs, subdiv, seed,
              tilt_deg=24.0, droop=0.0, phase=0.0, zjit=0.0, inner=2):
    """一层枝叶团：绕轴摆一圈。

    每团都是「沿半径拉长的扁喷泉」：外端下垂、内端抬起，
    多团相互压着就成了一道羽毛状的枝条层，而不是一圈圆盘。
    """
    made = 0
    for i in range(count):
        a = phase + 2.0 * math.pi * i / count + rng.uniform(-0.35, 0.35) * (2.0 * math.pi / count)
        rad = ring_r * rng.uniform(0.70, 1.12)
        s = cs * rng.uniform(0.72, 1.30)
        ctr = Vector((cx + math.cos(a) * rad, cy + math.sin(a) * rad,
                      z + rng.uniform(-zjit, zjit)))
        tilt = -math.radians(tilt_deg * rng.uniform(0.45, 1.55))
        add_blob(mb, rng, ctr, (s * 0.95, s * 1.18, s * 0.70),
                 tilt, a - math.pi * 0.5 + rng.uniform(-0.50, 0.50),
                 seed + i * 3.7, subdiv, droop=droop * rng.uniform(0.6, 1.4), jag=1.5)
        made += 1
    # 内圈补团：不然从侧面能透过树冠看到树干，整棵树像空心
    for k in range(inner):
        a = rng.uniform(0, 6.28)
        rad = ring_r * rng.uniform(0.08, 0.44)
        s = cs * rng.uniform(0.52, 0.82)
        ctr = Vector((cx + math.cos(a) * rad, cy + math.sin(a) * rad,
                      z - cs * rng.uniform(0.05, 0.45)))
        add_blob(mb, rng, ctr, (s * 0.98, s * 1.10, s * 0.76),
                 -math.radians(rng.uniform(0, 26)), a,
                 seed + 300 + k * 3.1, 1, droop=0.10, jag=1.4)
        made += 1
    return made


def add_apex(mb, rng, cx, cy, z, size, seed):
    add_blob(mb, rng, Vector((cx, cy, z)), (size * 0.62, size * 0.62, size * 1.70),
             math.radians(rng.uniform(-14, 14)), rng.uniform(0, 6.28), seed, 2, jag=1.4)


def conifer_body(mb, rng, H, z0, layers, counts, exp, R, seed,
                 cs_factor=0.42, tilt=18.0, subdiv_big=2, subdiv_small=1,
                 subdiv_layers=4, droop=0.0, trunk_r0=0.42):
    """通用针叶树干 + 树冠。树冠半径按 (1-t)^exp 收，越上越小。"""
    # 树干：非均匀分段，根部密一点
    ts = [0.0, 0.012, 0.045, 0.10, 0.18, 0.30, 0.45, 0.62, 0.78, 0.90, 1.0]
    pts = []
    radii = []
    bx = rng.uniform(0.10, 0.20)
    by = rng.uniform(-0.16, 0.16)
    for i, t in enumerate(ts):
        z = t * H
        # 轻微 S 弯，不能是根直棍
        x = bx * (math.sin(t * 2.3 + 0.4) * t ** 1.15) + 0.035 * math.sin(t * 9.0)
        y = by * (math.sin(t * 1.7 + 1.9) * t ** 1.15)
        pts.append(Vector((x, y, z)))
        radii.append(trunk_radius(trunk_r0, t))
    # 根部外扩
    radii[0] = trunk_r0 * 1.34
    radii[1] = trunk_r0 * 1.02
    add_tube(mb, pts, radii, 6, seed, 0.0, 1.0, shade=1.0,
             jitter=0.055, lobe_amp=0.62, lobe_n=5, lobe_phase=rng.uniform(0, 6.28))

    def crown_r(z):
        tt = clamp01((z - z0) / max(1e-6, H - z0))
        return R * max(0.0, 1.0 - tt) ** exp

    # 一级侧枝 4 根（含小枝），长度限制在树冠里，别戳出来当天线
    for b in range(4):
        tb = 0.30 + 0.16 * b + rng.uniform(-0.03, 0.03)
        if tb > 0.86:
            tb = 0.86
        idx = min(len(pts) - 1, max(1, int(tb * (len(pts) - 1))))
        start = pts[idx].copy()
        a = rng.uniform(0, 2.0 * math.pi)
        d = Vector((math.cos(a), math.sin(a), rng.uniform(-0.18, 0.22)))
        ln = max(0.40, crown_r(start.z) * rng.uniform(0.40, 0.55))
        add_branch(mb, rng, start, d, ln, max(0.045, trunk_radius(trunk_r0, tb) * 0.45),
                   seed + b * 23, segments=3, twig_len=ln * 0.34, twigs=1,
                   droop=-0.10 if droop < 0 else 0.06, t_base=0.4)

    # 树冠分层：t 往上变密（圆锥越上越细，层距要跟着缩，否则顶层是一串浮空小圆盘）
    zspan = H - z0
    prev_z = z0
    for li in range(layers):
        u = (li + 0.5) / layers
        t = 1.0 - (1.0 - u) ** 1.55
        z = z0 + zspan * t
        spacing = max(0.05, z - prev_z)
        prev_z = z
        prof = max(0.0, 1.0 - t) ** exp
        r = R * prof * rng.uniform(0.94, 1.06)
        # 簇小、数量多：整层读起来是针叶丛，而不是几颗大绿石头
        cs = min(0.95, max(r * cs_factor, 0.13))
        ring_r = max(0.04, r - cs * 1.30)
        cnt = int(round(2.0 * math.pi * ring_r / max(0.12, cs * 1.50)))
        cnt = max(3, min(counts[li], cnt))
        # 每层中心随机偏一点，整棵树别长得像旋转体
        ox = rng.uniform(-0.10, 0.10) * r
        oy = rng.uniform(-0.10, 0.10) * r
        subdiv = subdiv_big if li < subdiv_layers else subdiv_small
        add_layer(mb, rng, ox, oy, z, ring_r, cnt, cs, subdiv,
                  seed + li * 11.3,
                  tilt_deg=tilt * (0.40 + 0.60 * (1.0 - t)),
                  droop=droop, phase=rng.uniform(0, 1.2) + li * 0.7,
                  zjit=spacing * 0.34)
        # 层间再补一两团小的，打散「一圈等距圆盘」的规律感
        for f in range(2 if li < 5 else 1):
            fa = rng.uniform(0, 6.28)
            fr = max(0.10, r * rng.uniform(0.30, 0.80))
            fs = cs * rng.uniform(0.38, 0.60)
            add_blob(mb, rng,
                     Vector((ox + math.cos(fa) * fr, oy + math.sin(fa) * fr,
                             z + spacing * rng.uniform(0.22, 0.78))),
                     (fs * 0.85, fs * 1.25, fs * 0.72),
                     -math.radians(rng.uniform(6, 34)),
                     fa - math.pi * 0.5, seed + 200 + li * 7.3 + f, 1,
                     droop=0.12, jag=1.3)
        # 树干与树冠交界：AO
        mb.junctions.append((Vector((ox, oy, z)), max(0.30, r * 0.50), 0.22, {0, 1}))

    # 顶部尖梢
    add_apex(mb, rng, 0.0, 0.0, H - 0.06, max(0.18, R * 0.09), seed + 91)
    return H


def build_pine_a(rng, mat):
    """细高、层数多、枝条下垂 —— 冷杉。高 9.0 m，冠幅半径约 2.6 m。"""
    mb = Builder()
    H, R = 9.0, 2.45
    conifer_body(mb, rng, H, 1.60, 12, [12, 12, 11, 11, 10, 9, 9, 8, 7, 6, 5, 4],
                 0.88, R, 3.1, cs_factor=0.28, tilt=28.0, subdiv_layers=0,
                 droop=-0.055, trunk_r0=0.40)
    normalize_asset(mb, 9.0, 2.6)
    return build_object(mb, "pine_a", mat, 11)


def build_pine_b(rng, mat):
    """矮壮、树冠宽、分叉早 —— 松树。高 7.2 m，冠幅半径约 3.1 m。"""
    mb = Builder()
    H, R = 7.2, 2.95
    seed = 29
    # 主干到 2.3 m 分叉，两根主枝各带一半树冠
    trunk_pts = [Vector((0.0, 0.0, 0.0)), Vector((0.02, 0.01, 0.10)),
                 Vector((0.04, 0.0, 0.55)), Vector((0.06, -0.02, 1.30)),
                 Vector((0.05, -0.03, 2.05)), Vector((0.03, -0.03, 2.35))]
    trunk_r = [0.50, 0.40, 0.32, 0.27, 0.23, 0.21]
    add_tube(mb, trunk_pts, trunk_r, 6, seed, 0.0, 0.36, shade=1.0,
             jitter=0.06, lobe_amp=0.72, lobe_n=4, lobe_phase=0.6)
    fork = Vector((0.03, -0.03, 2.30))
    mb.junctions.append((fork, 0.42, 0.55, {0}))

    limbs = []
    # 主枝梢必须收回树冠里：以前梢点横向外扩 1 m、顶到 7.15 m，
    # 而树冠在顶部几乎收成一点，于是从冠顶戳出两根光秃的「天线」。
    for li, (dx, dy, top) in enumerate(((0.85, 0.30, 6.55), (-0.90, -0.38, 6.35))):
        p0 = fork + Vector((dx * 0.06, dy * 0.06, 0.0))
        p1 = fork + Vector((dx * 0.35, dy * 0.35, 1.45))
        p2 = fork + Vector((dx * 0.55, dy * 0.55, 2.75))
        p3 = Vector((dx * 0.32, dy * 0.32, top))
        pts = [p0, p1, p2, p3]
        radii = [0.235, 0.165, 0.095, 0.026]
        add_tube(mb, pts, radii, 6, seed + li * 31, 0.36, 1.0, shade=0.98, jitter=0.07)
        limbs.append(pts)

    def limb_at(pts, z):
        if z <= pts[0].z:
            return pts[0].copy()
        for i in range(len(pts) - 1):
            a, b = pts[i], pts[i + 1]
            if a.z <= z <= b.z:
                t = (z - a.z) / max(1e-6, b.z - a.z)
                return a.lerp(b, t)
        return pts[-1].copy()

    z0 = 2.85
    layers = 9
    counts = [12, 12, 11, 10, 9, 8, 7, 6, 5]

    def crown_r(z):
        tt = clamp01((z - z0) / max(1e-6, H - z0))
        return R * max(0.0, 1.0 - tt) ** 0.62

    # 侧枝
    for b in range(3):
        z = 3.4 + b * 1.05
        which = b % 2
        base = limb_at(limbs[which], z)
        a = rng.uniform(0, 2.0 * math.pi)
        d = Vector((math.cos(a), math.sin(a), rng.uniform(-0.05, 0.30)))
        ln = max(0.30, crown_r(z) * rng.uniform(0.22, 0.34))
        add_branch(mb, rng, base, d, ln, 0.070, seed + b * 41,
                   segments=3, twig_len=ln * 0.26, twigs=1, droop=0.05, t_base=0.45)

    # 树冠：底部两层很宽，顶部收得快
    zspan = H - z0
    prev_z = z0
    for li in range(layers):
        u = (li + 0.5) / layers
        t = 1.0 - (1.0 - u) ** 1.55
        z = z0 + zspan * t
        spacing = max(0.05, z - prev_z)
        prev_z = z
        prof = max(0.0, 1.0 - t) ** 0.62
        r = R * prof * rng.uniform(0.93, 1.07)
        cs = min(1.00, max(r * 0.30, 0.14))
        ring_r = max(0.06, r - cs * 1.30)
        cnt = int(round(2.0 * math.pi * ring_r / max(0.13, cs * 1.50)))
        cnt = max(3, min(counts[li], cnt))
        # 树冠中心跟着两根主枝的中间走
        axis = (limb_at(limbs[0], z) + limb_at(limbs[1], z)) * 0.5
        subdiv = 2 if li < 1 else 1
        add_layer(mb, rng, axis.x, axis.y, z, ring_r, cnt, cs, subdiv,
                  seed + li * 13.7, tilt_deg=18.0 * (0.4 + 0.6 * (1.0 - t)),
                  droop=0.0, phase=rng.uniform(0, 1.2) + li * 0.9,
                  zjit=spacing * 0.34)
        mb.junctions.append((Vector((axis.x, axis.y, z)), max(0.35, r * 0.5), 0.20, {0, 1}))

    top = (limbs[0][-1] + limbs[1][-1]) * 0.5
    add_apex(mb, rng, top.x, top.y, H - 0.30, 0.34, seed + 71)
    normalize_asset(mb, 7.2, 3.1)
    return build_object(mb, "pine_b", mat, 29)


def build_pine_c(rng, mat):
    """瘦长、顶部尖、枝条短而密。高 8.6 m，冠幅半径约 2.2 m。"""
    mb = Builder()
    H, R = 8.6, 2.05
    conifer_body(mb, rng, H, 1.30, 13, [11, 11, 10, 10, 9, 9, 8, 8, 7, 6, 6, 5, 4],
                 1.02, R, 47, cs_factor=0.26, tilt=16.0, subdiv_layers=0,
                 droop=-0.02, trunk_r0=0.33)
    normalize_asset(mb, 8.6, 2.2)
    return build_object(mb, "pine_c", mat, 47)


# ---------------------------------------------------------------- 灌木
def poly_at(pts, t):
    t = clamp01(t) * (len(pts) - 1)
    i = min(len(pts) - 2, int(t))
    f = t - i
    return pts[i].lerp(pts[i + 1], f)


def build_bush(rng, mat, name, H, W, n_branch, seed, out_h, out_r):
    """3~5 根细枝从基部散开，每根枝上挂几小簇叶 —— 轮廓要散，不能是球。"""
    mb = Builder()
    for b in range(n_branch):
        a = 2.0 * math.pi * b / n_branch + rng.uniform(-0.45, 0.45)
        reach = W * 0.5 * rng.uniform(0.44, 0.62)
        top = H * rng.uniform(0.58, 0.95)
        p0 = Vector((rng.uniform(-0.02, 0.02), rng.uniform(-0.02, 0.02), 0.0))
        p1 = Vector((math.cos(a) * reach * 0.34, math.sin(a) * reach * 0.34, top * 0.38))
        p2 = Vector((math.cos(a) * reach * 0.74, math.sin(a) * reach * 0.74, top * 0.74))
        p3 = Vector((math.cos(a) * reach, math.sin(a) * reach, top))
        pts = [p0, p1, p2, p3]
        add_tube(mb, pts, [0.036, 0.025, 0.015, 0.007], 5, seed + b * 19, 0.0, 1.0,
                 shade=0.95, jitter=0.14, lobe_amp=0.30, lobe_n=3, lobe_phase=b * 1.7)

        # 沿枝散布小簇，别堆成一大坨
        steps = (0.34, 0.58, 0.80, 0.97) if n_branch <= 4 else (0.42, 0.70, 0.95)
        for k, tt in enumerate(steps):
            pp = poly_at(pts, tt) + Vector((rng.uniform(-0.06, 0.06),
                                            rng.uniform(-0.06, 0.06),
                                            rng.uniform(-0.02, 0.08)))
            sz = (0.150 + 0.070 * tt) * rng.uniform(0.86, 1.22)
            add_blob(mb, rng, pp, (sz * 0.88, sz * 1.30, sz * 0.68),
                     math.radians(rng.uniform(-26, 6)),
                     a - math.pi * 0.5 + rng.uniform(-0.8, 0.8),
                     seed + b * 5.3 + k * 2.1, 1, droop=0.14, jag=1.3)

        # 小枝：梢头再分一根，轮廓才散
        if rng.random() < 0.9:
            na = a + rng.uniform(-0.9, 0.9)
            nd = Vector((math.cos(na), math.sin(na), rng.uniform(0.2, 0.8))).normalized()
            q1 = p3 + nd * 0.13
            q2 = p3 + nd * 0.26
            add_tube(mb, [p3, q1, q2], [0.010, 0.007, 0.004], 4, seed + 71 + b,
                     0.5, 1.0, shade=0.9)
            sz = rng.uniform(0.10, 0.15)
            add_blob(mb, rng, q2, (sz, sz * 1.20, sz * 0.65),
                     math.radians(rng.uniform(-25, 5)), na,
                     seed + 90 + b, 1, droop=0.10, jag=1.2)

    # 基部和中心再补几团，别让中间透空
    for k in range(3):
        a = rng.uniform(0, 6.28)
        sz = rng.uniform(0.16, 0.23)
        add_blob(mb, rng, Vector((math.cos(a) * 0.12, math.sin(a) * 0.12,
                                  H * (0.16 + 0.20 * k))),
                 (sz * 0.9, sz * 1.1, sz * 0.72), 0.0, a,
                 seed + 130 + k, 1, droop=0.06, jag=1.2)

    normalize_asset(mb, out_h, out_r)
    return build_object(mb, name, mat, seed)


def build_bush_a(rng, mat):
    return build_bush(rng, mat, "bush_a", 1.02, 1.55, 4, 7, 1.02, 0.76)


def build_bush_b(rng, mat):
    return build_bush(rng, mat, "bush_b", 0.88, 1.30, 5, 23, 0.90, 0.66)


# ---------------------------------------------------------------- 导出
def export_one(ob, path):
    bpy.ops.object.select_all(action="DESELECT")
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_format="GLB",
        use_selection=True,
        export_apply=True,
        export_yup=True,
        export_texcoords=False,
        export_normals=True,
        export_vertex_color="ACTIVE",
        export_all_vertex_colors=False,
        export_materials="EXPORT",
        export_cameras=False,
        export_lights=False,
        export_extras=False,
    )
    tris = sum(len(p.vertices) - 2 for p in ob.data.polygons)
    # 直接读网格顶点：object.bound_box 在 mesh 刚重建时可能是旧缓存
    mw = ob.matrix_world
    bb = [mw @ v.co for v in ob.data.vertices]
    bmin = Vector((min(v.x for v in bb), min(v.y for v in bb), min(v.z for v in bb)))
    bmax = Vector((max(v.x for v in bb), max(v.y for v in bb), max(v.z for v in bb)))
    print(
        f"  {os.path.basename(path)} verts={len(ob.data.vertices)} tris={tris} "
        f"size={os.path.getsize(path)} "
        f"bbox=({bmin.x:.2f},{bmin.y:.2f},{bmin.z:.2f})..({bmax.x:.2f},{bmax.y:.2f},{bmax.z:.2f})"
    )
    return tris, bmin, bmax


# ---------------------------------------------------------------- 预览渲染（可选）
def aim_at(ob, target):
    d = Vector(target) - ob.location
    ob.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()


def preview_render(items):
    scene = bpy.context.scene
    os.makedirs(PREVIEW_DIR, exist_ok=True)

    bpy.ops.mesh.primitive_plane_add(size=120, location=(0, 0, 0))
    ground = bpy.context.object
    ground.name = "PreviewGround"
    gm = bpy.data.materials.new("PreviewGround")
    gm.use_nodes = True
    gb = gm.node_tree.nodes.get("Principled BSDF")
    gb.inputs["Base Color"].default_value = (0.085, 0.105, 0.070, 1.0)
    gb.inputs["Roughness"].default_value = 0.95
    ground.data.materials.append(gm)

    world = bpy.data.worlds.new("PreviewWorld")
    world.use_nodes = True
    scene.world = world
    bgn = world.node_tree.nodes.get("Background")
    bgn.inputs[0].default_value = (0.055, 0.062, 0.070, 1.0)
    bgn.inputs[1].default_value = 1.0

    def area(name, loc, energy, size):
        bpy.ops.object.light_add(type="AREA", location=loc)
        lt = bpy.context.object
        lt.name = name
        lt.data.energy = energy
        lt.data.size = size
        aim_at(lt, (0.0, 0.0, 3.0))
        return lt

    # 硬太阳：柔光会把刻面全抹平
    bpy.ops.object.light_add(type="SUN", location=(16.0, -20.0, 24.0))
    sun = bpy.context.object
    sun.name = "KeySun"
    sun.data.energy = 3.6
    sun.data.angle = 0.02
    aim_at(sun, (0.0, 0.0, 3.0))
    area("FillLight", (-14.0, -9.0, 7.0), 380, 14.0)
    area("RimLight", (2.0, 14.0, 12.0), 520, 9.0)

    try:
        scene.view_settings.view_transform = "Standard"
        scene.view_settings.look = "None"
        scene.view_settings.exposure = 0.0
        scene.view_settings.gamma = 1.0
    except Exception:
        pass

    bpy.ops.object.camera_add(location=(0.0, -16.0, 6.0))
    cam = bpy.context.object
    cam.name = "PreviewCam"
    cam.data.lens = 50
    scene.camera = cam

    scene.render.resolution_x = 512
    scene.render.resolution_y = 512
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.film_transparent = False

    engine = None
    for cand in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        try:
            scene.render.engine = cand
            engine = cand
            break
        except Exception:
            continue
    if engine is None:
        engine = "BLENDER_WORKBENCH"
        scene.render.engine = engine
    if engine != "BLENDER_WORKBENCH":
        try:
            scene.eevee.taa_render_samples = 48
        except Exception:
            pass

    def shoot(eng):
        scene.render.engine = eng
        for name, ob, H, R in items:
            # 一次只显示当前资产，别的藏起来
            for o2 in [it[1] for it in items]:
                o2.hide_render = (o2 is not ob)
            dist = max(2.2, H * 2.05)
            tgt = (0.0, 0.0, H * 0.47)
            shots = (
                (f"veg_{name}_front34",
                 (dist * 0.62, -dist * 0.80, H * 0.47 + dist * 0.13)),
                (f"veg_{name}_side",
                 (dist * 1.00, -dist * 0.10, H * 0.47 + dist * 0.08)),
            )
            for fname, loc in shots:
                cam.location = loc
                cam.data.lens = 50
                aim_at(cam, tgt)
                scene.render.filepath = os.path.join(PREVIEW_DIR, f"{fname}.png")
                bpy.ops.render.render(write_still=True)
        for o2 in [it[1] for it in items]:
            o2.hide_render = False

    try:
        shoot(engine)
        print(f"VEG_PREVIEW_OK engine={engine} dir={PREVIEW_DIR}")
    except Exception as exc:
        print("PREVIEW EEVEE FAILED:", exc)
        scene.render.engine = "BLENDER_WORKBENCH"
        try:
            scene.display.shading.light = "STUDIO"
            scene.display.shading.color_type = "VERTEX"
            scene.display.shading.show_shadows = True
            scene.display.shading.show_cavity = True
        except Exception:
            pass
        shoot("BLENDER_WORKBENCH")
        print(f"VEG_PREVIEW_OK engine=BLENDER_WORKBENCH dir={PREVIEW_DIR}")


# ---------------------------------------------------------------- 主流程
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.scene.unit_settings.system = "METRIC"
os.makedirs(OUT_DIR, exist_ok=True)

MAT = make_veg_material("Vegetation")
builders = (
    ("pine_a", build_pine_a, 9.0),
    ("pine_b", build_pine_b, 7.2),
    ("pine_c", build_pine_c, 8.6),
    ("bush_a", build_bush_a, 1.0),
    ("bush_b", build_bush_b, 0.9),
)

objs = []
total_tris = 0
stats = []
for i, (name, fn, H) in enumerate(builders):
    rng = random.Random(0x5EED + i * 7919)
    ob = fn(rng, MAT)
    tris, bmin, bmax = export_one(ob, os.path.join(OUT_DIR, f"{name}.glb"))
    total_tris += tris
    objs.append((name, ob, H, (bmax.x - bmin.x) * 0.5))
    stats.append((name, tris, bmin, bmax))

# 顶点色范围自检：至少一个通道 min < 0.06 且 max > 0.35
for name, ob, _, _ in objs:
    me = ob.data
    if len(me.color_attributes) == 0:
        continue
    ca = me.color_attributes[0]
    mins = [9.9, 9.9, 9.9]
    maxs = [-9.9, -9.9, -9.9]
    for d in ca.data:
        c = d.color
        for k in range(3):
            mins[k] = min(mins[k], c[k])
            maxs[k] = max(maxs[k], c[k])
    print(f"  COLOR {name} min=({mins[0]:.3f},{mins[1]:.3f},{mins[2]:.3f}) "
          f"max=({maxs[0]:.3f},{maxs[1]:.3f},{maxs[2]:.3f})")

print(f"VEG_EXPORT_OK files={len(objs)} tris={total_tris} dir={OUT_DIR}")
for name, tris, bmin, bmax in stats:
    print(f"  STAT {name} tris={tris} size=({bmax.x-bmin.x:.2f}x{bmax.z-bmin.z:.2f}x{bmax.y-bmin.y:.2f})")

if os.environ.get("VEG_PREVIEW") == "1":
    preview_render(objs)
