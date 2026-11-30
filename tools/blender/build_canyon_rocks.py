# 无界面生成赤沙峡谷的层状砂岩崖壁模块（bpy 脚本）
# 用法： blender.exe --background --python build_canyon_rocks.py
# 预览： 设置环境变量 ROCKS_PREVIEW=1 后再跑，会渲染 6 张检查图到 tools/blender/preview/
#
# 坐标约定（Blender）：X = 左右，Y = 前后（-Y 是朝向赛道的正面），Z = 上下（0 是地面）
# 导出 export_yup=True 之后：正面朝 three.js 的 +Z，模块向 -Z 扎进岩壁。
#
# 这三个模块是「贴在内立面上的浮雕 / 扶壁」，不替换程序化岩体：
#   cliff_a  层状台坎：每层向内退，层间留凹槽，顶部收成锯齿崖棱
#   cliff_b  垂直节理：2~3 个竖向大块 + 通到底的深裂缝 + 正面剥落凹面
#   cliff_c  上凸下凹：下半段 undercut，上半段外凸，顶部两块悬挑岩块
#
# 每个模块：宽 9~12 m、高 8~13 m、进深 2.2~3.0 m，底部从 z=-0.4 起，
# 左右端面往里收 0.3 m（并排时接缝藏在凹角里）。
# 明暗全部烘进顶点色（暖砂岩），不贴图。
import bpy
import bmesh
import math
import os
import random
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
OUT_DIR = os.path.join(ROOT, "public", "models", "rocks")
PREVIEW_DIR = os.path.join(HERE, "preview")

# 正面基准平面（朝 -Y）。原点在底部中心，所以几何 y 都以这里为 0 往 +Y（岩体里）走。
FRONT_Y = -0.45

# 程序化岩壁的内立面是向外倾的（约 0.22 m/m）。模块只跟一部分倾斜，
# 越往上越贴进岩壁，但正面始终略微凸出墙面 —— 这样才像扶壁，而不是一块直立的板。
LEAN = 0.11

# 暖砂岩三段色（sRGB）
DARK = (0x6D / 255.0, 0x53 / 255.0, 0x40 / 255.0)
BASE = (0xB0 / 255.0, 0x8A / 255.0, 0x68 / 255.0)
LIGHT = (0xD6 / 255.0, 0xB4 / 255.0, 0x8C / 255.0)

# 假光照方向：左前上方照过来（Blender 坐标，-Y 是正面）
LIGHT_DIR = Vector((-0.42, -0.80, 0.44)).normalized()


# ---------------------------------------------------------------- 基础工具
def lin(c):
    """sRGB 分量 -> 线性（顶点色 / glTF COLOR_0 都是线性）"""
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def smoothstep(e0, e1, x):
    if e1 <= e0:
        return 1.0 if x >= e1 else 0.0
    t = min(1.0, max(0.0, (x - e0) / (e1 - e0)))
    return t * t * (3.0 - 2.0 * t)


def mix(a, b, t):
    t = min(1.0, max(0.0, t))
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t)


def make_rock_material(name):
    """Principled + 顶点色；roughness 拉满，砂岩没有高光。"""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    bsdf.inputs["Roughness"].default_value = 0.96
    bsdf.inputs["Metallic"].default_value = 0.0
    node = None
    for kind in ("ShaderNodeVertexColor", "ShaderNodeAttribute"):
        try:
            node = nt.nodes.new(kind)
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
    """全部平滑 + 二面角超过阈值的边标 sharp：层理棱角硬、岩面主体平滑。"""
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


def bake_colors(ob, tweaks):
    """按面朝向烘假光照，再乘上逐顶点的斑驳 / AO，写进顶点色。"""
    me = ob.data
    me.update()
    attr = me.color_attributes.new(name="Col", type="FLOAT_COLOR", domain="POINT")
    nv = len(me.vertices)
    for i in range(nv):
        v = me.vertices[i]
        n = v.normal.copy()
        if n.length < 1e-6:
            n = Vector((0.0, -1.0, 0.0))
        d = n.normalized().dot(LIGHT_DIR)
        lit = 0.5 + 0.5 * d
        tw = tweaks[i] if i < len(tweaks) else 1.0
        # 0.05 的下限保证凹处真的能压到 DARK，而不只是「浅一点的米色」
        t = min(0.99, max(0.02, 0.05 + 0.95 * lit * tw))
        if t < 0.5:
            c = mix(DARK, BASE, t * 2.0)
        else:
            c = mix(BASE, LIGHT, (t - 0.5) * 2.0)
        attr.data[i].color = (lin(c[0]), lin(c[1]), lin(c[2]), 1.0)
    try:
        me.color_attributes.active_color_index = len(me.color_attributes) - 1
        me.color_attributes.render_color_index = len(me.color_attributes) - 1
    except Exception:
        pass


