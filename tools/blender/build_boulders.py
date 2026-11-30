# 程序化沙漠巨石（bpy 脚本）
# 用法： blender.exe --background --python build_boulders.py
# 预览： 设置环境变量 BLD_PREVIEW=1，会渲染 8 张 512x512 检查图到 tools/blender/preview/
#
# 坐标约定（Blender）：X = 左右，Y = 前后，Z = 上下（0 是地面）。
# 导出 export_yup=True：Blender 的 Z-up 变成 three.js 的 Y-up，原点在底部中心。
#
#   boulder_a  层状砂岩块：水平层理、逐层内收成台坎，顶部台地 + 斜切崩口
#   boulder_b  风化圆钝巨石：底部收窄（undercut）、中段外鼓、表面风蚀凹坑
#   boulder_c  崩塌岩板：低棱数 + 2~3 个大平整解理面 + 两道浅层理坎
#   pebbles_a  一小堆 5~8 块碎石，整体约 2.2 x 0.5 m
#
# 所有明暗烘进逐顶点色（COLOR_0），材质只用 Principled + 顶点色，不贴图。
import bpy
import bmesh
import math
import os
import random
from mathutils import Vector

TAU = math.pi * 2.0

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
OUT_DIR = os.path.join(ROOT, "public", "models", "boulders")
PREVIEW_DIR = os.path.join(HERE, "preview")

# 暖砂岩三段色（线性 RGB；顶点色 / glTF COLOR_0 都是线性）
DARK = (0.180, 0.100, 0.052)
BASE = (0.450, 0.292, 0.168)
LIGHT = (0.625, 0.430, 0.250)

# 假光照方向：右前上方（Blender 坐标，-Y 是正面；与预览太阳同侧）
LIGHT_DIR = Vector((0.56, -0.40, 0.72)).normalized()


# ---------------------------------------------------------------- 基础工具
def smoothstep(e0, e1, x):
    if e1 <= e0:
        return 1.0 if x >= e1 else 0.0
    t = min(1.0, max(0.0, (x - e0) / (e1 - e0)))
    return t * t * (3.0 - 2.0 * t)


def mix(a, b, t):
    t = min(1.0, max(0.0, t))
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t)


def hash01(i, j, seed):
    s = int(seed * 977) & 0xFFFFFFFF
    n = (i * 374761393 + j * 668265263 + s * 1442695041) & 0xFFFFFFFF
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


def rock_disp(x, z, seed, amp=1.0):
    d = (fbm(x / 3.6, z / 3.6, seed, 2) - 0.5) * 0.62
    d += (fbm(x / 1.15, z / 1.15, seed + 5, 3) - 0.5) * 0.26
    d += (fbm(x / 0.45, z / 0.45, seed + 9, 2) - 0.5) * 0.075
    return d * amp


def radial_disp(th, z, seed, amp=1.0):
    """柱坐标下的径向起伏（米）。在圆周上采样二维噪声，θ=0/2π 天然接得上。"""
    x = math.cos(th) * 1.7
    y = math.sin(th) * 1.7
    d = (fbm(x / 1.15, (y * 0.75 + z * 0.62) / 1.15, seed, 2) - 0.5) * 0.24
    d += (fbm(x / 0.46, (y * 0.75 + z * 0.62) / 0.46, seed + 5, 2) - 0.5) * 0.10
    d += (fbm(x / 0.21, (y * 0.75 + z * 0.62) / 0.21, seed + 9, 2) - 0.5) * 0.045
    return d * amp


def profile_eval(prof, t):
    t = min(1.0, max(0.0, t))
    for i in range(len(prof) - 1):
        a, b = prof[i], prof[i + 1]
        if a[0] <= t <= b[0]:
            k = (t - a[0]) / max(1e-6, b[0] - a[0])
            k = k * k * (3.0 - 2.0 * k)
            return a[1] + (b[1] - a[1]) * k
    return prof[-1][1]


