import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Track } from './track';
import type { TrackTheme } from './trackDefs';
import { buildVegScatter } from './vegScatter';

export interface Scenery {
  group: THREE.Group;
  sun: THREE.DirectionalLight;
  update(kartPos: THREE.Vector3): void;
  dispose(): void;
}

const SUN_OFFSET = new THREE.Vector3(90, 140, 70);

// 云层：3D 值噪声直接按视线方向采样，不再把方向投到水平面上——
// 平面投影在天顶会把噪声格子径向拉长，被阈值切出边界笔直的白色折片。
// 云在地平线附近的仰角淡出阈值（sin 仰角）：10° 以下完全透明，22° 以上完全显示。
// 想调云离地平线多近才出现，改这两个角度即可。
const CLOUD_FADE_LO = Math.sin((10 * Math.PI) / 180);
const CLOUD_FADE_HI = Math.sin((22 * Math.PI) / 180);

// 云覆盖率阈值（smoothstep 的 lo/hi，作用在 3 个八度的 fbm3 上，值域 0~0.875）。
// 过渡带 hi-lo ≥ 0.30：云边是宽的渐变，不会被阈值切成硬边细丝。
// 沙漠少云（阈值高），森林多云（阈值低），中间按 cloudAmount 用 mix 插值。
const CLOUD_COVER_DESERT_LO = 0.58;
const CLOUD_COVER_DESERT_HI = 0.92;
const CLOUD_COVER_FOREST_LO = 0.44;
const CLOUD_COVER_FOREST_HI = 0.84;

// 大尺度云团遮罩：低于 lo 完全晴空，高于 hi 才可能成云，让云成团、留出大片晴空。
const CLOUD_MASK_LO = 0.34;
const CLOUD_MASK_HI = 0.62;

// 天顶淡出：h 超过 0.72 后逐渐压到 35% 不透明度，避免天顶出现孤立云块。
const CLOUD_ZENITH_FADE_LO = 0.72;
const CLOUD_ZENITH_FADE_HI = 0.98;
const CLOUD_ZENITH_KEEP = 0.35;

// 远景台地基色压暗系数：0.66 ≈ 明度降 34%，只压明度、不动色相，避免发白。
const MESA_DARKEN = 0.66;

// 台地竖向渐变：底部混入雾色的比例（空气透视），顶部保留更多基色。
// 场景雾本身还会再压一层，所以烘焙量不能再高，否则台地会被洗成一块白纸。
const MESA_TOP_FOG_MIX = 0.05;
const MESA_BOTTOM_FOG_MIX = 0.24;
// 台地朝向明暗：按面法线和假太阳方向点乘，向阳面提亮、背阳面压暗。
const MESA_LIT = 1.06;
const MESA_SHADE = 0.82;

// 天空低空淡蓝色（线性空间）：主渐变从它过渡到 theme.skyZenith。
// 直接拿地平线暖色和天顶深蓝做线性插值会经过灰点，天空就会发灰紫。
const SKY_LOW_BLUE: readonly [number, number, number] = [0.42, 0.62, 0.92];

// 云的不透明度上限：压到 0.50 后云是半透的，不会出现死白的硬边薄片。
const CLOUD_MAX_OPACITY = 0.5;

/** Deterministic PRNG (mulberry32). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function random(): number {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Bounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  cx: number;
  cz: number;
  radius: number;
}

function trackBounds(track: Track): Bounds {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const scan = (points: ReadonlyArray<{ x: number; z: number }>): void => {
    for (const p of points) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }
  };
  scan(track.layout.main.points);
  for (const b of track.layout.branches) scan(b.points);
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const radius = Math.max(maxX - minX, maxZ - minZ) * 0.5;
  return { minX, maxX, minZ, maxZ, cx, cz, radius };
}

/**
 * 用 HSL 生成基色的明暗 / 色相变体，避免程序化纹理的颜色死板。
 * lightness 是明度倍率（1 = 原色），hueShift 是色相偏移，satScale 是饱和度倍率。
 */
function tint(hex: number, lightness: number, hueShift = 0, satScale = 1): string {
  const color = new THREE.Color(hex);
  const hsl = { h: 0, s: 0, l: 0 };
  color.getHSL(hsl, THREE.SRGBColorSpace);
  color.setHSL(
    hsl.h + hueShift,
    THREE.MathUtils.clamp(hsl.s * satScale, 0, 1),
    THREE.MathUtils.clamp(hsl.l * lightness, 0, 1),
    THREE.SRGBColorSpace,
  );
  return `#${color.getHexString(THREE.SRGBColorSpace)}`;
}