def make_object(name, verts, faces, tweaks, mat):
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
    ob.data.materials.append(mat)
    # 全棱面着色：0.7 m 的网格面各自成一个刻面，远看才有「凿出来」的岩石感。
    # 平滑着色会把位移抹成软垫（预览里的「泡沫」就是这么来的）。
    smooth_by_angle(ob, 1.0)
    bake_colors(ob, tweaks)
    return ob


# ---------------------------------------------------------------- 几何拼装
def solid_parts(xs, zrows, ys, back_y):
    """把「前表面高度场 + 平背面 + 四周侧壁」拼成一个封闭实体。

    xs     : 每列 X（从左到右）
    zrows  : 每行 Z，可以是标量（整行同高）或逐列数组（锯齿崖棱）
    ys     : 前表面每行每列的 Y（相对正面基准，越大越往岩体里）
    back_y : 背面 Y
    """
    nc = len(xs)
    nr = len(zrows)
    zz = []
    for r in range(nr):
        row = zrows[r]
        zz.append(list(row) if isinstance(row, (list, tuple)) else [row] * nc)

    verts = []
    for r in range(nr):
        for c in range(nc):
            verts.append((xs[c], ys[r][c], zz[r][c]))
    off = nr * nc
    for r in range(nr):
        for c in range(nc):
            verts.append((xs[c], back_y, zz[r][c]))

    faces = []
    # 前表面 / 背面
    for r in range(nr - 1):
        for c in range(nc - 1):
            a = r * nc + c
            faces.append((a, a + 1, a + 1 + nc, a + nc))
            b = off + a
            faces.append((b, b + nc, b + 1 + nc, b + 1))
    # 左右侧壁
    for r in range(nr - 1):
        a = r * nc
        faces.append((a, a + nc, off + a + nc, off + a))
        b = r * nc + nc - 1
        faces.append((b, off + b, off + b + nc, b + nc))
    # 顶 / 底
    for c in range(nc - 1):
        faces.append((c, off + c, off + c + 1, c + 1))
        b = (nr - 1) * nc + c
        faces.append((b, b + 1, off + b + 1, off + b))
    return verts, faces


def box_parts(cx, cy, cz, sx, sy, sz, rng, jitter=0.12):
    """一块带抖动的悬挑岩块（8 顶点 6 面）。"""
    hx, hy, hz = sx * 0.5, sy * 0.5, sz * 0.5
    corners = []
    for k in range(8):
        x = cx + (hx if k & 1 else -hx)
        y = cy + (hy if k & 2 else -hy)
        z = cz + (hz if k & 4 else -hz)
        corners.append(
            (
                x + rng.uniform(-jitter, jitter),
                y + rng.uniform(-jitter, jitter),
                z + rng.uniform(-jitter, jitter),
            )
        )
    faces = [
        (0, 2, 3, 1),
        (4, 5, 7, 6),
        (0, 1, 5, 4),
        (2, 6, 7, 3),
        (0, 4, 6, 2),
        (1, 3, 7, 5),
    ]
    return corners, faces


def column_noise(x, W, seed, amp):
    """同一列所有行共用的平面起伏：保持层间台阶不被噪声吃掉。"""
    u = x / max(0.001, W)
    return amp * (
        math.sin(u * 5.1 + seed) * 0.62
        + math.sin(u * 11.3 + seed * 1.7) * 0.28
        + math.sin(u * 23.0 + seed * 0.6) * 0.10
    )


def edge_taper(x, W, amount=0.55):
    """左右端面往里收：正面在端头处退进岩体，并排时接缝落在凹角里。

    收到 0.55 m 是因为模块之间会重叠 1~4 m，端面必须整个埋进邻居，
    否则会从邻居的正面穿出来，形成一条薄薄的碎三角。
    """
    return amount * smoothstep(0.26, 1.0, abs(x) / (W * 0.5)) ** 1.5