def make_rock_material(name):
    """Principled + 顶点色；roughness 1.0，metallic 0，砂岩没有高光。"""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    bsdf.inputs["Roughness"].default_value = 1.0
    bsdf.inputs["Metallic"].default_value = 0.0
    bsdf.inputs["Base Color"].default_value = (1.0, 1.0, 1.0, 1.0)
    node = None
    kind = None
    for cand in ("ShaderNodeVertexColor", "ShaderNodeAttribute"):
        try:
            node = nt.nodes.new(cand)
            kind = cand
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


def smooth_by_angle(ob, angle_deg):
    """全部平滑 + 二面角超过阈值的边标 sharp。1° 基本等于全棱面。"""
    me = ob.data
    for p in me.polygons:
        p.use_smooth = True
    me.update()
    bm = bmesh.new()
    bm.from_mesh(me)
    thr = math.radians(angle_deg)
    for e in bm.edges:
        if len(e.link_faces) != 2:
            e.smooth = False
            continue
        try:
            ang = e.calc_face_angle(0.0)
        except Exception:
            ang = 0.0
        if ang > thr:
            e.smooth = False
    bm.to_mesh(me)
    bm.free()
    me.update()


# ---------------------------------------------------------------- 顶点色
def mottle_mul(th, z, seed):
    """细碎斑驳：两级噪声相乘，约 0.80~1.16。"""
    c = math.cos(th)
    s = math.sin(th)
    m = 0.90 + 0.20 * fbm(c * 2.4 + 5.0, s * 2.4 + z * 0.85, seed + 3, 3)
    m *= 0.94 + 0.12 * fbm(c * 6.0 + 1.0, s * 6.0 + z * 1.7, seed + 19, 2)
    return m


def streak_mul(th, z, H, seed):
    """从顶面向下的竖向水痕：两条不同频率的窄带，各自有随机起点高度。"""
    c = math.cos(th)
    s = math.sin(th)
    u = z / max(0.01, H)
    a = fbm(c * 7.0 + 3.1, s * 7.0 + 7.3, seed + 11, 2)
    band_a = smoothstep(0.58, 0.80, a)
    start_a = 0.18 + 0.55 * fbm(c * 6.5 + 1.0, s * 6.5 + 2.0, seed + 23, 2)
    mask_a = smoothstep(start_a, start_a + 0.10, u)
    b = fbm(c * 13.0 + 5.0, s * 13.0 + 9.0, seed + 31, 2)
    band_b = smoothstep(0.62, 0.86, b)
    start_b = 0.30 + 0.45 * fbm(c * 11.0 + 2.0, s * 11.0 + 4.0, seed + 37, 2)
    mask_b = smoothstep(start_b, start_b + 0.08, u)
    return 1.0 - 0.18 * band_a * mask_a - 0.10 * band_b * mask_b