/** 同 tint，但直接产出带 alpha 的 rgba()，供 Canvas 渐变使用。 */
function tintAlpha(
  hex: number,
  lightness: number,
  hueShift: number,
  satScale: number,
  alpha: number,
): string {
  const css = tint(hex, lightness, hueShift, satScale);
  const r = parseInt(css.slice(1, 3), 16);
  const g = parseInt(css.slice(3, 5), 16);
  const b = parseInt(css.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * 地表大尺度明暗：平铺贴图只有一个 43 m 的尺度，几公里宽的沙漠看起来
 * 就像一张纯色纸。这里按世界坐标叠几个八度的值噪声，烘到地面顶点色上，
 * 得到一两百米级的深浅沙斑；顶点色只做贴图的乘数，不会盖掉细节。
 */
function hash2(ix: number, iz: number): number {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function valueNoise2(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);
  return (a + (b - a) * ux) * (1 - uz) + (c + (d - c) * ux) * uz;
}

/** 返回 0~1 的低频地表色调，基础波长约 210 m。 */
function groundTone(x: number, z: number): number {
  let value = 0;
  let amp = 0.55;
  let freq = 1 / 210;
  for (let octave = 0; octave < 3; octave++) {
    value += valueNoise2(x * freq + octave * 17.3, z * freq - octave * 9.1) * amp;
    amp *= 0.5;
    freq *= 2.1;
  }
  // 0.55 + 0.275 + 0.1375 = 0.9625，除以它把值域拉回 0~1
  return value / 0.9625;
}

/**
 * 程序化地面贴图：底色 + 大块柔光色斑 + 土块碎石 + 细噪点。
 * 平铺后赛道外不再是一张纯色纸；固定种子保证每次加载完全一致。
 */
function groundTexture(theme: TrackTheme): THREE.CanvasTexture {
  const size = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rand = mulberry32(theme.scenery === 'forest' ? 0x51f0e57 : 0x51f0e58);

  if (ctx) {
    ctx.fillStyle = tint(theme.groundColor, 1);
    ctx.fillRect(0, 0, size, size);

    // 无缝平铺：元素跨边界时在对侧补画，避免 repeat 后出现网格接缝。
    const wrap = (x: number, y: number, r: number, draw: (px: number, py: number) => void): void => {
      for (let ox = -1; ox <= 1; ox++) {
        const px = x + ox * size;
        if (px + r < 0 || px - r > size) continue;
        for (let oy = -1; oy <= 1; oy++) {
          const py = y + oy * size;
          if (py + r < 0 || py - r > size) continue;
          draw(px, py);
        }
      }
    };

    // 大块柔光色斑：模拟草皮 / 沙地的深浅起伏。
    for (let i = 0; i < 200; i++) {
      const x = rand() * size;
      const y = rand() * size;
      const r = 40 + rand() * 140;
      const l = 0.82 + rand() * 0.42;
      const hue = (rand() - 0.5) * 0.02;
      wrap(x, y, r, (px, py) => {
        const gradient = ctx.createRadialGradient(px, py, 0, px, py, r);
        gradient.addColorStop(0, tintAlpha(theme.groundColor, l, hue, 1, 1));
        gradient.addColorStop(0.6, tintAlpha(theme.groundColor, l, hue, 1, 0.4));
        gradient.addColorStop(1, tintAlpha(theme.groundColor, l, hue, 1, 0));
        ctx.globalAlpha = 0.3;
        ctx.fillStyle = gradient;
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fill();
      });
    }
    ctx.globalAlpha = 1;

    // 中等颗粒：土块 / 碎石，椭圆 + 明暗抖动。
    for (let i = 0; i < 4000; i++) {
      const x = rand() * size;
      const y = rand() * size;
      const rx = 1 + rand() * 6;
      const ry = rx * (0.55 + rand() * 0.7);
      const rot = rand() * Math.PI;
      const l = 0.72 + rand() * 0.6;
      const alpha = 0.1 + rand() * 0.18;
      const css = tintAlpha(theme.groundColor, l, (rand() - 0.5) * 0.03, 0.9, alpha);
      wrap(x, y, Math.max(rx, ry), (px, py) => {
        ctx.fillStyle = css;
        ctx.beginPath();
        ctx.ellipse(px, py, rx, ry, rot, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    // 1px 细噪点：打散平铺后的规则感。
    for (let i = 0; i < 20000; i++) {
      const x = rand() * size;
      const y = rand() * size;
      const l = 0.7 + rand() * 0.7;
      const css = tintAlpha(theme.groundColor, l, 0, 1, 0.02 + rand() * 0.08);
      wrap(x, y, 1, (px, py) => {
        ctx.fillStyle = css;
        ctx.fillRect(px, py, 1, 1);
      });
    }

    if (theme.scenery === 'forest') {
      // 短草笔画：略偏黄绿，让草地有纤维感。
      for (let i = 0; i < 900; i++) {
        const x = rand() * size;
        const y = rand() * size;
        const len = 2 + rand() * 3;
        const ang = rand() * Math.PI * 2;
        const css = tintAlpha(theme.groundColor, 1.05 + rand() * 0.25, -0.045, 1.15, 0.15);
        wrap(x, y, len, (px, py) => {
          ctx.strokeStyle = css;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(px + Math.cos(ang) * len, py + Math.sin(ang) * len);
          ctx.stroke();
        });
      }
    } else {
      // 横向风蚀细纹：模拟沙地上被风吹出的流线。
      for (let i = 0; i < 500; i++) {
        const x = rand() * size;
        const y = rand() * size;
        const w = 20 + rand() * 70;
        const h = 1 + rand();
        const l = 0.85 + rand() * 0.35;
        const css = tintAlpha(theme.groundColor, l, 0, 0.85, 0.08);
        wrap(x, y, w, (px, py) => {
          ctx.fillStyle = css;
          ctx.fillRect(px - w * 0.5, py, w, h);
        });
      }
    }
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(96, 96);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.needsUpdate = true;
  return texture;
}

/**
 * 针叶树剪影：LatheGeometry 沿 y 分层外扩再收窄，形成 2~4 层叠檐。
 * Lathe 要求 x >= 0 且 y 单调递增，所以每层只取「窄 → 宽 → 窄」三个点。
 */
function firGeometry(tiers: number, radius: number, height: number, segments: number): THREE.LatheGeometry {
  const points: THREE.Vector2[] = [new THREE.Vector2(0.001, 0)];
  const tierHeight = height / tiers;
  for (let k = 0; k < tiers; k++) {
    // 越往上层叠半径越小，整体保持锥形轮廓。
    const taper = tiers > 1 ? 1 - 0.5 * (k / (tiers - 1)) : 1;
    const r = radius * taper;
    const y0 = k * tierHeight;
    points.push(new THREE.Vector2(r * 0.22, y0));
    points.push(new THREE.Vector2(r, y0 + tierHeight * 0.3));
    points.push(new THREE.Vector2(r * 0.2, y0 + tierHeight * 0.92));
  }
  points.push(new THREE.Vector2(0.001, height));
  return new THREE.LatheGeometry(points, segments);
}

/** 仙人掌柱体：在圆柱侧面按角度叠加余弦棱纹，做出纵向肉质感。 */
function cactusGeometry(): THREE.CylinderGeometry {
  // 棱纹要够深才挡得住阳光：原来 0.09 的起伏在几十米外就被光照抹平，
  // 远远看去只是几根绿色水管。
  const ribs = 12;
  const geometry = new THREE.CylinderGeometry(0.44, 0.62, 5.2, ribs, 4);
  const pos = geometry.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (r < 1e-4) continue; // 顶 / 底圆心不参与棱纹
    const angle = Math.atan2(z, x);
    const k = 1 + 0.13 * Math.cos(angle * ribs);
    pos.setX(i, Math.cos(angle) * r * k);
    pos.setZ(i, Math.sin(angle) * r * k);
  }
  pos.needsUpdate = true;
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * 仙人掌手臂：先横着伸出去，再向上折。
 * 单根斜圆柱看着像插在柱身上的棍子；折一次才有巨柱仙人掌的轮廓。
 * 几何体原点在贴住柱身的截面中心，局部 +X 指向外侧。
 */
function cactusArmGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const up = new THREE.Vector3(0, 1, 0);

  // 从 from 到 to 的一段锥柱；圆柱默认沿 +Y，这里旋到实际方向再平移到中点
  const segment = (
    radiusBottom: number,
    radiusTop: number,
    from: THREE.Vector3,
    to: THREE.Vector3,
  ): THREE.BufferGeometry => {
    const dir = to.clone().sub(from);
    const length = dir.length();
    const geometry = new THREE.CylinderGeometry(radiusTop, radiusBottom, length, 7, 1);
    const quat = new THREE.Quaternion().setFromUnitVectors(up, dir.clone().normalize());
    geometry.applyQuaternion(quat);
    geometry.translate(
      from.x + dir.x * 0.5,
      from.y + dir.y * 0.5,
      from.z + dir.z * 0.5,
    );
    return geometry;
  };

  const origin = new THREE.Vector3(0, 0, 0);
  const elbow = new THREE.Vector3(0.56, 0.2, 0);
  const tip = new THREE.Vector3(0.66, 1.62, 0);
  parts.push(segment(0.2, 0.16, origin, elbow));
  parts.push(segment(0.16, 0.13, elbow, tip));
  // 拐点补个球：两段圆柱直接相接，接缝处会露出一个 V 形暗口
  const joint = new THREE.SphereGeometry(0.165, 7, 5);
  joint.translate(elbow.x, elbow.y, elbow.z);
  parts.push(joint);
  // 手臂顶端封个圆头，不然截面上会露一个六边形的平口
  const cap = new THREE.SphereGeometry(0.14, 7, 5);
  cap.scale(1, 0.75, 1);
  cap.translate(tip.x, tip.y, tip.z);
  parts.push(cap);

  const merged = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  if (!merged) {
    // 合并失败也不能让整片仙人掌消失：退化成单段手臂
    return segment(0.18, 0.14, origin, tip);
  }
  return merged;
}

/**
 * 远景山脊环：一整圈带锯齿顶边的「墙」，围在赛道外侧。
 *
 * 早先用 InstancedMesh 拼一条条独立山脊，每个实例两端都要落回地面，
 * 接缝处必然出现 V 形缺口，远看是一排尖牙。改成单个闭合环后，
 * 顶边用「一组锥形山峰取最大值」生成：峰尖、谷深，才是山脉剪影，
 * 而不是正弦叠加出来的圆滚滚沙丘。
 *
 * 材质用 MeshBasicMaterial：几百米外的山体本来就只剩大气散射的颜色，
 * 不再参与光照，避免背光面黑成一块板。
 */
function createRidgeRing(
  seed: number,
  radius: number,
  minHeight: number,
  maxHeight: number,
  fogColor: THREE.Color,
  rockColor: THREE.Color,
  footBlend: number,
  peakBlend: number,
): THREE.BufferGeometry {
  const rand = mulberry32(seed);
  // 环是整场最显眼的背景，顶点密度要够：288 段 × 23 行 ≈ 6.6k 顶点，
  // 静态、无光照、无阴影，这点开销换来的是能画得出来的岩层与冲沟。
  const segments = 288;
  // 沿圆周撒一圈锥形山峰，半宽略大于间距，相邻山峰会自然叠成山脊
  const peaks: Array<{ a: number; w: number; h: number }> = [];
  const peakCount = 32 + Math.floor(rand() * 16);
  for (let i = 0; i < peakCount; i++) {
    peaks.push({
      a: (i / peakCount) * Math.PI * 2 + (rand() - 0.5) * 0.14,
      w: 0.07 + rand() * 0.10,
      h: 0.3 + rand() * 0.7,
    });
  }

  const heights: number[] = [];
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    let t = 0;
    for (const pk of peaks) {
      let d = Math.abs(a - pk.a);
      if (d > Math.PI) d = Math.PI * 2 - d;
      const q = 1 - d / pk.w;
      if (q <= 0) continue;
      // 锥形剖面取最大：峰顶是尖的，两峰之间落成 V 形谷。
      // 指数大于 1 让肩部收得更快，峰与峰之间才有真正的垭口，而不是一串圆包。
      const v = pk.h * Math.pow(q, 1.7);
      if (v > t) t = v;
    }
    heights.push(Math.min(1, t));
  }

  // 雾直接烘进顶点色：环离得远，靠 scene.fog 会因为相机偏在赛道一侧
  // 而忽浓忽淡；自己控制「山脚融进雾、峰顶留一点岩石色」更稳。
  const footColor = fogColor.clone().lerp(rockColor, 1 - footBlend);
  const peakColor = fogColor.clone().lerp(rockColor, 1 - peakBlend);
  const color = new THREE.Color();
  const bottom = -18;

  // 假光照：沿脊线坡度算一点明暗——朝太阳的坡提亮、背光坡压暗。
  // 山体本身只是一面竖墙，不加这层明暗就永远是一块平涂的纸片。
  const sunAz = Math.atan2(SUN_OFFSET.z, SUN_OFFSET.x);
  const sunX = Math.cos(sunAz);
  const sunZ = Math.sin(sunAz);
  const rawShade: number[] = [];
  for (let i = 0; i <= segments; i++) {
    const prev = heights[(i - 2 + segments) % segments]!;
    const next = heights[(i + 2) % segments]!;
    const dh = next - prev;
    const a = (i / segments) * Math.PI * 2;
    const dir = dh >= 0 ? 1 : -1;
    const uphillX = -Math.sin(a) * dir;
    const uphillZ = Math.cos(a) * dir;
    const facing = uphillX * sunX + uphillZ * sunZ;
    const steep = Math.min(1, Math.abs(dh) * 14);
    rawShade.push(1 + 0.3 * facing * steep);
  }
  // 5 点平滑：否则每一列都是一条竖条纹，像挂了帘子
  const shade: number[] = [];
  for (let i = 0; i <= segments; i++) {
    let sum = 0;
    for (let k = -2; k <= 2; k++) sum += rawShade[(i + k + segments) % segments]!;
    shade.push(sum / 5);
  }

  const positions: number[] = [];
  const colors: number[] = [];
  // 山体给多行顶点，才能做出「岩层横纹 + 沿坡冲沟」，而不是一整面平墙。
  // 行数太少时 strata 的相位在顶点之间被插值抹平，最后只剩一条大渐变。
  const rows = 22;
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    // 山脊轮廓再叠一层整数倍频的锯齿，破掉「一圈规则圆锥」的剪影；
    // 频率取整数倍，i=segments 与 i=0 的接缝才对得上。
    const jag = 0.14 * Math.sin(a * 41 + seed * 0.001) + 0.08 * Math.sin(a * 97 + 2.3);
    const baseT = heights[i]!;
    const t = Math.max(0, Math.min(1, baseT * (1 + jag)));
    const h = minHeight + t * (maxHeight - minHeight);
    const k = shade[i]!;
    for (let r = 0; r <= rows; r++) {
      const v = r / rows;
      const y = bottom + (h - bottom) * v;
      // 越往上越向圆心收一点：远看有「山体往里收」的坡度，不是一堵墙
      const lean = radius * (0.012 * v + 0.006 * Math.sin(a * 29 + v * 7));
      const rr = radius - lean;
      const x = Math.cos(a) * rr;
      const z = Math.sin(a) * rr;
      const yn = Math.max(0, Math.min(1, y / Math.max(h, 1)));
      // 明暗只作用在山体上半部分，山脚交给雾
      const kFoot = 1 + (k - 1) * (0.3 + 0.7 * v);
      // 岩层横纹：两组频率叠出厚薄不一的层理。最细一组按行数控制，
      // 超过顶点采样率就会走样成噪点，所以大概 10 个周期封顶。
      const bandA = Math.sin(yn * 19.0 + a * 1.7 + 0.6);
      const bandB = Math.sin(yn * 9.0 + a * 0.9 + 2.1);
      const strata = 1 + 0.030 * bandA + 0.045 * bandB;
      // 冲沟：按角度撒竖纹，越靠近山脊越收窄；整数倍频保证接缝对得上
      const gullyDepth = 0.055 * (1 - v * 0.55);
      const gully = 1 + gullyDepth * (0.7 * Math.sin(a * 47 + 0.4) + 0.3 * Math.sin(a * 29 + 2.2));
      // 低频色差：让山脉不同段有自己的冷暖，不像一整块同色板
      const tint = 1 + 0.04 * Math.sin(a * 3.7 + 1.2);
      const shadeV = kFoot * strata * gully * tint;
      positions.push(x, y, z);
      color.copy(footColor).lerp(peakColor, (0.5 + t * 0.5) * v);
      color.multiplyScalar(shadeV);
      // 山脚空气最厚：把下半截整体往雾色拉。否则远山会像一堵插在地平线上的
      // 暗墙，地平线上出现一条比天空和沙漠都脏的灰带。
      color.lerp(fogColor, Math.pow(1 - v, 2.0) * 0.9);
      colors.push(color.r, color.g, color.b);
    }
  }

  const indices: number[] = [];
  const stride = rows + 1;
  for (let i = 0; i < segments; i++) {
    for (let r = 0; r < rows; r++) {
      const a0 = i * stride + r;
      const a1 = a0 + 1;
      const b0 = a0 + stride;
      const b1 = b0 + 1;
      // 绕序朝圆心，从赛道上看到的是内表面
      indices.push(a0, b0, a1, b0, b1, a1);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  // vertexColors 为 true 时必须提供 color 属性，否则整块会渲染成黑色
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  return geometry;
}

export function createScenery(scene: THREE.Scene, track: Track): Scenery {
  const group = new THREE.Group();
  group.name = 'scenery';
  const theme: TrackTheme = track.theme;
  const bounds = trackBounds(track);
  const disposables: Array<{ dispose(): void }> = [];

  // ---------------------------------------------------------------------------
  // Sky dome
  // ---------------------------------------------------------------------------
  const skyGeometry = new THREE.SphereGeometry(2200, 96, 64);
  const sunDirection = SUN_OFFSET.clone().normalize();
  const skyMaterial = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      horizonColor: { value: new THREE.Color(theme.skyHorizon) },
      zenithColor: { value: new THREE.Color(theme.skyZenith) },
      sunColor: { value: new THREE.Color(theme.sunColor) },
      sunDirection: { value: sunDirection },
      uTime: { value: 0 },
      // 沙漠是晴空，云要少很多；森林多云
      cloudAmount: { value: theme.scenery === 'desert' ? 0.42 : 1.0 },
    },
    vertexShader: /* glsl */ `
      // 天球跟着相机走（见 onBeforeRender），所以方向要减掉相机位置，
      // 否则云和太阳会随着相机平移而漂移。
      varying vec3 vDir;

      void main() {
        vec4 worldPosition = modelMatrix * vec4(position, 1.0);
        vDir = worldPosition.xyz - cameraPosition;
        gl_Position = projectionMatrix * viewMatrix * worldPosition;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 horizonColor;
      uniform vec3 zenithColor;
      uniform vec3 sunColor;
      uniform vec3 sunDirection;
      uniform float uTime;
      uniform float cloudAmount;
      varying vec3 vDir;

      // 云用 3D 值噪声，直接按视线方向采样（不再做平面投影）。
      // hash31：Dave Hoskins 的无 sin 哈希，比 sin(dot()) 在移动端精度/性能都稳。
      float hash31(vec3 p) {
        p = fract(p * 0.1031);
        p += dot(p, p.yzx + 31.32);
        return fract((p.x + p.y) * p.z);
      }
      // 三线性插值的值噪声：f*f*(3-2f) 平滑，格子之间没有硬边。
      float valueNoise3(vec3 p) {
        vec3 i = floor(p);
        vec3 f = fract(p);
        vec3 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(
            mix(hash31(i + vec3(0.0, 0.0, 0.0)), hash31(i + vec3(1.0, 0.0, 0.0)), u.x),
            mix(hash31(i + vec3(0.0, 1.0, 0.0)), hash31(i + vec3(1.0, 1.0, 0.0)), u.x),
            u.y
          ),
          mix(
            mix(hash31(i + vec3(0.0, 0.0, 1.0)), hash31(i + vec3(1.0, 0.0, 1.0)), u.x),
            mix(hash31(i + vec3(0.0, 1.0, 1.0)), hash31(i + vec3(1.0, 1.0, 1.0)), u.x),
            u.y
          ),
          u.z
        );
      }
      // 3 个八度的 fbm，权重 0.5/0.25/0.125（值域 0~0.875）。
      // 不用 5 个八度：最高频层正是「折纸碎片」的主要来源。
      float fbm3(vec3 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 3; i++) {
          v += a * valueNoise3(p);
          p = p * 2.02 + 7.3;
          a *= 0.5;
        }
        return v;
      }

      void main() {
        vec3 dir = normalize(vDir);
        float h = dir.y;
        // 仰角 → 渐变参数：h<0 归零；0.55 次幂让蓝色在 15° 左右就出来，
        // 而不是等到接近天顶。原来是 h*0.5+0.5，地平线上方 1° 就有 57% 天顶色。
        float t = pow(clamp(h, 0.0, 1.0), 0.55);
        // 主渐变：低空淡蓝 → 天顶饱和蓝。不能直接 mix(horizonColor, zenithColor)：
        // 亮暖色和深蓝在线性空间插值必然经过灰点，天空就发灰紫。
        // 暖色只留给下面那层很薄的地平线霾。
        vec3 lowSky = mix(zenithColor, vec3(${SKY_LOW_BLUE.join(', ')}), 1.0 - t);
        vec3 col = lowSky;

        // 太阳：一个硬核心 + 三层衰减光晕，代替原来空荡荡的天空
        float sd = max(dot(dir, normalize(sunDirection)), 0.0);
        float disc = smoothstep(0.99955, 0.99985, sd);
        // 光晕系数比原来低 25%：天空整体变亮后，原来的亮度会把太阳周围烧成一片白
        float glow = pow(sd, 1400.0) * 0.68 + pow(sd, 40.0) * 0.17 + pow(sd, 6.0) * 0.075;
        col += sunColor * (disc * 0.85 + glow);

        // 云：3D 噪声按视线方向采样，越靠近地平线越稀。
        // 按仰角平滑淡出：sin(10°) 以下完全透明，10°~22° 渐入，
        // 地平线附近不会留下被拉伸的云斑。
        float above = smoothstep(${CLOUD_FADE_LO.toFixed(4)}, ${CLOUD_FADE_HI.toFixed(4)}, h);
        if (above > 0.001) {
          // 采样坐标就是归一化方向 × 尺度，不再除 h：天顶附近不会径向拉伸。
          // 轻微随时间平移，云是缓慢飘动的。
          vec3 p = dir * 2.4 + vec3(uTime * 0.006, 0.0, uTime * 0.003);
          // 云细节：3 个八度 = 24 次 hash/像素。
          float n = fbm3(p);
          // cloudAmount 越小，阈值越高 → 云越少（沙漠几乎晴空）。
          // 过渡带 0.34~0.40，云边是渐变的，不会被阈值切出硬边细丝。
          float lo = mix(${CLOUD_COVER_DESERT_LO}, ${CLOUD_COVER_FOREST_LO}, cloudAmount);
          float hi = mix(${CLOUD_COVER_DESERT_HI}, ${CLOUD_COVER_FOREST_HI}, cloudAmount);
          float cover = smoothstep(lo, hi, n);
          // 云色：阈值处的边缘偏冷灰、云心偏白；复用同一个 n，不再另算一层噪声。
          vec3 cloudCol = mix(vec3(0.82, 0.86, 0.93), vec3(1.0, 0.99, 0.97), cover);
          // 大尺度云团遮罩：让云成团、留出大片晴空，而不是满天碎斑。
          // 只取 1 个八度（8 次 hash），整像素 24+8=32 次，刚好卡住移动端上限；
          // 乘 0.875 把值域对齐到 fbm3 的 0~0.875，阈值才能沿用同一套数值。
          float mask = valueNoise3(dir * 0.9 + vec3(13.7, 5.1, 21.3)) * 0.875;
          cover *= smoothstep(${CLOUD_MASK_LO}, ${CLOUD_MASK_HI}, mask);
          // 云色先和天顶色混 25%，白得更像「天空里的云」，不是贴上去的白纸
          cloudCol = mix(cloudCol, zenithColor, 0.25);
          // 太阳附近的云被照亮一点
          cloudCol += sunColor * pow(sd, 8.0) * 0.25;
          // 不透明度上限 0.50，再随仰角两头淡出：地平线侧渐入，天顶侧最多留 35%
          float cloudOpacity = cover * above * ${CLOUD_MAX_OPACITY.toFixed(2)} * cloudAmount;
          cloudOpacity *= mix(1.0, ${CLOUD_ZENITH_KEEP.toFixed(2)}, smoothstep(${CLOUD_ZENITH_FADE_LO.toFixed(2)}, ${CLOUD_ZENITH_FADE_HI.toFixed(2)}, h));
          col = mix(col, cloudCol, cloudOpacity);
        }

        // 地平线霾：让地面和天空接得柔和，别出现一条硬边
        col = mix(col, horizonColor, smoothstep(0.09, -0.03, h) * 0.85);

        gl_FragColor = vec4(col, 1.0);
        // 接上 three 的颜色管线：色调映射 + linear→sRGB 输出编码。
        // 本项目场景先渲进 HalfFloat RenderTarget 再走 PostFX（见 postfx.ts），
        // 这条路径下 TONE_MAPPING 未定义、输出空间是线性，两句都是空操作；
        // 一旦改成直出画布，它们才真正生效，天空不会又变暗变脏。
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  const sky = new THREE.Mesh(skyGeometry, skyMaterial);
  sky.name = 'sky';
  sky.frustumCulled = false;
  // 天球永远以相机为球心：否则相机离世界原点越远，天球背面就越接近相机远平面，
  // 被裁掉之后天空里会出现一块边缘是多边形直边的纯黑洞（沙漠赛道跑远就会遇到）。
  sky.onBeforeRender = (_renderer, _scene, camera): void => {
    sky.position.copy(camera.position);
    sky.updateMatrixWorld();
  };
  disposables.push(skyGeometry, skyMaterial);

  scene.add(sky);
  group.add(sky);

  // ---------------------------------------------------------------------------
  // Sun (directional light)
  // ---------------------------------------------------------------------------
  const sun = new THREE.DirectionalLight(theme.sunColor, theme.sunIntensity);
  sun.name = 'sun';
  sun.position.copy(SUN_OFFSET);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera = new THREE.OrthographicCamera(-90, 90, 90, -90, 1, 450);
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.0008;
  sun.shadow.normalBias = 0.02;

  scene.add(sun);
  scene.add(sun.target);
  disposables.push(sun);

  // ---------------------------------------------------------------------------
  // Hemisphere light
  // ---------------------------------------------------------------------------
  const hemisphere = new THREE.HemisphereLight(theme.hemiSky, theme.hemiGround, theme.hemiIntensity);
  hemisphere.name = 'hemisphere';
  scene.add(hemisphere);
  disposables.push(hemisphere);

  // ---------------------------------------------------------------------------
  // Ground
  // ---------------------------------------------------------------------------
  const groundMap = groundTexture(theme);
  // 96×96 段 = 44 m 一格：对 200 m 级的低频沙斑来说足够密，顶点色插值也够平滑
  const groundGeometry = new THREE.PlaneGeometry(4200, 4200, 96, 96);
  groundGeometry.rotateX(-Math.PI / 2);
  {
    const posAttr = groundGeometry.getAttribute('position');
    const colors = new Float32Array(posAttr.count * 3);
    const tone = new THREE.Color();
    for (let v = 0; v < posAttr.count; v++) {
      const x = posAttr.getX(v);
      const z = posAttr.getZ(v);
      const n = groundTone(x, z);
      // 0.87~1.10 的明度起伏：能看出沙丘 / 砾石带的深浅，又不至于花成迷彩
      const lit = 0.87 + n * 0.23;
      // 再取一个低频噪声做冷暖微差，大块区域之间不会像同一罐漆喷出来的
      const warm = groundTone(x + 733.1, z - 417.7);
      tone.setRGB(lit * (0.985 + warm * 0.03), lit, lit * (1.015 - warm * 0.03));
      colors[v * 3] = tone.r;
      colors[v * 3 + 1] = tone.g;
      colors[v * 3 + 2] = tone.b;
    }
    groundGeometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  }
  const groundMaterial = new THREE.MeshStandardMaterial({
    map: groundMap,
    color: 0xffffff,
    vertexColors: true,
    roughness: 1,
    metalness: 0,
  });
  const ground = new THREE.Mesh(groundGeometry, groundMaterial);
  ground.name = 'ground';
  ground.position.y = -0.03;
  ground.receiveShadow = true;
  scene.add(ground);
  group.add(ground);
  disposables.push(groundGeometry, groundMaterial, groundMap);

  // ---------------------------------------------------------------------------
  // Roadside props (instanced)
  // ---------------------------------------------------------------------------
  const random = mulberry32(theme.scenery === 'desert' ? 20261128 : 20261126);
  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const position = new THREE.Vector3();
  const scale = new THREE.Vector3();
  const upAxis = new THREE.Vector3(0, 1, 0);
  const candidate = new THREE.Vector3();
  // 程序化树 / 碎石继续生成，作为 GLB 加载失败时的兜底；
  // GLB 到位后由 vegScatter 回调统一隐藏。
  const fallbackMeshes: THREE.Mesh[] = [];

  const placeCount = theme.treeCount;
  const spots: Array<{ x: number; z: number; s: number; r: number }> = [];
  for (let i = 0; i < placeCount; i++) {
    for (let attempt = 0; attempt < 180; attempt++) {
      const x = bounds.minX - 180 + random() * (bounds.maxX - bounds.minX + 360);
      const z = bounds.minZ - 180 + random() * (bounds.maxZ - bounds.minZ + 360);
      if (
        track.distanceToCenterline(x, z) > track.halfWidth + 13 &&
        track.distanceToTunnel(x, z) > 34
      ) {
        spots.push({
          x,
          z,
          s: 0.65 + random() * 0.9,
          r: random() * Math.PI * 2,
        });
        break;
      }
    }
  }

  if (theme.scenery === 'forest') {
    // 树干统一一根，树冠分 3 种剪影，避免整片森林一模一样。
    const trunkGeometry = new THREE.CylinderGeometry(0.26, 0.55, 3.4, 6);
    const trunkMaterial = new THREE.MeshStandardMaterial({
      // 用 instanceColor 上色时材质必须是白色，否则会和实例色二次相乘变暗。
      color: 0xffffff,
      roughness: 0.95,
      metalness: 0,
    });
    const canopyGeometries = [
      firGeometry(3, 2.7, 7.2, 9),
      firGeometry(4, 2.2, 8.8, 8),
      firGeometry(2, 3.4, 6.2, 10),
    ];
    const canopyMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.9,
      metalness: 0,
    });

    const trunks = new THREE.InstancedMesh(trunkGeometry, trunkMaterial, Math.max(1, spots.length));
    trunks.name = 'tree-trunks';
    trunks.castShadow = true;
    trunks.receiveShadow = true;

    // 按 i % 3 分成 3 组，每组一个 InstancedMesh（共 3 个树冠 mesh）。
    const canopies = canopyGeometries.map((geometry, variant) => {
      let count = 0;
      for (let i = 0; i < spots.length; i++) if (i % 3 === variant) count++;
      const mesh = new THREE.InstancedMesh(geometry, canopyMaterial, Math.max(1, count));
      mesh.name = `tree-canopies-${variant}`;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      return mesh;
    });
    const canopyCursor = [0, 0, 0];
    const color = new THREE.Color();

    for (let i = 0; i < spots.length; i++) {
      const s = spots[i]!;
      // 尺寸抖动：高度比宽度抖得更狠，树群才不会像复制粘贴。
      const w = 0.85 + random() * 0.3;
      const h = 0.85 + random() * 0.4;
      quaternion.setFromAxisAngle(upAxis, s.r);

      scale.set(s.s, s.s, s.s);
      position.set(s.x, 1.7 * s.s, s.z);
      matrix.compose(position, quaternion, scale);
      trunks.setMatrixAt(i, matrix);
      trunks.setColorAt(i, color.set(theme.trunkColor).offsetHSL(0, 0, (random() - 0.5) * 0.1));

      const variant = i % 3;
      const canopy = canopies[variant]!;
      const slot = canopyCursor[variant]!;
      canopyCursor[variant] = slot + 1;
      scale.set(s.s * w, s.s * h, s.s * w);
      // 树冠底部压到 2.4 * s，正好盖住树干顶端。
      position.set(s.x, 2.4 * s.s, s.z);
      matrix.compose(position, quaternion, scale);
      canopy.setMatrixAt(slot, matrix);
      canopy.setColorAt(
        slot,
        color.set(theme.canopyColor).offsetHSL((random() - 0.5) * 0.03, 0, (random() - 0.5) * 0.12),
      );
    }

    trunks.count = spots.length;
    trunks.instanceMatrix.needsUpdate = true;
    if (trunks.instanceColor) trunks.instanceColor.needsUpdate = true;
    for (let v = 0; v < canopies.length; v++) {
      const canopy = canopies[v]!;
      canopy.count = canopyCursor[v]!;
      canopy.instanceMatrix.needsUpdate = true;
      if (canopy.instanceColor) canopy.instanceColor.needsUpdate = true;
    }

    scene.add(trunks, ...canopies);
    group.add(trunks, ...canopies);
    disposables.push(
      trunkGeometry,
      trunkMaterial,
      canopyMaterial,
      ...canopyGeometries,
      trunks,
      ...canopies,
    );
    fallbackMeshes.push(trunks, ...canopies);
  } else {
    // 沙漠：仙人掌（棱纹柱身 + 圆顶 + 随机手臂）+ 巨石。
    const bodyGeometry = cactusGeometry();
    const topGeometry = new THREE.SphereGeometry(0.5, 8, 5);
    topGeometry.scale(1, 0.7, 1); // 压扁成圆顶
    const bodyMaterial = new THREE.MeshStandardMaterial({
      // instanceColor 上色，材质保持白色。
      color: 0xffffff,
      roughness: 0.9,
      metalness: 0,
    });
    const topMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.9,
      metalness: 0,
    });

    const cacti = new THREE.InstancedMesh(bodyGeometry, bodyMaterial, Math.max(1, spots.length));
    const tops = new THREE.InstancedMesh(topGeometry, topMaterial, Math.max(1, spots.length));
    cacti.name = 'cacti';
    tops.name = 'cactus-tops';
    cacti.castShadow = true;
    tops.castShadow = true;
    cacti.receiveShadow = true;
    tops.receiveShadow = true;

    // 先收集手臂矩阵，再按精确数量建 InstancedMesh，避免留下空实例。
    const armMatrices: THREE.Matrix4[] = [];
    const armColors: THREE.Color[] = [];
    const color = new THREE.Color();

    for (let i = 0; i < spots.length; i++) {
      const s = spots[i]!;
      quaternion.setFromAxisAngle(upAxis, s.r);
      scale.set(s.s, s.s, s.s);

      position.set(s.x, 2.6 * s.s, s.z);
      matrix.compose(position, quaternion, scale);
      cacti.setMatrixAt(i, matrix);
      cacti.setColorAt(i, color.set(theme.trunkColor).offsetHSL(0, 0, (random() - 0.5) * 0.16));

      position.set(s.x, 5.2 * s.s, s.z);
      matrix.compose(position, quaternion, scale);
      tops.setMatrixAt(i, matrix);
      // 圆顶用柱身同色，只略微提亮：换成另一套绿色会像戴了顶帽子
      tops.setColorAt(i, color.set(theme.trunkColor).offsetHSL(0, 0, 0.02 + (random() - 0.5) * 0.12));

      // 手臂：约 65% 的仙人掌长一根，其中近一半再长第二根。
      // 两根错开高度与朝向，远看才不会像一排同样的衣架。
      const armCount = random() < 0.65 ? (random() < 0.45 ? 2 : 1) : 0;
      for (let a = 0; a < armCount; a++) {
        const yaw = random() * Math.PI * 2;
        const attachY = (2.0 + random() * 1.2) * s.s;
        // 根部埋进柱身一点：柱身半径 0.44~0.62，手臂从这里横着长出去
        const radial = (0.5 + random() * 0.1) * s.s;
        quaternion.setFromAxisAngle(upAxis, yaw);
        position.set(
          s.x + Math.cos(yaw) * radial,
          attachY,
          s.z - Math.sin(yaw) * radial,
        );
        scale.set(s.s, s.s, s.s);
        const armMatrix = new THREE.Matrix4();
        armMatrix.compose(position, quaternion, scale);
        armMatrices.push(armMatrix);
        // 手臂和柱身同色系，但整体略亮一点。
        armColors.push(color.set(theme.trunkColor).offsetHSL(0, 0, 0.05 + (random() - 0.5) * 0.16));
      }
    }

    const armGeometry = cactusArmGeometry();
    const armMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.9,
      metalness: 0,
    });
    const arms = new THREE.InstancedMesh(armGeometry, armMaterial, Math.max(1, armMatrices.length));
    arms.name = 'cactus-arms';
    arms.castShadow = true;
    arms.receiveShadow = true;
    for (let i = 0; i < armMatrices.length; i++) {
      arms.setMatrixAt(i, armMatrices[i]!);
      arms.setColorAt(i, armColors[i]!);
    }
    arms.count = armMatrices.length;
    arms.instanceMatrix.needsUpdate = true;
    if (arms.instanceColor) arms.instanceColor.needsUpdate = true;

    cacti.count = spots.length;
    tops.count = spots.length;
    cacti.instanceMatrix.needsUpdate = true;
    tops.instanceMatrix.needsUpdate = true;
    if (cacti.instanceColor) cacti.instanceColor.needsUpdate = true;
    if (tops.instanceColor) tops.instanceColor.needsUpdate = true;

    scene.add(cacti, tops, arms);
    group.add(cacti, tops, arms);
    disposables.push(
      bodyGeometry,
      topGeometry,
      bodyMaterial,
      topMaterial,
      armGeometry,
      armMaterial,
      cacti,
      tops,
      arms,
    );

    // 到最近一条路的路面边缘的净距：主路和三条支路半宽不同，
    // 不能再用固定的主路半宽来避让（支路更窄，会算错）。
    const roadEdgeClearance = (x: number, z: number): number => {
      let best = Infinity;
      for (const path of track.paths) {
        const i = path.nearestIndex(x, z);
        const p = path.points[i]!;
        best = Math.min(best, Math.hypot(x - p.x, z - p.z) - path.halfWidthAt(i));
      }
      return best;
    };

    // 巨石群：随机散布，远离赛道
    const rockGeometry = new THREE.DodecahedronGeometry(1, 0);
    const rockMaterial = new THREE.MeshStandardMaterial({
      color: theme.rockColor,
      roughness: 1,
      metalness: 0,
    });
    const rockCount = Math.max(20, Math.round(theme.treeCount * 0.45));
    const rocks = new THREE.InstancedMesh(rockGeometry, rockMaterial, rockCount);
    rocks.name = 'desert-rocks';
    rocks.castShadow = true;
    rocks.receiveShadow = true;

    let placed = 0;
    for (let i = 0; i < rockCount; i++) {
      for (let attempt = 0; attempt < 120; attempt++) {
        const x = bounds.minX - 120 + random() * (bounds.maxX - bounds.minX + 240);
        const z = bounds.minZ - 120 + random() * (bounds.maxZ - bounds.minZ + 240);
        const s = 1.6 + random() * 5.5;
        const sy = s * (0.55 + random() * 0.4);
        const sz = s * (0.8 + random() * 0.5);
        // 这块石头自身的最大水平半径：十二面体半径 1 × 最大横向缩放
        const rockRadius = Math.max(s, sz);
        // 按自身半径 + 护栏 / 路肩余量避让，石头边缘不会压到路面
        if (roadEdgeClearance(x, z) < rockRadius + 3.0) {
          continue;
        }
        if (track.distanceToTunnel(x, z) < 30) {
          continue;
        }
        quaternion.setFromAxisAngle(upAxis, random() * Math.PI * 2);
        scale.set(s, sy, sz);
        position.set(x, s * 0.35, z);
        matrix.compose(position, quaternion, scale);
        rocks.setMatrixAt(placed++, matrix);
        break;
      }
    }
    rocks.count = placed;
    rocks.instanceMatrix.needsUpdate = true;
    scene.add(rocks);
    group.add(rocks);
    disposables.push(rockGeometry, rockMaterial, rocks);
    // 只把巨石记作兜底；仙人掌、台地、山脊仍由程序化内容负责
    fallbackMeshes.push(rocks);

    // 远处台地：用被压扁的巨石做地平线轮廓
    // 台地不再用 InstancedMesh：每块要烘焙「竖向渐变 + 朝向明暗」的顶点色，
    // 而实例共享同一份几何体，做不到逐块变化。只有 10 块，各一份几何体开销可忽略。
    // 12 条侧边 + 14 段高度：高度分段是为了让岩层横纹能在顶点色里真的画出来，
    // 只有两三行顶点时，逐顶点色会被插值抹成一条平滑渐变。
    const mesaGeometry = new THREE.CylinderGeometry(1, 1.15, 1, 12, 14);
    // 台地基色压暗：按 HSL 只降明度（× MESA_DARKEN），保留岩石的暖色相，
    // 强光下不再发白，同时明暗面的对比度按比例保留。
    const mesaBase = new THREE.Color(theme.rockColor);
    const mesaHsl = { h: 0, s: 0, l: 0 };
    mesaBase.getHSL(mesaHsl, THREE.SRGBColorSpace);
    mesaBase.setHSL(
      mesaHsl.h,
      mesaHsl.s,
      THREE.MathUtils.clamp(mesaHsl.l * MESA_DARKEN, 0, 1),
      THREE.SRGBColorSpace,
    );
    // 台地底部要往雾色靠，直接用主题雾色，和远处山脊的空气透视一致
    const mesaFog = new THREE.Color(theme.fogColor);
    // 假太阳的水平方位：只用来决定台地哪一侧被照亮
    const mesaSun = new THREE.Vector3(SUN_OFFSET.x, 0, SUN_OFFSET.z).normalize();
    const mesaMaterial = new THREE.MeshStandardMaterial({
      // 颜色全部来自顶点色（烘焙了基色、朝向明暗、竖向渐变），材质本身保持白色
      color: 0xffffff,
      vertexColors: true,
      roughness: 1,
      metalness: 0,
      // 显式打开场景雾：台地都在 fogNear~fogFar 之间，越远越往 fogColor 靠，
      // 和远处山脊的空气透视保持一致。
      fog: true,
    });
    const mesaCount = 10;
    const mesas = new THREE.Group();
    mesas.name = 'mesas';
    // 台地夹在近景 / 远景两圈山脊之间，外缘不能插进任何一圈
    const ridgeSpan = Math.max(1, theme.fogFar - theme.fogNear);
    const ridgeInner = theme.fogNear + ridgeSpan * 0.42;
    const ridgeOuter = theme.fogNear + ridgeSpan * 0.72;
    const mesaColor = new THREE.Color();
    const mesaVertex = new THREE.Vector3();
    const mesaNormal = new THREE.Vector3();
    for (let i = 0; i < mesaCount; i++) {
      const a = (i / mesaCount) * Math.PI * 2 + 0.35;
      const s = 40 + random() * 55;
      const sy = 14 + random() * 18;
      const sz = s * (0.7 + random() * 0.6);
      const rmax = Math.max(s, sz);
      // 中心落在两圈山脊之间，外缘各留 40 m，避免插进山脊环
      const band = Math.max(0, ridgeOuter - ridgeInner - rmax * 2 - 80);
      const dist = ridgeInner + 40 + rmax + random() * band;
      quaternion.setFromAxisAngle(upAxis, random() * Math.PI * 2);
      scale.set(s, sy, sz);
      // 圆柱高度 1 居中，y=6 时底部永远埋在地面以下，不会半块浮空
      position.set(bounds.cx + Math.cos(a) * dist, 6, bounds.cz + Math.sin(a) * dist);

      // 逐顶点烘焙顶点色：竖向渐变（越低越暗、越靠雾色）+ 朝向明暗
      const geometry = mesaGeometry.clone();
      const positionAttr = geometry.getAttribute('position');
      const normalAttr = geometry.getAttribute('normal');
      const colors = new Float32Array(positionAttr.count * 3);
      // 按台地自身可见高度归一化：地面 y=0 到顶部 y=6+sy/2
      const topY = position.y + sy * 0.5;
      for (let v = 0; v < positionAttr.count; v++) {
        mesaVertex
          .fromBufferAttribute(positionAttr, v)
          .multiply(scale)
          .applyQuaternion(quaternion)
          .add(position);
        // 非均匀缩放下法线要先用逆缩放、再转到世界空间
        mesaNormal
          .fromBufferAttribute(normalAttr, v)
          .set(mesaNormal.x / scale.x, mesaNormal.y / scale.y, mesaNormal.z / scale.z)
          .applyQuaternion(quaternion)
          .normalize();
        // 朝向：只取水平分量和假太阳方位点乘，顶面（水平分量≈0）保持中间值
        const horizontal = Math.hypot(mesaNormal.x, mesaNormal.z);
        const facing =
          horizontal > 1e-4
            ? (mesaNormal.x * mesaSun.x + mesaNormal.z * mesaSun.z) / horizontal
            : 0;
        const lit = THREE.MathUtils.lerp(MESA_SHADE, MESA_LIT, facing * 0.5 + 0.5);
        const heightNorm = THREE.MathUtils.clamp(mesaVertex.y / Math.max(topY, 1), 0, 1);
        // 竖向渐变：底部更暗、更往雾色靠，顶部保留更多基色
        const fogMix = THREE.MathUtils.lerp(MESA_BOTTOM_FOG_MIX, MESA_TOP_FOG_MIX, heightNorm);
        // 岩层横纹（按世界高度）+ 顶端棱光 + 逐块色差：
        // 台地只有 10 块，这点纹理是让它们不再是「一根平涂的柱子」的关键。
        // 岩层横纹按归一化高度取样，这样不同高度的台地都是同一条层理节奏；
        // 再叠一圈顶棱提亮和逐块色差，台地才不像「一根平涂的柱子」。
        const strata = 1 + 0.055 * Math.sin(heightNorm * 13.0 + i * 1.7);
        const rim = 1 + 0.06 * heightNorm * heightNorm * heightNorm;
        const tint = 0.95 + 0.05 * Math.sin(i * 2.7 + 0.4);
        mesaColor
          .copy(mesaBase)
          .multiplyScalar(lit * strata * rim * tint)
          .lerp(mesaFog, fogMix);
        colors[v * 3] = mesaColor.r;
        colors[v * 3 + 1] = mesaColor.g;
        colors[v * 3 + 2] = mesaColor.b;
      }
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));

      const mesa = new THREE.Mesh(geometry, mesaMaterial);
      mesa.name = `mesa-${i}`;
      mesa.position.copy(position);
      mesa.quaternion.copy(quaternion);
      mesa.scale.copy(scale);
      mesa.castShadow = false;
      mesa.receiveShadow = true;
      mesas.add(mesa);
      disposables.push(geometry);
    }
    scene.add(mesas);
    group.add(mesas);
    disposables.push(mesaGeometry, mesaMaterial);
  }

  // ---------------------------------------------------------------------------
  // Blender 植被 / 碎石（异步；失败时保留上面的程序化兜底）
  // ---------------------------------------------------------------------------
  const scatter = buildVegScatter(track, theme, () => {
    for (const mesh of fallbackMeshes) {
      mesh.visible = false;
      mesh.removeFromParent();
    }
  });
  scene.add(scatter.group);
  group.add(scatter.group);

  // ---------------------------------------------------------------------------
  // Distant ridges (horizon depth)
  // ---------------------------------------------------------------------------
  // 两圈远景山脊：让地平线有层次，而不是「地面直接切进雾里」。
  //
  // 距离必须按雾的参数算，不能按固定米数：翡翠森林 fogFar 只有 900，
  // 写死 620~1040 m 会被雾吃成白色巨石。近圈取雾程 42%、远圈 72%。
  const fogSpan = Math.max(1, theme.fogFar - theme.fogNear);
  const fogColor = new THREE.Color(theme.fogColor);
  const desert = theme.scenery === 'desert';
  const ridgeLayers = [
    // 近圈：矮一点、偏蓝灰（沙漠换成暖灰紫），负责近处层次
    {
      radius: theme.fogNear + fogSpan * 0.42,
      seed: 0x51a7c1,
      minHeight: 18,
      maxHeight: 54,
      rock: desert ? 0x6d5f66 : 0x2f4257,
      footBlend: desert ? 0.3 : 0.135,
      peakBlend: desert ? 0.18 : 0.08,
    },
    // 远圈：更高更淡，用剪影压住地平线
    {
      radius: theme.fogNear + fogSpan * 0.72,
      seed: 0x7b3d92,
      minHeight: 30,
      maxHeight: 92,
      rock: desert ? 0x8b7c7c : 0x44586e,
      footBlend: desert ? 0.45 : 0.266,
      peakBlend: desert ? 0.3 : 0.133,
    },
  ];
  for (let layer = 0; layer < ridgeLayers.length; layer++) {
    const spec = ridgeLayers[layer]!;
    const geometry = createRidgeRing(
      spec.seed,
      spec.radius,
      spec.minHeight,
      spec.maxHeight,
      fogColor,
      new THREE.Color(spec.rock),
      spec.footBlend,
      spec.peakBlend,
    );
    // 几百米外的山体只剩大气散射的颜色：不参与光照，雾也自己烘好了
    const material = new THREE.MeshBasicMaterial({ vertexColors: true, fog: false });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `distant-ridges-${layer}`;
    mesh.position.set(bounds.cx, 0, bounds.cz);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    scene.add(mesh);
    group.add(mesh);
    disposables.push(geometry, material, mesh);
  }

  // ---------------------------------------------------------------------------
  // Atmosphere
  // ---------------------------------------------------------------------------
  scene.fog = new THREE.Fog(theme.fogColor, theme.fogNear, theme.fogFar);
  scene.background = null;

  scene.add(group);

  const update = (kartPos: THREE.Vector3): void => {
    sun.position.copy(kartPos).add(SUN_OFFSET);
    sun.target.position.copy(kartPos);
    sun.target.updateMatrixWorld();
    // 云缓慢飘移：用真实时间，不依赖外部 dt
    skyMaterial.uniforms.uTime!.value = performance.now() * 0.001;
  };

  const dispose = (): void => {
    scene.remove(group);
    scene.remove(sky);
    scene.remove(ground);
    scene.remove(sun);
    scene.remove(sun.target);
    scene.remove(hemisphere);

    scatter.dispose();
    scene.remove(scatter.group);
    group.remove(scatter.group);

    sun.shadow.map?.dispose();

    for (const resource of disposables) {
      resource.dispose();
    }
    disposables.length = 0;

    if (scene.fog instanceof THREE.Fog) {
      scene.fog = null;
    }
  };

  return { group, sun, update, dispose };
}