# ---------------------------------------------------------------- 岩面噪声
def hash01(i, j, seed):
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


def rock_disp(x, z, seed, amp=1.0):
    """岩面的多尺度起伏（米）：3.6 m 大块 + 1.15 m 中块 + 0.45 m 碎块。

    没有这层位移，正面就是一张平板 —— 预览里会像抹平的泡沫，而不是砂岩。
    """
    d = (fbm(x / 3.6, z / 3.6, seed, 2) - 0.5) * 0.62
    d += (fbm(x / 1.15, z / 1.15, seed + 5, 3) - 0.5) * 0.26
    d += (fbm(x / 0.45, z / 0.45, seed + 9, 2) - 0.5) * 0.075
    return d * amp


def surface_shade(x, z, recess, seed):
    """每个顶点的明暗系数：细碎斑驳 + 竖向水痕 + 凹处压暗。

    只靠面朝向烘光的话，正面法线全是 -Y，整面会是同一块米色。
    斑驳和 AO 必须逐顶点给，岩壁才有体积感。
    """
    mott = 0.78 + 0.44 * fbm(x / 1.05, z / 1.05, seed + 3, 3)
    mott *= 0.90 + 0.20 * fbm(x / 0.42, z / 0.42, seed + 19, 2)
    streak = 1.0 - 0.26 * smoothstep(0.50, 0.86, fbm(x / 2.6, 7.3, seed + 11, 2))
    ao = 1.0 - 0.50 * min(1.0, max(0.0, recess))
    return mott * streak * ao


def lumpy_rock(cx, cy, cz, sx, sy, sz, seed):
    """不规则岩块：细分二十面体 + 三轴缩放 + 噪声位移，用来做悬挑的大石头。"""
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=2, radius=1.0)
    bm.verts.ensure_lookup_table()
    verts = []
    for v in bm.verts:
        n = 0.70 + 0.55 * vnoise(
            v.co.x * 1.7 + seed, v.co.z * 1.7 + v.co.y * 0.9, int(seed) + 5
        )
        verts.append(
            (
                cx + v.co.x * sx * 0.5 * n,
                cy + v.co.y * sy * 0.5 * n,
                cz + v.co.z * sz * 0.5 * n,
            )
        )
    faces = [tuple(v.index for v in f.verts) for f in bm.faces]
    bm.free()
    return verts, faces


# ---------------------------------------------------------------- cliff_a：层状台坎
def build_cliff_a(rng, mat):
    W, H, D = 11.2, 11.4, 2.7
    cols = 16
    xs = [-W * 0.5 + W * c / cols for c in range(cols + 1)]
    seed = 1.7
    coln = [column_noise(x, W, seed, 0.22) for x in xs]
    edge = [edge_taper(x, W) for x in xs]

    # 分层：每层 1.3~1.75 m，越往上整体越往岩体里退
    layers = []
    z = 0.0
    while z < H - 1.0:
        th = min(rng.uniform(1.30, 1.75), H - 1.0 - z)
        if th < 0.5:
            break
        layers.append((z, z + th))
        z += th

    # rows = [(z 标量或逐列数组, y 基准, 明度系数)]
    rows = [(-0.4, 0.02, 0.93), (0.0, 0.02, 0.97)]
    base = 0.0
    for li, (z0, z1) in enumerate(layers):
        if li > 0:
            base += rng.uniform(0.05, 0.13)
        groove = base + rng.uniform(0.07, 0.11)
        lip = base - rng.uniform(0.05, 0.10)
        shade = 0.94 + rng.random() * 0.12
        # 层底凹槽 -> 层身 -> 层顶挑檐 -> 台坎顶面
        rows.append((z0 + 0.045, groove, shade * 0.80))
        rows.append((z0 + 0.17, base + 0.005, shade))
        rows.append((z0 + 0.52 * (z1 - z0), base - 0.015, shade))
        rows.append((z1 - 0.085, lip, shade * 1.04))
        rows.append((z1, lip, shade * 1.04))

    z_top = layers[-1][1] if layers else H - 1.0
    rows.append((z_top + 0.32, base + 0.11, 0.90))
    # 锯齿崖棱：逐列不同高度，带几处 1 m 以上的大落差（不能是一排正弦小齿）
    crest = []
    for c in range(cols + 1):
        h = 0.5 + 0.5 * math.sin(c * 0.83 + 1.4)
        step = 0.0
        if c in (3, 4, 9, 13):
            step = 0.55 + rng.random() * 0.75
        elif c in (10, 11):
            step = -0.35
        crest.append(min(H, z_top + 0.55 + h * 0.55 + step + rng.uniform(0.0, 0.22)))
    rows.append((crest, base + 0.34, 0.86))

    zrows = [r[0] for r in rows]
    tweaks = []
    ys = []
    for r, (_, ybase, shade) in enumerate(rows):
        line = []
        zrow = zrows[r]
        for c in range(cols + 1):
            zc = zrow[c] if isinstance(zrow, (list, tuple)) else zrow
            # 每一行的横向波浪相位不同：层理线在平面上被掰成不规则折线，
            # 而不是一条横贯整个模块的死直线。
            wob = 0.13 * math.sin(xs[c] / 1.9 + r * 1.35) + 0.06 * math.sin(xs[c] / 0.8 - r * 0.7)
            disp = rock_disp(xs[c], zc, 13)
            dev = coln[c] + edge[c] + wob + disp
            y = ybase + dev + LEAN * zc
            line.append(y)
            # 越往岩体里凹越暗：凹槽、裂缝、剥落面自然出阴影
            recess = min(1.0, max(0.0, dev / 0.24))
            tweaks.append(shade * surface_shade(xs[c], zc, recess, 13))
        ys.append(line)

    verts, faces = solid_parts(xs, zrows, ys, D)
    return make_object("cliff_a", verts, faces, tweaks, mat)