def bake_colors(ob, params, seed, H):
    """逐顶点（CORNER 域）写 COLOR_0：面朝向假光照 × 层色 × 水痕 × 斑驳 × AO × 解理压暗。
    用面法线而不是顶点平均法线，棱面才有硬朗的明暗分界（不然会被抹成软垫）。"""
    me = ob.data
    me.update()
    attr = me.color_attributes.new(name="Col", type="FLOAT_COLOR", domain="POINT")
    orig = me.attributes.get("orig")
    chmin = [9.0, 9.0, 9.0]
    chmax = [-9.0, -9.0, -9.0]
    for poly in me.polygons:
        n = poly.normal
        if n.length < 1e-9:
            n = Vector((0.0, 0.0, 1.0))
        n = n.normalized()
        lit = 0.5 + 0.5 * n.dot(LIGHT_DIR)
        t = min(0.99, max(0.02, 0.04 + 0.96 * lit))
        if t < 0.5:
            c = mix(DARK, BASE, t * 2.0)
        else:
            c = mix(BASE, LIGHT, (t - 0.5) * 2.0)
        for li in poly.loop_indices:
            vi = me.loops[li].vertex_index
            co = me.vertices[vi].co
            oi = orig.data[vi].value if orig is not None else vi
            p = params[oi] if oi < len(params) else {}
            if p.get("theta", True):
                th = math.atan2(co.y, co.x)
                mot = mottle_mul(th, co.z, seed)
                streak = streak_mul(th, co.z, H, seed)
            else:
                o = p.get("off", 0.0)
                mot = 0.88 + 0.24 * fbm(co.x * 2.4 + o, co.y * 2.4 + co.z * 1.6, seed + 3, 3)
                mot *= 0.93 + 0.14 * fbm(co.x * 7.0 + o, co.y * 7.0 + co.z * 3.0, seed + 9, 2)
                streak = 1.0 - 0.10 * smoothstep(0.60, 0.85, fbm(co.x * 5.0 + o, co.y * 5.0, seed + 17, 2))

            f = p.get("band", 1.0) * p.get("groove", 1.0) * p.get("cut", 1.0)
            f *= p.get("ao", 1.0) * mot * streak
            out = (
                min(1.0, max(0.0, c[0] * f)),
                min(1.0, max(0.0, c[1] * f)),
                min(1.0, max(0.0, c[2] * f)),
            )
            for k in range(3):
                chmin[k] = min(chmin[k], out[k])
                chmax[k] = max(chmax[k], out[k])
            attr.data[vi].color = (out[0], out[1], out[2], 1.0)
    try:
        me.color_attributes.active_color_index = len(me.color_attributes) - 1
        me.color_attributes.render_color_index = len(me.color_attributes) - 1
    except Exception:
        pass
    return chmin, chmax


# ---------------------------------------------------------------- 网格拼装
def add_row(verts, params, thetas, z, rfun, band=1.0, groove=1.0,
            ao=1.0, recess_fn=None, cx=0.0, cy=0.0):
    for th in thetas:
        r = rfun(th, z)
        verts.append(Vector((cx + r * math.cos(th), cy + r * math.sin(th), z)))
        p = {"band": band, "groove": groove, "cut": 1.0, "ao": ao}
        if recess_fn is not None:
            p["ao"] *= 1.0 - 0.35 * max(0.0, min(1.0, recess_fn(th, z)))
        params.append(p)


def apply_cut(verts, params, normal, depth, dark):
    """用平面切掉一块：法线方向最外 depth 米内的顶点全部压到平面上。
    这样形成一块真正的平整崩落面，而不是噪声鼓包。"""
    n = Vector(normal).normalized()
    ds = [v.dot(n) for v in verts]
    off = max(ds) - depth
    for i, v in enumerate(verts):
        d = v.dot(n)
        if d > off:
            verts[i] = v - n * (d - off)
            params[i]["cut"] = max(0.30, params[i]["cut"] * dark)


def recenter_footprint(verts):
    """把 z≈0 的底边一圈中心挪到原点：保证原点在底部中心。"""
    foot = [v for v in verts if v.z < 0.06]
    if not foot:
        return
    cx = sum(v.x for v in foot) / len(foot)
    cy = sum(v.y for v in foot) / len(foot)
    for v in verts:
        v.x -= cx
        v.y -= cy


def make_object(name, verts, faces, params, mat, seed, H):
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(v) for v in verts], [], faces)
    me.validate()
    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    # 每个面拆成独立顶点：导出后每个刻面有自己的法线和颜色，不会被平滑成一整块。
    lay = bm.verts.layers.int.new("orig")
    bm.verts.ensure_lookup_table()
    for v in bm.verts:
        v[lay] = v.index
    bmesh.ops.split_edges(bm, edges=bm.edges[:])
    bm.to_mesh(me)
    bm.free()
    ob = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(ob)
    ob.data.materials.append(mat)
    smooth_by_angle(ob, 1.0)
    chmin, chmax = bake_colors(ob, params, seed, H)
    try:
        me.attributes.remove(me.attributes["orig"])
    except Exception:
        pass
    print(
        f"  {name}: verts={len(me.vertices)} ch_min=({chmin[0]:.3f},{chmin[1]:.3f},{chmin[2]:.3f}) "
        f"ch_max=({chmax[0]:.3f},{chmax[1]:.3f},{chmax[2]:.3f})"
    )
    return ob