# ---------------------------------------------------------------- cliff_b：垂直节理
def build_cliff_b(rng, mat):
    W, H, D = 10.6, 10.2, 2.9
    cracks = [(-1.85, 0.10), (1.45, 0.13)]
    crack_depth = 0.46

    # 列：(x, 是否裂缝, 块号)
    cols = []
    x = -W * 0.5
    cols.append((x, False, 0))
    for bi, (cx, cw) in enumerate(cracks):
        span = cx - x
        n = max(1, int(round(span / 0.62)))
        for k in range(1, n):
            cols.append((x + span * k / n, False, bi))
        cols.append((cx, False, bi))
        cols.append((cx + 0.018, True, bi))
        cols.append((cx + cw - 0.018, True, bi))
        cols.append((cx + cw, False, bi + 1))
        x = cx + cw
    span = W * 0.5 - x
    n = max(1, int(round(span / 0.62)))
    for k in range(1, n + 1):
        cols.append((x + span * k / n, False, 2))
    xs = [c[0] for c in cols]
    ncol = len(xs)

    block_y = [0.0, 0.105, 0.035]
    coln = [column_noise(v, W, 3.1, 0.20) for v in xs]
    edge = [edge_taper(v, W) for v in xs]

    # 水平层理（比 a 含蓄，主戏是竖缝）
    layers = []
    z = 0.0
    while z < H - 1.1:
        th = min(rng.uniform(1.45, 1.90), H - 1.1 - z)
        if th < 0.6:
            break
        layers.append((z, z + th))
        z += th

    rows = [(-0.4, 0.02, 0.92), (0.0, 0.02, 0.96)]
    base = 0.0
    for li, (z0, z1) in enumerate(layers):
        if li > 0:
            base += rng.uniform(0.04, 0.10)
        shade = 0.94 + rng.random() * 0.12
        rows.append((z0 + 0.04, base + rng.uniform(0.03, 0.05), shade * 0.90))
        rows.append((z0 + 0.16, base + 0.005, shade))
        rows.append((z0 + 0.55 * (z1 - z0), base - 0.010, shade))
        rows.append((z1 - 0.06, base - rng.uniform(0.025, 0.045), shade * 1.04))
    rows.append((H - 0.55, base + 0.16, 0.90))
    top = []
    for c in range(ncol):
        top.append(min(H, H - 0.55 + 0.30 + 0.25 * (0.5 + 0.5 * math.sin(c * 0.7 + 0.4))))
    rows.append((top, base + 0.30, 0.86))

    # 剥落凹面（两处，位置错开）
    spalls = [(-3.30, 3.1, 1.95, 0.20), (2.85, 6.4, 1.55, 0.16)]

    zrows = [r[0] for r in rows]
    tweaks = []
    ys = []
    for r, (_, ybase, shade) in enumerate(rows):
        line = []
        zrow = zrows[r]
        for c in range(ncol):
            xv, is_crack, blk = cols[c]
            zc = zrow[c] if isinstance(zrow, (list, tuple)) else zrow
            # 每块石头自己的水平色带：不然三个块的行是齐的，整面像砖墙
            band = 0.045 * math.floor((zc + blk * 0.55) / 1.1)
            wob = 0.10 * math.sin(xv / 2.1 + r * 1.5)
            dev = coln[c] + edge[c] + band + wob + rock_disp(xv, zc, 29)
            y = ybase + block_y[blk] + dev + LEAN * zc
            recess = min(1.0, max(0.0, dev / 0.28))
            if is_crack:
                # 裂缝一直裂到底：所有行都加同样的深度
                y += crack_depth
                recess = 1.0
            else:
                for sx, sz, sr, sd in spalls:
                    d = math.hypot(xv - sx, (zc - sz) * 0.85)
                    if d < sr:
                        k = 1.0 - (d / sr) ** 2
                        y += sd * k * 1.5
                        recess = max(recess, k * 0.85)
            line.append(y)
            tweaks.append(shade * surface_shade(xv, zc, recess, 29))
        ys.append(line)

    verts, faces = solid_parts(xs, zrows, ys, D)
    return make_object("cliff_b", verts, faces, tweaks, mat)


# ---------------------------------------------------------------- cliff_c：上凸下凹
def build_cliff_c(rng, mat):
    W, H, D = 11.4, 12.0, 2.40
    cols = 18
    xs = [-W * 0.5 + W * c / cols for c in range(cols + 1)]
    coln = [column_noise(x, W, 5.3, 0.18) for x in xs]
    edge = [edge_taper(x, W) for x in xs]

    # 竖向剖面：下半段掏空（undercut），中段最凹，上半段外凸成屋檐
    # 注意这里是「高度场」，所谓外凸就是同一高度上 y 更小（更靠路），
    # 上面的值必须小于下面的值，才会在光照上读出「檐口压着凹腔」。
    prof = [
        (0.00, 0.05),
        (0.08, 0.18),
        (0.16, 0.45),
        (0.26, 0.80),
        (0.34, 0.95),
        (0.42, 0.88),
        (0.50, 0.62),
        (0.58, 0.30),
        (0.64, 0.02),
        (0.70, -0.12),
        (0.76, -0.16),
        (0.82, -0.02),
        (0.88, 0.14),
        (0.94, 0.24),
        (1.00, 0.34),
    ]

    def profile(z):
        k = min(1.0, max(0.0, z / H))
        for i in range(len(prof) - 1):
            a, b = prof[i], prof[i + 1]
            if a[0] <= k <= b[0]:
                t = (k - a[0]) / max(1e-6, b[0] - a[0])
                t = t * t * (3.0 - 2.0 * t)
                return a[1] + (b[1] - a[1]) * t
        return prof[-1][1]

    # 行：0.5 m 一排，另在三条层理线处插一对窄行做凹槽
    bedding = [2.6, 5.4, 8.2]
    zs = [-0.4, 0.0]
    z = 0.5
    while z < H - 0.9:
        near = min(abs(z - b) for b in bedding)
        if near > 0.35:
            zs.append(z)
        z += 0.5
    for b in bedding:
        zs.append(b - 0.05)
        zs.append(b + 0.035)
    zs.append(H - 0.9)
    zs.append(H)
    zs = sorted(set(round(v, 3) for v in zs))

    rows = []
    for zv in zs:
        y = profile(max(0.0, zv))
        # 层理线处再缩进一点，做出水平凹槽
        notch = 0.0
        for b in bedding:
            if abs(zv - (b + 0.035)) < 1e-3:
                notch = 0.045
        rows.append((zv, y + notch, 0.93 + rng.random() * 0.14))

    zrows = [r[0] for r in rows]
    tweaks = []
    ys = []
    for r, (zv, ybase, shade) in enumerate(rows):
        line = []
        for c in range(cols + 1):
            wob = 0.11 * math.sin(xs[c] / 2.0 + r * 1.4)
            dev = coln[c] + edge[c] + wob + rock_disp(xs[c], zv, 47)
            y = ybase + dev + LEAN * zv
            line.append(y)
            recess = min(1.0, max(0.0, dev / 0.26))
            tweaks.append(shade * surface_shade(xs[c], zv, recess, 47))
        ys.append(line)

    verts, faces = solid_parts(xs, zrows, ys, D)

    # 崖顶不再加独立岩块：试过两版，硬阴影会在墙面上打出一块像破洞的黑斑，
    # 远景看反而更假。undercut 剖面本身已经足够区分这个变体。

    return make_object("cliff_c", verts, faces, tweaks, mat)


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
        f"bbox=({bmin.x:.2f},{bmin.y:.2f},{bmin.z:.2f})..({bmax.x:.2f},{bmax.y:.2f},{bmax.z:.2f})"
    )
    return tris