def finish(name, verts, params, nrows, ncol, mat, seed, H,
           cuts=(), bottom_ao=0.40, top_ao=1.0):
    """补底/顶盖、切平面、生成面、建对象。"""
    bz = min(v.z for v in verts)
    top_z = max(v.z for v in verts)
    bi = len(verts)
    verts.append(Vector((0.0, 0.0, bz)))
    params.append({"band": 0.90, "groove": 1.0, "cut": 1.0, "ao": bottom_ao, "theta": True})
    ti = len(verts)
    verts.append(Vector((0.0, 0.0, top_z)))
    params.append({"band": 1.0, "groove": 1.0, "cut": 1.0, "ao": top_ao, "theta": True})

    faces = []
    for r in range(nrows - 1):
        for j in range(ncol):
            j2 = (j + 1) % ncol
            faces.append((r * ncol + j, r * ncol + j2,
                          (r + 1) * ncol + j2, (r + 1) * ncol + j))
    last = (nrows - 1) * ncol
    for j in range(ncol):
        j2 = (j + 1) % ncol
        faces.append((bi, j2, j))
        faces.append((ti, last + j, last + j2))

    for nrm, depth, dark in cuts:
        apply_cut(verts, params, nrm, depth, dark)
    for v in verts:
        if v.z < 0.0:
            v.z = 0.0
    recenter_footprint(verts)
    return make_object(name, verts, faces, params, mat, seed, H)


# ---------------------------------------------------------------- boulder_a：层状砂岩块
def build_boulder_a(rng, mat):
    H = 2.18
    ncol = 24
    R = 1.55
    seed = 4.7
    thetas = [TAU * j / ncol for j in range(ncol)]

    def base_shape(th):
        return (1.0 + 0.072 * math.sin(2.0 * th + 0.85)
                + 0.048 * math.sin(3.0 * th - 1.35)
                + 0.030 * math.sin(5.0 * th + 2.10)
                + 0.020 * math.sin(7.0 * th - 0.40))

    verts = []
    params = []
    rows = 0

    def add(z, fac, band, groove=1.0, cx=0.0, cy=0.0, amp=0.55, ao=None):
        nonlocal rows

        def rf(th, zz, fac=fac, amp=amp):
            return R * fac * base_shape(th) + radial_disp(th, zz, seed, amp)

        aov = (0.70 + 0.30 * smoothstep(0.0, 0.55, z)) if ao is None else ao
        add_row(verts, params, thetas, z, rf, band, groove, aov, None, cx, cy)
        rows += 1

    # 落地脚圈：底边明确、略收一点，避免像悬空的球
    add(0.000, 0.972, 0.90, 1.00, amp=0.18, ao=0.62)
    add(0.055, 1.000, 0.96, 1.00, amp=0.32)

    z0 = 0.055
    hs = [0.520, 0.440, 0.380, 0.340, 0.300]
    bands = [0.90, 1.06, 0.87, 1.05, 0.92]
    for li, h in enumerate(hs):
        z1 = z0 + h
        f = 1.0 - 0.018 * li + rng.uniform(-0.008, 0.008)
        cx = 0.030 * math.sin(li * 1.9 + 0.6)
        cy = 0.024 * math.cos(li * 1.4 + 1.1)
        # 层底凹槽 -> 层身 -> 层顶挑檐 -> 台坎顶面
        add(z0 + 0.012, f * 0.978, bands[li], 0.80, cx, cy, amp=0.32)
        add(z0 + 0.055, f * 0.994, bands[li], 1.00, cx, cy, amp=0.46)
        add(z0 + h * 0.55, f * 1.000, bands[li] * 1.02, 1.00, cx, cy, amp=0.55)
        add(z1 - 0.025, f * 1.005, bands[li] * 1.04, 1.00, cx, cy, amp=0.50)
        add(z1, f * 1.005, bands[li] * 1.04, 1.00, cx, cy, amp=0.50)
        z0 = z1

    # 顶部台地：一大圈平整顶面 + 中间再收一级
    add(z0 + 0.045, 0.86, 0.86, 1.00, amp=0.34)
    add(z0 + 0.045, 0.68, 0.90, 1.00, amp=0.34)
    add(z0 + 0.100, 0.48, 0.94, 1.00, amp=0.24)

    cuts = (
        ((0.66, -0.62, 0.42), 0.55, 0.74),   # 右前斜切崩落面
        ((-0.92, 0.30, 0.14), 0.30, 0.70),   # 背左一块小平整崩落面
    )
    return finish("boulder_a", verts, params, rows, ncol, mat, seed, H, cuts)