# ---------------------------------------------------------------- 预览渲染（可选）
def aim_at(ob, target):
    d = Vector(target) - ob.location
    ob.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()


def preview_render(objs):
    scene = bpy.context.scene
    os.makedirs(PREVIEW_DIR, exist_ok=True)

    # 三个模块并排，地面在 z=0
    span = 13.2
    for i, (name, ob) in enumerate(objs):
        ob.location.x = (i - 1) * span

    bpy.ops.mesh.primitive_plane_add(size=90, location=(0, 0, 0))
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
        aim_at(lt, (0.0, 0.0, 6.0))
        return lt

    # 主光是硬一点的太阳光：柔光会把刻面全抹平，看不出岩石的棱
    bpy.ops.object.light_add(type="SUN", location=(18.0, -22.0, 26.0))
    sun = bpy.context.object
    sun.name = "KeySun"
    sun.data.energy = 3.6
    sun.data.angle = 0.02
    aim_at(sun, (0.0, 0.0, 4.0))
    area("FillLight", (-16.0, -10.0, 9.0), 420, 16.0)
    area("RimLight", (2.0, 16.0, 14.0), 600, 10.0)

    # AgX 会把高光压平：预览看不出顶点色的斑驳。用 Standard 直接看原始色。
    try:
        scene.view_settings.view_transform = "Standard"
        scene.view_settings.look = "None"
        scene.view_settings.exposure = 0.0
        scene.view_settings.gamma = 1.0
    except Exception:
        pass

    bpy.ops.object.camera_add(location=(0.0, -16.0, 7.0))
    cam = bpy.context.object
    cam.name = "PreviewCam"
    cam.data.lens = 50
    scene.camera = cam

    scene.render.resolution_x = 1000
    scene.render.resolution_y = 700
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

    shots = []
    for i, (name, ob) in enumerate(objs):
        cx = ob.location.x
        # 正面 3/4（从赛道一侧看）
        shots.append((f"rocks_{name}_front34", (cx + 13.0, -24.0, 8.5), (cx, 0.0, 5.2)))
        # 侧面：看 undercut / 屋檐的轮廓
        shots.append((f"rocks_{name}_side", (cx + 25.0, -5.0, 7.5), (cx, 0.0, 5.2)))

    def shoot(eng):
        scene.render.engine = eng
        for fname, loc, target in shots:
            cam.location = loc
            cam.data.lens = 46
            aim_at(cam, target)
            scene.render.filepath = os.path.join(PREVIEW_DIR, f"{fname}.png")
            bpy.ops.render.render(write_still=True)

    try:
        shoot(engine)
        print(f"ROCKS_PREVIEW_OK engine={engine} dir={PREVIEW_DIR}")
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
        print(f"ROCKS_PREVIEW_OK engine=BLENDER_WORKBENCH dir={PREVIEW_DIR}")


# ---------------------------------------------------------------- 主流程
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.scene.unit_settings.system = "METRIC"
os.makedirs(OUT_DIR, exist_ok=True)

MAT = make_rock_material("CanyonRock")
builders = (
    ("cliff_a", build_cliff_a),
    ("cliff_b", build_cliff_b),
    ("cliff_c", build_cliff_c),
)

objs = []
total_tris = 0
for i, (name, fn) in enumerate(builders):
    rng = random.Random(0xC0FFEE + i * 7919)
    ob = fn(rng, MAT)
    objs.append((name, ob))
    total_tris += export_one(ob, os.path.join(OUT_DIR, f"{name}.glb"))

print(f"ROCKS_EXPORT_OK files={len(objs)} tris={total_tris} dir={OUT_DIR}")

if os.environ.get("ROCKS_PREVIEW") == "1":
    preview_render(objs)