# ---------------------------------------------------------------- boulder_b：风化圆钝巨石
def build_boulder_b(rng, mat):
    H = 2.10
    ncol = 24
    R = 1.36
    seed = 11.3
    thetas = [TAU * j / ncol for j in range(ncol)]

    def base_shape(th):
        return (1.0 + 0.062 * math.sin(2.0 * th + 1.40)
                + 0.040 * math.sin(3.0 * th + 0.20)
                + 0.026 * math.sin(5.0 * th - 1.20)
                + 0.016 * math.sin(7.0 * th + 0.70))

    # 竖向轮廓：底部明显收窄（undercut），中上段外鼓，顶部圆钝收口
    prof = [
        (0.000, 0.720), (0.040, 0.745), (0.100, 0.780), (0.180, 0.820),
        (0.260, 0.865), (0.340, 0.915), (0.420, 0.960), (0.500, 1.000),
        (0.560, 1.030), (0.630, 1.058), (0.700, 1.070), (0.760, 1.062),
        (0.810, 1.035), (0.855, 0.990), (0.895, 0.920), (0.930, 0.830),
        (0.960, 0.700), (0.980, 0.520), (0.995, 0.300), (1.000, 0.200),
    ]

    # 风蚀凹坑：(θ, z, σθ, σz, 深度)
    dents = [
        (2.15, 0.95, 0.55, 0.34, 0.20),
        (4.85, 1.35, 0.48, 0.30, 0.15),
        (0.75, 0.52, 0.42, 0.26, 0.11),
        (3.70, 0.55, 0.40, 0.24, 0.08),
    ]

    def dent_amt(th, z):
        v = 0.0
        for a0, z0, st, sz, dp in dents:
            dth = abs((th - a0 + math.pi) % TAU - math.pi)
            v = max(v, dp * math.exp(-(dth / st) ** 2 - ((z - z0) / sz) ** 2))
        return v

    ts = [0.000, 0.030, 0.070, 0.110, 0.160, 0.210, 0.270, 0.330,
          0.390, 0.450, 0.510, 0.570, 0.630, 0.690, 0.740, 0.790,
          0.835, 0.875, 0.910, 0.940, 0.965, 0.985]

    verts = []
    params = []
    rows = 0
    for t in ts:
        z = H * t
        f = profile_eval(prof, t)
        band = 0.960 + 0.040 * math.sin(t * 6.2 + 0.7) + 0.028 * math.sin(t * 2.4 + 1.3)
        cx = 0.085 * t * t
        cy = -0.050 * t
        amp = 0.78 if 0.10 < t < 0.86 else 0.45

        def rf(th, zz, f=f, amp=amp):
            return R * f * base_shape(th) + radial_disp(th, zz, seed, amp) - dent_amt(th, zz)

        ao = 0.64 + 0.36 * smoothstep(0.0, 0.70, z)
        add_row(verts, params, thetas, z, rf, band, 1.0, ao,
                lambda th, zz: dent_amt(th, zz) / 0.20, cx, cy)
        rows += 1

    cuts = (
        ((0.62, -0.62, 0.18), 0.34, 0.78),   # 右前一块平整风化面
        ((-0.70, 0.62, 0.25), 0.28, 0.72),   # 左后一块崩落面
    )
    return finish("boulder_b", verts, params, rows, ncol, mat, seed, H, cuts)


# ---------------------------------------------------------------- boulder_c：崩塌岩板
def build_boulder_c(rng, mat):
    H = 2.36
    ncol = 12
    R = 1.42
    seed = 23.9
    thetas = [TAU * j / ncol for j in range(ncol)]

    def base_shape(th):
        return (1.0 + 0.115 * math.sin(2.0 * th + 1.10)
                + 0.075 * math.sin(3.0 * th - 0.60)
                + 0.040 * math.sin(5.0 * th + 1.90))

    # 竖向轮廓：近乎直立的板状，顶面斜收
    prof = [
        (0.000, 0.970), (0.030, 1.000), (0.080, 1.020), (0.160, 1.030),
        (0.260, 1.025), (0.360, 1.010), (0.440, 1.000), (0.520, 0.990),
        (0.600, 0.975), (0.680, 0.950), (0.760, 0.915), (0.840, 0.860),
        (0.900, 0.780), (0.950, 0.640), (0.985, 0.400), (1.000, 0.240),
    ]

    # (t, 半径增量, 明度, 凹槽系数)
    rowdef = [
        (0.000, 0.000, 0.92, 1.00),
        (0.030, 0.000, 0.96, 1.00),
        (0.080, 0.014, 1.00, 1.00),
        (0.160, 0.020, 1.03, 1.00),
        (0.260, 0.014, 0.94, 1.00),
        (0.360, 0.000, 1.01, 1.00),
        (0.430, 0.000, 1.05, 1.00),
        (0.438, -0.028, 0.95, 0.66),
        (0.520, -0.020, 1.03, 1.00),
        (0.610, -0.028, 0.93, 1.00),
        (0.670, -0.034, 1.05, 1.00),
        (0.678, -0.064, 0.95, 0.66),
        (0.760, -0.058, 1.00, 1.00),
        (0.840, -0.075, 0.90, 1.00),
        (0.900, -0.100, 0.97, 1.00),
        (0.950, -0.160, 0.92, 1.00),
        (0.985, -0.260, 0.96, 1.00),
    ]

    verts = []
    params = []
    rows = 0
    for t, df, band, groove in rowdef:
        z = H * t
        f = profile_eval(prof, t) + df
        cx = 0.130 * t * t
        cy = 0.030 * math.sin(t * 2.2)

        def rf(th, zz, f=f):
            return R * f * base_shape(th) + radial_disp(th, zz, seed, 0.62)

        ao = 0.66 + 0.34 * smoothstep(0.0, 0.70, z)
        add_row(verts, params, thetas, z, rf, band, groove, ao, None, cx, cy)
        rows += 1

    # 压扁成板：进深只有宽度的 0.70
    for v in verts:
        v.y *= 0.70

    cuts = (
        ((0.18, -0.40, 0.90), 0.72, 0.80),   # 顶部大斜切面
        ((0.55, -0.72, 0.22), 0.50, 0.66),   # 右前大解理面（压暗 >30%）
        ((-0.78, -0.42, 0.30), 0.38, 0.72),  # 左前解理面
    )
    return finish("boulder_c", verts, params, rows, ncol, mat, seed, H, cuts)


# ---------------------------------------------------------------- pebbles_a：碎石堆
def lumpy_rock(cx, cy, cz, sx, sy, sz, seed):
    """不规则岩块：细分二十面体 + 三轴缩放 + 噪声位移。"""
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=2, radius=1.0)
    bm.verts.ensure_lookup_table()
    verts = []
    for v in bm.verts:
        n = 0.70 + 0.55 * vnoise(
            v.co.x * 1.7 + seed, v.co.z * 1.7 + v.co.y * 0.9, int(seed) + 5
        )
        verts.append(Vector((cx + v.co.x * sx * 0.5 * n,
                             cy + v.co.y * sy * 0.5 * n,
                             cz + v.co.z * sz * 0.5 * n)))
    faces = [tuple(v.index for v in f.verts) for f in bm.faces]
    bm.free()
    return verts, faces


def build_pebbles_a(rng, mat):
    seed = 31.7
    # (x, y, 宽, 进深, 高)
    spec = [
        (0.00, 0.00, 0.86, 0.74, 0.53),
        (0.58, 0.20, 0.58, 0.50, 0.36),
        (-0.54, 0.14, 0.62, 0.52, 0.39),
        (0.26, -0.44, 0.52, 0.44, 0.31),
        (-0.30, -0.46, 0.46, 0.40, 0.28),
        (0.80, -0.16, 0.40, 0.36, 0.23),
        (-0.78, -0.18, 0.44, 0.38, 0.25),
        (0.10, 0.56, 0.48, 0.42, 0.28),
    ]

    verts = []
    params = []
    faces = []
    for pi, (px, py, tw, td, th) in enumerate(spec):
        pv, pf = lumpy_rock(0.0, 0.0, 0.0, 1.0, 1.0, 1.0, seed + pi * 13.0)
        xs = [v.x for v in pv]
        ys = [v.y for v in pv]
        zs = [v.z for v in pv]
        ex = max(xs) - min(xs)
        ey = max(ys) - min(ys)
        ez = max(zs) - min(zs)
        kx = tw / max(1e-6, ex)
        ky = td / max(1e-6, ey)
        kz = th / max(1e-6, ez)
        zmin = min(zs)
        base = len(verts)
        band = 0.90 + rng.random() * 0.24
        off = pi * 17.3
        for i, v in enumerate(pv):
            x = (v.x - (max(xs) + min(xs)) * 0.5) * kx + px
            y = (v.y - (max(ys) + min(ys)) * 0.5) * ky + py
            z = (v.z - zmin) * kz
            z = max(0.0, z - th * 0.07)   # 往下埋一点再切平，形成明确的落地底边
            verts.append(Vector((x, y, z)))
            ao = 0.50 + 0.50 * smoothstep(0.0, 0.16, z)
            params.append({"band": band, "groove": 1.0, "cut": 1.0,
                           "ao": ao, "theta": False, "off": off})
        for f in pf:
            faces.append(tuple(base + i for i in f))

    return make_object("pebbles_a", verts, faces, params, mat, seed, 0.5)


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
    bb = [ob.matrix_world @ Vector(c) for c in ob.bound_box]
    bmin = Vector((min(v.x for v in bb), min(v.y for v in bb), min(v.z for v in bb)))
    bmax = Vector((max(v.x for v in bb), max(v.y for v in bb), max(v.z for v in bb)))
    print(
        f"  {os.path.basename(path)} verts={len(ob.data.vertices)} tris={tris} "
        f"size={os.path.getsize(path)} "
        f"bbox=({bmin.x:.2f},{bmin.y:.2f},{bmin.z:.2f})..({bmax.x:.2f},{bmax.y:.2f},{bmax.z:.2f}) "
        f"dims={bmax.x - bmin.x:.2f}x{bmax.y - bmin.y:.2f}x{bmax.z - bmin.z:.2f}"
    )
    return tris


# ---------------------------------------------------------------- 预览渲染（可选）
def aim_at(ob, target):
    d = Vector(target) - ob.location
    ob.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()


def preview_render(objs):
    scene = bpy.context.scene
    os.makedirs(PREVIEW_DIR, exist_ok=True)

    bpy.ops.mesh.primitive_plane_add(size=60, location=(0, 0, 0))
    ground = bpy.context.object
    ground.name = "PreviewGround"
    gm = bpy.data.materials.new("PreviewGround")
    gm.use_nodes = True
    gb = gm.node_tree.nodes.get("Principled BSDF")
    gb.inputs["Base Color"].default_value = (0.30, 0.27, 0.24, 1.0)
    gb.inputs["Roughness"].default_value = 0.95
    ground.data.materials.append(gm)

    world = bpy.data.worlds.new("PreviewWorld")
    world.use_nodes = True
    scene.world = world
    bgn = world.node_tree.nodes.get("Background")
    bgn.inputs[0].default_value = (0.055, 0.058, 0.062, 1.0)
    bgn.inputs[1].default_value = 1.0

    def area(name, loc, energy, size):
        bpy.ops.object.light_add(type="AREA", location=loc)
        lt = bpy.context.object
        lt.name = name
        lt.data.energy = energy
        lt.data.size = size
        aim_at(lt, (0.0, 0.0, 1.0))
        return lt

    # 硬太阳光：柔光会把刻面全抹平，看不出岩石的棱
    bpy.ops.object.light_add(type="SUN", location=(14.0, -10.0, 18.0))
    sun = bpy.context.object
    sun.name = "KeySun"
    sun.data.energy = 3.6
    sun.data.angle = 0.02
    aim_at(sun, (0.0, 0.0, 1.0))
    area("FillLight", (-15.0, -9.0, 8.0), 360, 14.0)
    area("RimLight", (3.0, 17.0, 13.0), 520, 10.0)

    try:
        scene.view_settings.view_transform = "Standard"
        scene.view_settings.look = "None"
        scene.view_settings.exposure = 0.0
        scene.view_settings.gamma = 1.0
    except Exception:
        pass

    bpy.ops.object.camera_add(location=(0.0, -8.0, 3.0))
    cam = bpy.context.object
    cam.name = "PreviewCam"
    cam.data.lens = 50
    cam.data.clip_start = 0.05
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
            scene.eevee.taa_render_samples = 32
        except Exception:
            pass

    def shoot(eng):
        scene.render.engine = eng
        for name, ob in objs:
            for _, other in objs:
                other.hide_render = other is not ob
            bpy.context.view_layer.update()
            bb = [ob.matrix_world @ Vector(c) for c in ob.bound_box]
            w = max(v.x for v in bb) - min(v.x for v in bb)
            dpt = max(v.y for v in bb) - min(v.y for v in bb)
            h = max(v.z for v in bb) - min(v.z for v in bb)
            span = max(w, dpt, h)
            dist = span * 1.5 + 1.0
            cam_h = h * 0.62 + 0.55
            target = Vector((0.0, 0.0, h * 0.42))
            shots = (
                ("front34", Vector((dist * 0.60, -dist * 0.72, cam_h))),
                ("side", Vector((dist * 0.92, -dist * 0.14, cam_h * 0.95))),
            )
            for tag, loc in shots:
                cam.location = loc
                aim_at(cam, target)
                scene.render.filepath = os.path.join(PREVIEW_DIR, f"bld_{name}_{tag}.png")
                bpy.ops.render.render(write_still=True)

    try:
        shoot(engine)
        print(f"BLD_PREVIEW_OK engine={engine} dir={PREVIEW_DIR}")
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
        print(f"BLD_PREVIEW_OK engine=BLENDER_WORKBENCH dir={PREVIEW_DIR}")


# ---------------------------------------------------------------- 主流程
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.scene.unit_settings.system = "METRIC"
os.makedirs(OUT_DIR, exist_ok=True)

MAT = make_rock_material("DesertSandstone")
builders = (
    ("boulder_a", build_boulder_a),
    ("boulder_b", build_boulder_b),
    ("boulder_c", build_boulder_c),
    ("pebbles_a", build_pebbles_a),
)

objs = []
total_tris = 0
for i, (name, fn) in enumerate(builders):
    rng = random.Random(0xB0B0 + i * 7919)
    ob = fn(rng, MAT)
    objs.append((name, ob))
    total_tris += export_one(ob, os.path.join(OUT_DIR, f"{name}.glb"))

print(f"BLD_EXPORT_OK files={len(objs)} tris={total_tris} dir={OUT_DIR}")

if os.environ.get("BLD_PREVIEW") == "1":
    preview_render(objs)
