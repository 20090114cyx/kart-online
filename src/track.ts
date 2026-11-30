import * as THREE from 'three';
import {
  createTrackLayout,
  type BoostPad,
  type BranchLayout,
  type DragZone,
  type TrackLayout,
} from './trackLayout';
import { TrackPath, type KartBody } from './trackPath';
import { createTunnel, type TunnelVisual } from './tunnel';
import { buildCanyonRocks, type CanyonRocks } from './canyonRocks';
import type { Kicker, TrackDef, TrackTheme } from './trackDefs';

const ROAD_Y = 0.02;
const START_LINE_Y = 0.03;
const RAIL_HEIGHT = 1.1;
const RAIL_SIDE_OFFSET = 0.7;
const TEXTURE_SIZE = 1024;

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** 固定种子的 PRNG，保证碎石/纹理每次加载完全一致（mulberry32）。 */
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

/**
 * 赛道：主环 + 任意条内场支路。
 *
 * 物理上所有路径共用 TrackPath；Track 负责在几条路里选最近的一条，
 * 这样玩家 / AI 从任意一条走都能正常计圈、贴地、撞护栏。
 */
export class Track {
  readonly group: THREE.Group = new THREE.Group();
  readonly def: TrackDef;
  readonly theme: TrackTheme;
  readonly layout: TrackLayout;
  readonly main: TrackPath;
  readonly branches: TrackPath[];
  readonly paths: TrackPath[];

  /** 兼容旧代码 / AI：主环中心线 */
  readonly centerline: THREE.Vector3[];
  readonly sampleCount: number;
  readonly spacing: number;
  readonly halfWidth: number;

  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly textures: THREE.Texture[] = [];

  private readonly boostMap: THREE.CanvasTexture;
  private readonly boostMaterial: THREE.MeshBasicMaterial;
  private readonly tunnel: TunnelVisual | null;
  private canyonRocks: CanyonRocks | null = null;

  constructor(def: TrackDef) {
    this.def = def;
    this.theme = def.theme;
    this.layout = createTrackLayout(def);
    this.main = new TrackPath(this.layout.main);
    this.branches = this.layout.branches.map((b) => new TrackPath(b));
    this.paths = [this.main, ...this.branches];
    this.centerline = this.main.points;
    this.sampleCount = this.main.count;
    this.spacing = this.main.spacing;
    this.halfWidth = def.mainHalfWidth;

    this.group.name = `Track:${def.id}`;

    const asphalt = this.createAsphaltTexture(this.theme);
    this.textures.push(asphalt);
    this.buildRoad(this.main, asphalt, 0, 'RoadMain');
    for (let i = 0; i < this.branches.length; i++) {
      // 支路整体压低 2 cm：重叠段永远被主路盖住，消除同高闪面和接缝。
      this.buildRoad(this.branches[i]!, asphalt, -0.02, `RoadBranch${i}`);
    }

    this.buildKickerDecals();

    this.buildEmbankment(
      this.main,
      'EmbankmentMain',
      0,
      (this.def.bridgeZones ?? []).map((z) => [z.t0, z.t1] as [number, number]),
      false,
      true,
    );
    for (let i = 0; i < this.branches.length; i++) {
      this.buildEmbankment(this.branches[i]!, `EmbankmentBranch${i}`, -0.02, [], true, false);
    }

    // 主路内侧护栏只在支路真正贴过来的地方断开，而不是整段 tStart..tEnd。
    // 支路靠主路的一侧也做同样的避让。
    this.buildGuardrails(this.main, 'Main', -1, [], false, true);
    this.buildGuardrails(this.main, 'Main', 1, []);
    for (let i = 0; i < this.branches.length; i++) {
      this.buildGuardrails(this.branches[i]!, `Branch${i}`, 1, [], true, true);
      this.buildGuardrails(this.branches[i]!, `Branch${i}`, -1, [], false, false);
    }

    this.buildStartLine();
    for (const b of this.layout.branches) this.buildForkDecal(b);
    for (const b of this.layout.branches) this.buildForkSign(b);

    const boost = this.createBoostPadTexture();
    this.boostMap = boost;
    this.textures.push(boost);
    this.boostMaterial = new THREE.MeshBasicMaterial({
      map: boost,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });
    this.materials.push(this.boostMaterial);
    this.buildBoostPads();
    this.buildDragZones();
    this.buildCanyonWalls();
    this.buildBridgeSupports();

    if (this.def.canyonZones && this.def.canyonZones.length > 0) {
      this.canyonRocks = buildCanyonRocks(this);
      this.group.add(this.canyonRocks.group);
    }

    this.tunnel = this.layout.tunnel
      ? createTunnel(this.main, this.layout.tunnel.tStart, this.layout.tunnel.tEnd)
      : null;
    if (this.tunnel) this.group.add(this.tunnel.group);
  }

  getStartPose(): { pos: THREE.Vector3; heading: number } {
    return this.getPoseAt(10 / this.sampleCount);
  }

  /** 主环某个进度处的位姿，lateral 为右法向偏移（米，正 = 右） */
  getPoseAt(t: number, lateral = 0): { pos: THREE.Vector3; heading: number } {
    return this.main.poseAt(t, lateral);
  }

  /**
   * 计圈进度。支路按「弧长比例 → 主环 t」映射，
   * 所以走支路时进度也是从 tStart 平滑走到 tEnd，不会跳变。
   */
  progressAt(p: THREE.Vector3): number {
    let bestIsBranch = false;
    let bestIndex = -1;
    let bestDist = Infinity;

    for (let b = 0; b < this.branches.length; b++) {
      const path = this.branches[b]!;
      const i = path.nearestIndex(p.x, p.z);
      const q = path.points[i]!;
      const d = (p.x - q.x) * (p.x - q.x) + (p.z - q.z) * (p.z - q.z);
      if (d < bestDist) {
        bestDist = d;
        bestIsBranch = true;
        bestIndex = b;
      }
    }

    const mi = this.main.nearestIndex(p.x, p.z);
    const mp = this.main.points[mi]!;
    const md = (p.x - mp.x) * (p.x - mp.x) + (p.z - mp.z) * (p.z - mp.z);
    if (!bestIsBranch || md < bestDist) {
      return this.main.progressAt(p.x, p.z);
    }

    const branch = this.branches[bestIndex]!;
    const u = branch.progressAt(p.x, p.z);
    const f = u * (branch.count - 1);
    const i = Math.min(branch.count - 2, Math.max(0, Math.floor(f)));
    const k = Math.min(1, Math.max(0, f - i));
    const a = this.layout.branches[bestIndex]!.mainT[i]!;
    const b = this.layout.branches[bestIndex]!.mainT[i + 1]!;
    return a + (b - a) * k;
  }

  /** 到任意一条路中心线的最短距离（种树、避让用） */
  distanceToCenterline(px: number, pz: number): number {
    let best = this.main.distanceToCenterline(px, pz);
    for (const branch of this.branches) {
      const d = branch.distanceToCenterline(px, pz);
      if (d < best) best = d;
    }
    return best;
  }

  /**
   * 世界点是否落在某条支路的可行驶区内（margin 为额外余量）。
   * 峡谷岩壁 / 路堤 / 桥墩等沿主路生成的装饰必须用这个避让，
   * 否则会把支路出口堵住（车还能穿过去，看起来就像穿模）。
   */
  private nearBranchArea(
    px: number,
    pz: number,
    margin: number,
    exclude?: TrackPath,
  ): boolean {
    for (const branch of this.branches) {
      if (branch === exclude) continue;
      const i = branch.nearestIndex(px, pz);
      const p = branch.points[i]!;
      const d = Math.hypot(px - p.x, pz - p.z);
      if (d > branch.halfWidthAt(i) + margin) continue;
      // 端点外不算：支路已经结束，再断护栏就会在岔路口前后多出一个缺口。
      const tan = branch.tangents[i]!;
      const along = (px - p.x) * tan.x + (pz - p.z) * tan.z;
      if (i === 0 && along < 0) continue;
      if (i === branch.count - 1 && along > 0) continue;
      return true;
    }
    return false;
  }

  /** 供岩壁模块等外部装饰避让支路出口 */
  isNearBranch(px: number, pz: number, margin: number): boolean {
    return this.nearBranchArea(px, pz, margin);
  }

  /** 到隧道中心线的最短距离（隧道山体避让） */
  distanceToTunnel(px: number, pz: number): number {
    return this.tunnel ? this.tunnel.distanceToCenterline(px, pz) : Infinity;
  }

  isInTunnel(x: number, z: number, margin = 0): boolean {
    return this.tunnel ? this.tunnel.contains(x, z, margin) : false;
  }

  groundHeightAt(x: number, z: number): number {
    let bestH = 0;
    let bestScore = Infinity;
    let sumW = 0;
    let sumH = 0;

    for (const path of this.paths) {
      const i = path.nearestIndex(x, z);
      const p = path.points[i]!;
      const d = Math.hypot(x - p.x, z - p.z);
      const hw = path.halfWidthAt(i);
      const h = path.groundHeightAtIndex(i, x, z);
      const score = d - hw;
      if (score < bestScore) {
        bestScore = score;
        bestH = h;
      }
      // 重叠区（分叉口 / 汇合口）做平滑混合，避免高度瞬间切换。
      const w = 1 - smoothstep(hw, hw + 8, d);
      if (w > 0.001) {
        sumW += w;
        sumH += h * w;
      }
    }

    if (sumW > 0.001) return sumH / sumW;
    return bestH;
  }

  collide(k: KartBody): void {
    // 先看车是不是还在任意一条路的可行驶区内。分叉口两条路重叠，
    // 只要有一条路认为它在路内，就不应该被另一条路的墙推出去。
    // 注意必须用「到折线的真实距离」：支路是开放路径，端点外侧的点
    // 用采样点法向算横向偏移会得到接近 0 的假值，导致护栏碰撞整段漏判。
    let bestPath = this.main;
    let bestPenetration = Infinity;

    for (const path of this.paths) {
      const cp = path.closestPoint(k.pos.x, k.pos.z);
      const limit = Math.max(2, path.halfWidthAt(cp.idx) - 1.0);
      const penetration = cp.dist - limit;
      if (penetration <= 0) return;
      if (penetration < bestPenetration) {
        bestPenetration = penetration;
        bestPath = path;
      }
    }

    bestPath.collide(k);
  }

  /** 车离最近一条可行驶路面边缘的净距（正数 = 已经在路外多少米） */
  outOfBoundsDepth(x: number, z: number): number {
    let best = Infinity;
    for (const path of this.paths) {
      const cp = path.closestPoint(x, z);
      best = Math.min(best, cp.dist - path.halfWidthAt(cp.idx));
    }
    return best === Infinity ? 0 : best;
  }

  update(dt: number): void {
    this.boostMap.offset.y -= dt * 2.4;
    this.tunnel?.update(dt);
  }

  dispose(): void {
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    for (const t of this.textures) t.dispose();
    this.geometries.length = 0;
    this.materials.length = 0;
    this.textures.length = 0;
    this.tunnel?.dispose();
    this.canyonRocks?.dispose();
    this.canyonRocks = null;
    this.group.clear();
  }

  // ---------------------------------------------------------------------------
  // 渲染
  // ---------------------------------------------------------------------------

  private createAsphaltTexture(theme: TrackTheme): THREE.CanvasTexture {
    const size = TEXTURE_SIZE;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Unable to create 2D context for asphalt texture');

    // 横向 1024px 对应约 24 米路宽，纵向按 9 米平铺
    const cx = size / 2;
    const railW = 26; // 红白路肩宽度
    const edgeLineW = 8; // 路肩内侧白实线
    const railRed = `#${theme.railRed.toString(16).padStart(6, '0')}`;
    const railWhite = `#${theme.railWhite.toString(16).padStart(6, '0')}`;

    // 1. 底色
    ctx.fillStyle = theme.asphalt;
    ctx.fillRect(0, 0, size, size);

    // 2. 轮胎磨损带：左右车道各一条，横向柔边渐变
    const wearLanes = [size * 0.293, size * 0.707]; // ≈300 / ≈724
    for (const wx of wearLanes) {
      const half = 60; // 总宽约 120px
      const tone = Math.random() < 0.5 ? '255,255,255' : '0,0,0';
      const grad = ctx.createLinearGradient(wx - half, 0, wx + half, 0);
      const alpha = 0.05 + Math.random() * 0.06;
      grad.addColorStop(0, `rgba(${tone},0)`);
      grad.addColorStop(0.5, `rgba(${tone},${alpha.toFixed(3)})`);
      grad.addColorStop(1, `rgba(${tone},0)`);
      ctx.fillStyle = grad;
      ctx.fillRect(wx - half, 0, half * 2, size);

      // 更窄更深的轮胎黑印
      const markHalf = 18; // 宽约 36px
      const markGrad = ctx.createLinearGradient(wx - markHalf, 0, wx + markHalf, 0);
      markGrad.addColorStop(0, 'rgba(0,0,0,0)');
      markGrad.addColorStop(0.5, 'rgba(0,0,0,0.1)');
      markGrad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = markGrad;
      ctx.fillRect(wx - markHalf, 0, markHalf * 2, size);
    }

    // 3. 沥青颗粒：细噪点 + 碎石
    for (let i = 0; i < 26000; i++) {
      const x = Math.random() * size;
      const y = Math.random() * size;
      const v = Math.random() < 0.5 ? 255 : 0;
      const alpha = 0.02 + Math.random() * 0.1;
      const s = 1 + Math.random(); // 1~2px
      ctx.fillStyle = `rgba(${v},${v},${v},${alpha.toFixed(3)})`;
      ctx.fillRect(x, y, s, s);
    }
    for (let i = 0; i < 5000; i++) {
      const x = Math.random() * size;
      const y = Math.random() * size;
      const rx = 0.5 + Math.random() * 1.5;
      const ry = 0.5 + Math.random() * 1.5;
      const v = Math.random() < 0.5 ? 235 : 12;
      const alpha = 0.05 + Math.random() * 0.1;
      ctx.fillStyle = `rgba(${v},${v},${v},${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // 4. 深色补丁 + 细裂缝
    const patchCount = 3 + Math.floor(Math.random() * 4);
    for (let i = 0; i < patchCount; i++) {
      const w = 80 + Math.random() * 140;
      const h = 40 + Math.random() * 80;
      const x = railW + 60 + Math.random() * (size - (railW + 60) * 2 - w);
      const y = Math.random() * (size - h);
      ctx.save();
      ctx.translate(x + w / 2, y + h / 2);
      ctx.rotate((Math.random() - 0.5) * 0.16);
      ctx.fillStyle = `rgba(12,12,14,${(0.06 + Math.random() * 0.06).toFixed(3)})`;
      ctx.fillRect(-w / 2, -h / 2, w, h);
      ctx.restore();
    }

    const crackCount = 8 + Math.floor(Math.random() * 7);
    ctx.lineCap = 'round';
    for (let i = 0; i < crackCount; i++) {
      let x = railW + 40 + Math.random() * (size - (railW + 40) * 2);
      let y = Math.random() * size;
      ctx.beginPath();
      ctx.moveTo(x, y);
      const segs = 3 + Math.floor(Math.random() * 4);
      for (let s = 0; s < segs; s++) {
        x += (Math.random() - 0.5) * 46;
        y += 10 + Math.random() * 26;
        ctx.lineTo(x, y);
      }
      ctx.strokeStyle = `rgba(8,8,10,${(0.15 + Math.random() * 0.15).toFixed(3)})`;
      ctx.lineWidth = 1 + Math.random();
      ctx.stroke();
    }

    // 5. 红白路肩：贴最外侧 26px，每块高约 52px（20 块保证纵向无缝）
    const blocks = 20;
    const blockH = size / blocks;
    for (let i = 0; i < blocks; i++) {
      ctx.fillStyle = i % 2 === 0 ? railRed : railWhite;
      ctx.fillRect(0, i * blockH, railW, blockH + 1);
      ctx.fillRect(size - railW, i * blockH, railW, blockH + 1);
    }
    // 路肩内侧白实线
    ctx.fillStyle = theme.asphaltEdge;
    ctx.fillRect(railW, 0, edgeLineW, size);
    ctx.fillRect(size - railW - edgeLineW, 0, edgeLineW, size);

    // 6. 中央虚线：64 亮 / 64 空（约原 60 节奏，8 段铺满 1024 保证无缝）
    ctx.fillStyle = theme.asphaltLine;
    const dashCycle = size / 8;
    for (let y = 0; y < size; y += dashCycle) {
      ctx.fillRect(cx - 3.5, y, 7, dashCycle / 2);
    }

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.anisotropy = 8;
    texture.needsUpdate = true;
    return texture;
  }

  /**
   * 支路与主路铺装重叠的大致长度（米）：从两端各自沿弧长走到
   * 两条中心线间距超过「主路半宽 + 支路半宽」为止，取较大的一侧。
   * 用于让支路路缘条带在这段内淡出，避免红白线横穿主路。
   */
  private branchSeamLength(path: TrackPath): number {
    const n = path.count;
    const threshold = this.halfWidth + path.halfWidthAt(0);
    const walk = (from: number, step: number): number => {
      let len = 0;
      for (let k = 1; k < n; k++) {
        const i = from + step * k;
        if (i < 0 || i >= n) break;
        const a = path.points[i - step]!;
        const b = path.points[i]!;
        len += Math.hypot(b.x - a.x, b.z - a.z);
        if (this.main.distanceToCenterline(b.x, b.z) > threshold) return len;
      }
      return len;
    };
    const seam = Math.max(walk(0, 1), walk(n - 1, -1));
    // 下限 10 m 保证弯道过渡，上限取支路长度的 30% 防止异常数据整条支路都没路缘。
    return Math.min(path.length * 0.3, Math.max(10, seam));
  }

  private buildRoad(
    path: TrackPath,
    map: THREE.Texture,
    yOffset: number,
    name: string,
  ): void {
    const n = path.count;
    const closed = path.closed;
    // 支路首尾的路缘淡出长度；主路为 0，保持原有整幅贴图。
    const seam = closed ? 0 : this.branchSeamLength(path);
    const CURB_INSET = 0.04; // 贴图 4% ≈ 41px，刚好越过 26px 路缘 + 8px 白线
    const positions = new Float32Array(n * 2 * 3);
    const uvs = new Float32Array(n * 2 * 2);
    const indices: number[] = [];

    let dist = 0;
    for (let i = 0; i < n; i++) {
      const p = path.points[i]!;
      const tan = path.tangents[i]!;
      const hw = path.halfWidths[i] ?? this.halfWidth;
      const nx = -tan.z;
      const nz = tan.x;

      const o = i * 6;
      positions[o] = p.x - nx * hw;
      positions[o + 1] = p.y + ROAD_Y + yOffset;
      positions[o + 2] = p.z - nz * hw;
      positions[o + 3] = p.x + nx * hw;
      positions[o + 4] = p.y + ROAD_Y + yOffset;
      positions[o + 5] = p.z + nz * hw;

      if (i > 0) {
        const prev = path.points[i - 1]!;
        dist += Math.hypot(p.x - prev.x, p.z - prev.z);
      }

      const v = dist / 9;
      // 朝向主路的一侧（右侧）在整段重叠区都淡出；外侧只在端点 6 m 内淡出。
      const edgeDist = seam > 0 ? Math.min(dist, path.length - dist) : 0;
      const nearInset = seam > 0 ? CURB_INSET * (1 - smoothstep(seam, seam + 12, edgeDist)) : 0;
      const farInset = seam > 0 ? CURB_INSET * (1 - smoothstep(6, 12, edgeDist)) : 0;
      let nearRight = true;
      if (seam > 0) {
        const mi = this.main.nearestIndex(p.x, p.z);
        const mp = this.main.points[mi]!;
        const tx = mp.x - p.x;
        const tz = mp.z - p.z;
        // 端点方向退化时默认右侧（支路内场，主路在其右侧）。
        if (Math.hypot(tx, tz) > 1) nearRight = nx * tx + nz * tz > 0;
      }
      const uo = i * 4;
      uvs[uo] = nearRight ? farInset : nearInset;
      uvs[uo + 1] = v;
      uvs[uo + 2] = nearRight ? 1 - nearInset : 1 - farInset;
      uvs[uo + 3] = v;
    }

    const segs = closed ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % n;
      const a = i * 2;
      const b = i * 2 + 1;
      const c = j * 2;
      const d = j * 2 + 1;
      indices.push(a, b, c, b, d, c);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();

    const material = new THREE.MeshStandardMaterial({
      map,
      roughness: 0.88,
      metalness: 0,
      side: THREE.DoubleSide,
    });

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.receiveShadow = true;

    this.geometries.push(geometry);
    this.materials.push(material);
    this.group.add(mesh);
  }

  /**
   * 主路跳台是否压在支路铺装上。先用支路 tStart/tEnd（各留 0.015 余量）
   * 粗筛，再检查该处到支路中心线的距离，避免把支路中段的跳台也误删。
   */
  private kickerOverlapsBranch(t: number): boolean {
    const n = this.main.count;
    const idx = ((Math.round(t * n) % n) + n) % n;
    const p = this.main.points[idx]!;
    for (let i = 0; i < this.layout.branches.length; i++) {
      const b = this.layout.branches[i]!;
      if (t < b.tStart - 0.015 || t > b.tEnd + 0.015) continue;
      const branch = this.branches[i]!;
      const bi = branch.nearestIndex(p.x, p.z);
      const q = branch.points[bi]!;
      const d = Math.hypot(p.x - q.x, p.z - q.z);
      if (d < this.halfWidth + branch.halfWidthAt(bi) - 2) return true;
    }
    return false;
  }

  private buildKickerDecals(): void {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 256;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.fillStyle = '#2f3237';
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = '#f0b81d';
    for (let y = -128; y < 384; y += 128) {
      ctx.beginPath();
      ctx.moveTo(0, y + 100);
      ctx.lineTo(128, y);
      ctx.lineTo(256, y + 100);
      ctx.lineTo(256, y + 148);
      ctx.lineTo(128, y + 48);
      ctx.lineTo(0, y + 148);
      ctx.closePath();
      ctx.fill();
    }

    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    map.wrapS = THREE.RepeatWrapping;
    map.wrapT = THREE.RepeatWrapping;
    map.anisotropy = 8;
    map.needsUpdate = true;
    this.textures.push(map);

    const material = new THREE.MeshStandardMaterial({
      map,
      roughness: 0.95,
      metalness: 0,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.materials.push(material);

    // 唇口用不受光照影响的纯色，像路面上的喷涂
    const lipMaterial = new THREE.MeshBasicMaterial({ vertexColors: true });
    this.materials.push(lipMaterial);

    for (const k of this.def.kickers) {
      const lip = Math.round(k.t * this.main.count);
      // 跳台落在支路分流 / 合流区间时只保留物理隆起和唇口，黄黑贴花跳过。
      if (!this.kickerOverlapsBranch(k.t)) {
        this.buildKickerRibbon(
          this.main,
          lip,
          Math.max(2, Math.round(k.up * this.main.count)),
          material,
        );
      }
      this.buildKickerLip(this.main, lip, lipMaterial);
    }

    for (let bi = 0; bi < this.layout.branches.length; bi++) {
      const b = this.layout.branches[bi]!;
      const def = this.def.branches[bi]!;
      if (!def.kickers) continue;
      const path = this.branches[bi]!;
      for (const k of def.kickers) {
        const lip = Math.round(k.t * (path.count - 1));
        this.buildKickerRibbon(
          path,
          lip,
          Math.max(2, Math.round(k.up * (path.count - 1))),
          material,
          -0.02,
        );
        this.buildKickerLip(path, lip, lipMaterial, -0.02);
      }
    }
  }

  /** 跳台唇口：最上沿压一条亮边，后面紧跟一道暗影，起跳点一眼就能看出来。 */
  private buildKickerLip(
    path: TrackPath,
    lip: number,
    material: THREE.Material,
    lift = 0,
  ): void {
    const n = path.count;
    const i = path.closed ? ((lip % n) + n) % n : Math.max(0, Math.min(n - 1, lip));
    const p = path.points[i]!;
    const tan = path.tangents[i]!;
    const hw = Math.max(1, (path.halfWidths[i] ?? this.halfWidth) - 0.6);
    const nx = -tan.z;
    const nz = tan.x;
    const y = p.y + 0.068 + lift;

    // [沿切线起点, 沿切线终点, 颜色]：亮边 + 起跳后的暗影
    const bands: Array<[number, number, number]> = [
      [-0.75, -0.05, 0xf7f4e6],
      [-0.05, 0.6, 0x24252a],
    ];
    const positions = new Float32Array(bands.length * 4 * 3);
    const colors = new Float32Array(bands.length * 4 * 3);
    const indices: number[] = [];
    const color = new THREE.Color();

    for (let b = 0; b < bands.length; b++) {
      const band = bands[b]!;
      color.setHex(band[2]);
      const base = b * 4;
      for (let s = 0; s < 2; s++) {
        const along = s === 0 ? band[0] : band[1];
        const cx = p.x + tan.x * along;
        const cz = p.z + tan.z * along;
        const v = base + s * 2;
        positions[v * 3] = cx - nx * hw;
        positions[v * 3 + 1] = y;
        positions[v * 3 + 2] = cz - nz * hw;
        positions[(v + 1) * 3] = cx + nx * hw;
        positions[(v + 1) * 3 + 1] = y;
        positions[(v + 1) * 3 + 2] = cz + nz * hw;
        for (let k = 0; k < 2; k++) {
          colors[(v + k) * 3] = color.r;
          colors[(v + k) * 3 + 1] = color.g;
          colors[(v + k) * 3 + 2] = color.b;
        }
      }
      indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'KickerLip';
    mesh.renderOrder = 2;
    this.geometries.push(geometry);
    this.group.add(mesh);
  }

  /** 把点沿径向收进最近的路面边缘内侧（inset 米），防止贴花在弯道上外溢。 */
  private clampToRoadEdge(
    path: TrackPath,
    x: number,
    z: number,
    inset: number,
  ): { x: number; z: number } {
    const i = path.nearestIndex(x, z);
    const p = path.points[i]!;
    const dx = x - p.x;
    const dz = z - p.z;
    const d = Math.hypot(dx, dz);
    const maxD = Math.max(0.5, path.halfWidthAt(i) - inset);
    if (d <= maxD || d < 1e-4) return { x, z };
    const k = maxD / d;
    return { x: p.x + dx * k, z: p.z + dz * k };
  }

  private buildKickerRibbon(
    path: TrackPath,
    lip: number,
    len: number,
    material: THREE.Material,
    lift = 0,
  ): void {
    const n = path.count;
    const count = len + 1;
    const positions = new Float32Array(count * 2 * 3);
    const uvs = new Float32Array(count * 2 * 2);
    const indices: number[] = [];

    for (let j = 0; j <= len; j++) {
      let i = lip - len + j;
      if (path.closed) i = ((i % n) + n) % n;
      else i = Math.max(0, Math.min(n - 1, i));
      const p = path.points[i]!;
      const tan = path.tangents[i]!;
      const hw = Math.max(1, (path.halfWidths[i] ?? this.halfWidth) - 0.8);
      const nx = -tan.z;
      const nz = tan.x;
      const y = p.y + 0.055 + lift;
      const o = j * 6;
      // 弯道处按最近中心线再收一次，保证贴花端点离路面边缘至少 0.3 m。
      const lp = this.clampToRoadEdge(path, p.x - nx * hw, p.z - nz * hw, 0.3);
      const rp = this.clampToRoadEdge(path, p.x + nx * hw, p.z + nz * hw, 0.3);
      positions[o] = lp.x;
      positions[o + 1] = y;
      positions[o + 2] = lp.z;
      positions[o + 3] = rp.x;
      positions[o + 4] = y;
      positions[o + 5] = rp.z;

      // 横向按 2.6 m 一格铺纹理。以前 u 只到 3，一格宽 8 m，
      // 从车里看就是几块巨大的黄色色块，完全看不出是箭头。
      const v = (j / len) * 3.0;
      const uo = j * 4;
      uvs[uo] = 0;
      uvs[uo + 1] = v;
      uvs[uo + 2] = Math.max(4, (hw * 2) / 2.6);
      uvs[uo + 3] = v;
    }

    for (let j = 0; j < len; j++) {
      const a = j * 2;
      const b = j * 2 + 1;
      const c = (j + 1) * 2;
      const d = (j + 1) * 2 + 1;
      indices.push(a, b, c, b, d, c);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'KickerDecal';
    mesh.receiveShadow = true;
    this.geometries.push(geometry);
    this.group.add(mesh);
  }

  /**
   * 路堤：把路面两侧向下延伸到地面。
   * 三列顶点：路肩（泥土）→ 坡面（泥土）→ 地面（草 / 沙）。
   */
  private buildEmbankment(
    path: TrackPath,
    label: string,
    yOffset: number,
    skipRanges: Array<[number, number]> = [],
    checkMainClearance = false,
    checkBranchClearance = false,
  ): void {
    const n = path.count;
    const closed = path.closed;
    const cols = 3;
    const dirtLight = new THREE.Color(this.theme.dirtLight);
    const dirtDark = new THREE.Color(this.theme.dirtDark);
    const grass = new THREE.Color(this.theme.grass);

    for (const side of [-1, 1] as const) {
      const positions = new Float32Array(n * cols * 3);
      const colors = new Float32Array(n * cols * 3);
      const indices: number[] = [];
      // 这一侧的每个采样点是否朝向主路（只对支路有意义）。
      const nearMain = new Array<boolean>(n).fill(false);

      for (let i = 0; i < n; i++) {
        const p = path.points[i]!;
        const tan = path.tangents[i]!;
        const hw = path.halfWidths[i] ?? this.halfWidth;
        const nx = -tan.z * side;
        const nz = tan.x * side;

        const shoulder = hw;
        const outward = 2.6 + p.y * 1.15;

        // 支路朝向主路的一侧：外法线指向主路中心线时，外扩宽度在最后约 10 m 收成 0。
        // 路肩仍贴着路面，只收土坡的横向宽度，避免合流口露出悬空路缘或斜切面。
        let spread = 1;
        if (checkMainClearance) {
          const mi = this.main.nearestIndex(p.x, p.z);
          const mp = this.main.points[mi]!;
          const toMainX = mp.x - p.x;
          const toMainZ = mp.z - p.z;
          // 端点方向退化时借前后几米外的采样点判断，避免两侧都当成「不朝向」。
          let refX = p.x;
          let refZ = p.z;
          if (Math.hypot(toMainX, toMainZ) < 2) {
            const k = Math.max(0, Math.min(n - 1, i + 3 < n ? i + 3 : i - 3));
            const rp = path.points[k]!;
            refX = rp.x;
            refZ = rp.z;
          }
          nearMain[i] = nx * (mp.x - refX) + nz * (mp.z - refZ) > 0;
          if (nearMain[i]) {
            const d = this.main.distanceToCenterline(p.x + nx * shoulder, p.z + nz * shoulder);
            spread = smoothstep(this.halfWidth + 1.0, this.halfWidth + 11.0, d);
          }
        }
        const groundY = 0.04;
        const midOff = hw + 1.6 * spread;
        const outerOff = hw + (1.6 + outward) * spread;

        const base = i * cols * 3;
        positions[base] = p.x + nx * shoulder;
        positions[base + 1] = p.y + ROAD_Y + yOffset;
        positions[base + 2] = p.z + nz * shoulder;
        positions[base + 3] = p.x + nx * midOff;
        positions[base + 4] = p.y - 0.08 + yOffset;
        positions[base + 5] = p.z + nz * midOff;
        positions[base + 6] = p.x + nx * outerOff;
        positions[base + 7] = groundY;
        positions[base + 8] = p.z + nz * outerOff;

        colors[base] = dirtLight.r;
        colors[base + 1] = dirtLight.g;
        colors[base + 2] = dirtLight.b;
        colors[base + 3] = dirtDark.r;
        colors[base + 4] = dirtDark.g;
        colors[base + 5] = dirtDark.b;
        colors[base + 6] = grass.r;
        colors[base + 7] = grass.g;
        colors[base + 8] = grass.b;
      }

      const segs = closed ? n : n - 1;
      for (let i = 0; i < segs; i++) {
        // 桥段不铺路堤：否则整座桥会被土坡埋住，只剩一个土包
        const tMid = (i + 0.5) / segs;
        if (skipRanges.some(([a, b]) => tMid >= a && tMid <= b)) continue;
        const j = (i + 1) % n;
        const ai = i * cols * 3;
        const aj = j * cols * 3;
        const mx = (positions[ai]! + positions[aj]!) * 0.5;
        const mz = (positions[ai + 2]! + positions[aj + 2]!) * 0.5;
        // 只有朝向主路的一侧让开：另一侧是合流口的内沿，必须连续铺到端点，
        // 否则会在主路边缘留下斜切面（深色三角）。
        if (
          checkMainClearance &&
          nearMain[i] &&
          this.main.distanceToCenterline(mx, mz) <= this.halfWidth + 1.0
        ) {
          continue;
        }
        // 主路内侧：支路出口处不要铺土坡，否则会把岔路口埋掉。
        if (checkBranchClearance && side < 0 && this.nearBranchArea(mx, mz, 0.8)) {
          continue;
        }
        for (let c = 0; c < cols - 1; c++) {
          const a = i * cols + c;
          const b = i * cols + c + 1;
          const d = j * cols + c;
          const e = j * cols + c + 1;
          if (side > 0) indices.push(a, b, d, b, e, d);
          else indices.push(a, d, b, b, d, e);
        }
      }

      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      geometry.setIndex(indices);
      geometry.computeVertexNormals();

      const material = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 1,
        metalness: 0,
        side: THREE.DoubleSide,
      });

      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = `${label}${side < 0 ? 'Left' : 'Right'}`;
      mesh.receiveShadow = true;

      this.geometries.push(geometry);
      this.materials.push(material);
      this.group.add(mesh);
    }
  }

  /**
   * 护栏。gaps 是沿路径的 0..1 区间，落在区间里的路段不生成。
   * checkMainClearance 用于支路靠主路那一侧：如果护栏会压在主路路面上，
   * 就先不生成，等两条路真正分开再出现。
   * checkBranchClearance 用于主路内侧：只在支路真的靠近时断开。
   */
  private buildGuardrails(
    path: TrackPath,
    label: string,
    side: -1 | 1,
    gaps: Array<[number, number]>,
    checkMainClearance = false,
    checkBranchClearance = false,
  ): void {
    const n = path.count;
    const closed = path.closed;
    const segs = closed ? n : n - 1;
    const red = new THREE.Color(this.theme.railRed);
    const white = new THREE.Color(this.theme.railWhite);

    // 横带做成 0.07 m 厚的薄盒子，从侧面看才有体积，不再是纸片。
    const HALF_THICK = 0.035;
    // 上下两条横带的离地高度区间（中间留缝，像金属护栏）。
    const LOWER_BOTTOM = 0.16;
    const LOWER_TOP = 0.52;
    const UPPER_BOTTOM = 0.66;
    const UPPER_TOP = RAIL_HEIGHT;
    // 顶部细方管，盖住上横带的缝口。
    const TOP_TUBE_HALF = 0.03;

    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];
    let vert = 0;

    const quad = (a: number, b: number, c: number, d: number): void => {
      indices.push(a, b, c, b, d, c);
    };

    // 沿路径把一段横带挤成薄盒子：前后各 4 个角点，段内生成 4 个侧面。
    const pushBand = (
      ix: number,
      iz: number,
      iy: number,
      jx: number,
      jz: number,
      jy: number,
      nx: number,
      nz: number,
      y0: number,
      y1: number,
      c: THREE.Color,
    ): void => {
      const base = vert;
      const ox = nx * HALF_THICK;
      const oz = nz * HALF_THICK;
      positions.push(
        ix - ox, iy + y0, iz - oz,
        ix + ox, iy + y0, iz + oz,
        ix + ox, iy + y1, iz + oz,
        ix - ox, iy + y1, iz - oz,
        jx - ox, jy + y0, jz - oz,
        jx + ox, jy + y0, jz + oz,
        jx + ox, jy + y1, jz + oz,
        jx - ox, jy + y1, jz - oz,
      );
      for (let k = 0; k < 8; k++) colors.push(c.r, c.g, c.b);
      // 外侧面 / 内侧面 / 底面 / 顶面（双面材质兜底，绕序不影响可见性）。
      quad(base, base + 4, base + 3, base + 7);
      quad(base + 1, base + 5, base + 2, base + 6);
      quad(base, base + 1, base + 4, base + 5);
      quad(base + 3, base + 2, base + 7, base + 6);
      vert += 8;
    };

    // 缺口判断抽成函数，主带、顶杆、立柱共用同一套条件，岔路口不会被挡住。
    const skipSeg: boolean[] = new Array(segs).fill(false);
    for (let i = 0; i < segs; i++) {
      const tMid = (i + 0.5) / segs;
      for (const [a, b] of gaps) {
        if (tMid >= a && tMid <= b) {
          skipSeg[i] = true;
          break;
        }
      }
      if (skipSeg[i]) continue;

      const j = (i + 1) % n;
      const pi = path.points[i]!;
      const pj = path.points[j]!;
      const ti = path.tangents[i]!;
      const tj = path.tangents[j]!;
      const hwi = (path.halfWidths[i] ?? this.halfWidth) + RAIL_SIDE_OFFSET;
      const hwj = (path.halfWidths[j] ?? this.halfWidth) + RAIL_SIDE_OFFSET;

      const ix = pi.x - ti.z * hwi * side;
      const iz = pi.z + ti.x * hwi * side;
      const jx = pj.x - tj.z * hwj * side;
      const jz = pj.z + tj.x * hwj * side;

      if (checkMainClearance) {
        const mx = (ix + jx) * 0.5;
        const mz = (iz + jz) * 0.5;
        if (this.main.distanceToCenterline(mx, mz) <= this.halfWidth + 0.6) {
          skipSeg[i] = true;
          continue;
        }
      }

      if (checkBranchClearance) {
        const mx = (ix + jx) * 0.5;
        const mz = (iz + jz) * 0.5;
        if (this.nearBranchArea(mx, mz, 1.4, path)) skipSeg[i] = true;
      }
    }

    const dark = new THREE.Color(this.theme.railWhite);
    const hsl = { h: 0, s: 0, l: 0 };
    dark.getHSL(hsl);
    dark.setHSL(hsl.h, hsl.s, hsl.l * 0.45);

    for (let i = 0; i < segs; i++) {
      if (skipSeg[i]) continue;

      const j = (i + 1) % n;
      const pi = path.points[i]!;
      const pj = path.points[j]!;
      const ti = path.tangents[i]!;
      const tj = path.tangents[j]!;
      const hwi = (path.halfWidths[i] ?? this.halfWidth) + RAIL_SIDE_OFFSET;
      const hwj = (path.halfWidths[j] ?? this.halfWidth) + RAIL_SIDE_OFFSET;

      const ix = pi.x - ti.z * hwi * side;
      const iz = pi.z + ti.x * hwi * side;
      const jx = pj.x - tj.z * hwj * side;
      const jz = pj.z + tj.x * hwj * side;

      // 取两端切线的平均法线，弯道处厚度方向不会突然扭一下。
      let nx = -(ti.z + tj.z) * 0.5 * side;
      let nz = (ti.x + tj.x) * 0.5 * side;
      const nl = Math.hypot(nx, nz) || 1;
      nx /= nl;
      nz /= nl;

      const c = Math.floor(i / 8) % 2 === 0 ? red : white;
      pushBand(ix, iz, pi.y, jx, jz, pj.y, nx, nz, LOWER_BOTTOM, LOWER_TOP, c);
      pushBand(ix, iz, pi.y, jx, jz, pj.y, nx, nz, UPPER_BOTTOM, UPPER_TOP, c);
      pushBand(
        ix,
        iz,
        pi.y,
        jx,
        jz,
        pj.y,
        nx,
        nz,
        UPPER_TOP - TOP_TUBE_HALF,
        UPPER_TOP + TOP_TUBE_HALF,
        dark,
      );
    }

    if (vert === 0) return;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(colors), 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();

    const material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.7,
      metalness: 0.2,
      side: THREE.DoubleSide,
    });

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `Guardrail${label}${side < 0 ? 'Left' : 'Right'}`;
    mesh.castShadow = true;
    mesh.receiveShadow = true;

    this.geometries.push(geometry);
    this.materials.push(material);
    this.group.add(mesh);

    // 立柱：按累计弧长每 4 m 一根，而不是按采样点个数（不同路径采样间距不同）。
    const POST_SPACING = 4;
    const postMatrices: THREE.Matrix4[] = [];
    const up = new THREE.Vector3(0, 1, 0);
    const quat = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const one = new THREE.Vector3(1, 1, 1);
    let cum = 0;
    let lastPost = 0;

    const postBlocked = (idx: number): boolean => {
      const s = Math.min(idx, segs - 1);
      if (skipSeg[s]) return true;
      const prev = s > 0 ? s - 1 : closed ? segs - 1 : -1;
      return prev >= 0 && skipSeg[prev]!;
    };

    for (let i = 0; i < n; i++) {
      if (i > 0) {
        const a = path.points[i - 1]!;
        const b = path.points[i]!;
        cum += Math.hypot(b.x - a.x, b.z - a.z);
      }
      if (i === 0) {
        lastPost = 0;
      } else if (cum - lastPost < POST_SPACING) {
        continue;
      }
      if (postBlocked(i)) continue;

      const p = path.points[i]!;
      const tan = path.tangents[i]!;
      const hw = (path.halfWidths[i] ?? this.halfWidth) + RAIL_SIDE_OFFSET;
      pos.set(p.x - tan.z * hw * side, p.y + (RAIL_HEIGHT + 0.06) / 2, p.z + tan.x * hw * side);
      quat.setFromAxisAngle(up, Math.atan2(tan.x, tan.z));
      postMatrices.push(new THREE.Matrix4().compose(pos, quat, one));
      lastPost = cum;
    }

    if (postMatrices.length > 0) {
      const postGeo = new THREE.BoxGeometry(0.12, RAIL_HEIGHT + 0.06, 0.12);
      const postMat = new THREE.MeshStandardMaterial({
        color: dark,
        metalness: 0.25,
        roughness: 0.6,
      });
      const posts = new THREE.InstancedMesh(postGeo, postMat, postMatrices.length);
      posts.name = `GuardrailPosts${label}${side < 0 ? 'Left' : 'Right'}`;
      for (let i = 0; i < postMatrices.length; i++) {
        posts.setMatrixAt(i, postMatrices[i]!);
      }
      posts.instanceMatrix.needsUpdate = true;
      posts.castShadow = true;
      posts.receiveShadow = true;
      this.geometries.push(postGeo);
      this.materials.push(postMat);
      this.group.add(posts);
    }
  }

  private buildStartLine(): void {
    const n = this.main.count;
    const p = this.main.points[0]!;
    const tan = this.main.tangents[0]!;
    const nx = -tan.z;
    const nz = tan.x;
    // 用起点采样点的半宽，让棋盘格铺满整条路
    const hw = this.main.halfWidthAt(0);
    const roadWidth = hw * 2;
    const ht = 1.25;

    // ---- 棋盘格外围 0.15 m 白色细边（垫在下面，露出四周）----
    const borderHw = hw + 0.15;
    const borderHt = ht + 0.15;
    const borderY = p.y + START_LINE_Y - 0.004;
    const borderPositions = new Float32Array([
      p.x - nx * borderHw - tan.x * borderHt, borderY, p.z - nz * borderHw - tan.z * borderHt,
      p.x + nx * borderHw - tan.x * borderHt, borderY, p.z + nz * borderHw - tan.z * borderHt,
      p.x + nx * borderHw + tan.x * borderHt, borderY, p.z + nz * borderHw + tan.z * borderHt,
      p.x - nx * borderHw + tan.x * borderHt, borderY, p.z - nz * borderHw + tan.z * borderHt,
    ]);
    const borderGeo = new THREE.BufferGeometry();
    borderGeo.setAttribute('position', new THREE.BufferAttribute(borderPositions, 3));
    borderGeo.setIndex([0, 1, 2, 0, 2, 3]);

    const borderMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.geometries.push(borderGeo);
    this.materials.push(borderMat);

    const borderMesh = new THREE.Mesh(borderGeo, borderMat);
    borderMesh.name = 'StartLineBorder';
    borderMesh.renderOrder = 1;
    this.group.add(borderMesh);

    // ---- 黑白棋盘格，深度 2.5 m ----
    const ax = p.x - nx * hw - tan.x * ht;
    const az = p.z - nz * hw - tan.z * ht;
    const bx = p.x + nx * hw - tan.x * ht;
    const bz = p.z + nz * hw - tan.z * ht;
    const cx = p.x + nx * hw + tan.x * ht;
    const cz = p.z + nz * hw + tan.z * ht;
    const dx = p.x - nx * hw + tan.x * ht;
    const dz = p.z - nz * hw + tan.z * ht;

    const positions = new Float32Array([
      ax, p.y + START_LINE_Y + 0.004, az,
      bx, p.y + START_LINE_Y + 0.004, bz,
      cx, p.y + START_LINE_Y + 0.004, cz,
      dx, p.y + START_LINE_Y + 0.004, dz,
    ]);

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);

    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const cols = 16;
      const rows = 2;
      const cw = canvas.width / cols;
      const ch = canvas.height / rows;
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          ctx.fillStyle = (x + y) % 2 === 0 ? '#f4f4f4' : '#1b1d21';
          ctx.fillRect(x * cw, y * ch, cw, ch);
        }
      }
    }
    const checker = new THREE.CanvasTexture(canvas);
    checker.colorSpace = THREE.SRGBColorSpace;
    checker.anisotropy = 8;
    this.textures.push(checker);

    const material = new THREE.MeshBasicMaterial({
      map: checker,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'StartLine';
    mesh.renderOrder = 2;

    this.geometries.push(geometry);
    this.materials.push(material);
    this.group.add(mesh);

    // ---- 发车格：2×2 排布，贴在起跑线后方 6 m / 12 m ----
    const gridCanvas = document.createElement('canvas');
    gridCanvas.width = 256;
    gridCanvas.height = 336;
    const gctx = gridCanvas.getContext('2d');
    if (gctx) {
      gctx.clearRect(0, 0, 256, 336);
      gctx.strokeStyle = 'rgba(255,255,255,0.55)';
      gctx.lineWidth = 12;
      gctx.strokeRect(9, 9, 238, 318);
      // 框内箭头指向赛道前进方向（画布上方）
      gctx.fillStyle = 'rgba(255,255,255,0.55)';
      gctx.beginPath();
      gctx.moveTo(128, 92);
      gctx.lineTo(84, 150);
      gctx.lineTo(110, 150);
      gctx.lineTo(110, 246);
      gctx.lineTo(146, 246);
      gctx.lineTo(146, 150);
      gctx.lineTo(172, 150);
      gctx.closePath();
      gctx.fill();
    }
    const gridTex = new THREE.CanvasTexture(gridCanvas);
    gridTex.colorSpace = THREE.SRGBColorSpace;
    gridTex.anisotropy = 8;
    this.textures.push(gridTex);

    const gridMat = new THREE.MeshBasicMaterial({
      map: gridTex,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });
    this.materials.push(gridMat);

    const gridPositions: number[] = [];
    const gridUvs: number[] = [];
    const gridIndices: number[] = [];
    const halfW = 1.3;
    const halfL = 1.7;
    for (const back of [6, 12]) {
      // 闭合赛道从起点往后退会绕到 t≈1，必须取模；开放赛道则夹在端点内
      const raw = -Math.round(back / this.main.spacing);
      const idx = this.main.closed
        ? ((raw % n) + n) % n
        : Math.max(0, Math.min(n - 1, raw));
      const gp = this.main.points[idx]!;
      const gt = this.main.tangents[idx]!;
      const ghw = this.main.halfWidthAt(idx);
      const gnx = -gt.z;
      const gnz = gt.x;
      const lat = ghw * 0.45;
      for (const side of [-1, 1] as const) {
        const gx = gp.x + gnx * lat * side;
        const gz = gp.z + gnz * lat * side;
        const gy = gp.y + 0.035;
        const rx = gx - gt.x * halfL;
        const rz = gz - gt.z * halfL;
        const fx = gx + gt.x * halfL;
        const fz = gz + gt.z * halfL;
        const base = gridPositions.length / 3;
        gridPositions.push(
          rx - gnx * halfW, gy, rz - gnz * halfW,
          rx + gnx * halfW, gy, rz + gnz * halfW,
          fx + gnx * halfW, gy, fz + gnz * halfW,
          fx - gnx * halfW, gy, fz - gnz * halfW,
        );
        gridUvs.push(0, 0, 1, 0, 1, 1, 0, 1);
        gridIndices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    }

    const gridGeo = new THREE.BufferGeometry();
    gridGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(gridPositions), 3));
    gridGeo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(gridUvs), 2));
    gridGeo.setIndex(gridIndices);

    const gridMesh = new THREE.Mesh(gridGeo, gridMat);
    gridMesh.name = 'StartGrid';
    gridMesh.renderOrder = 1;
    this.geometries.push(gridGeo);
    this.group.add(gridMesh);

    // ---- 门架：两根立柱 + 横梁 + START 横幅 + 5 个发车灯 ----
    const gate = new THREE.Group();
    gate.name = 'StartGate';
    gate.position.copy(p);
    gate.rotation.y = Math.atan2(tan.x, tan.z);

    const metal = new THREE.MeshStandardMaterial({
      color: 0x3a3d42,
      metalness: 0.4,
      roughness: 0.5,
    });
    this.materials.push(metal);

    const postGeo = new THREE.BoxGeometry(0.45, 7.2, 0.45);
    this.geometries.push(postGeo);
    for (const side of [-1, 1] as const) {
      const post = new THREE.Mesh(postGeo, metal);
      post.position.set(side * (hw + 0.35), 3.6, 0);
      post.castShadow = true;
      post.receiveShadow = true;
      gate.add(post);
    }

    const beamGeo = new THREE.BoxGeometry(roadWidth + 1.2, 0.9, 0.5);
    this.geometries.push(beamGeo);
    const beam = new THREE.Mesh(beamGeo, metal);
    beam.position.set(0, 7.2 - 0.45, 0);
    beam.castShadow = true;
    gate.add(beam);

    // START 横幅：深色底 + 上下红白格纹边
    const bannerCanvas = document.createElement('canvas');
    bannerCanvas.width = 1024;
    bannerCanvas.height = 128;
    const bctx = bannerCanvas.getContext('2d');
    if (bctx) {
      bctx.fillStyle = '#121418';
      bctx.fillRect(0, 0, 1024, 128);
      for (let x = 0; x < 1024; x += 16) {
        const odd = (x / 16) % 2 === 0;
        bctx.fillStyle = odd ? '#e8323c' : '#f5f5f5';
        bctx.fillRect(x, 0, 16, 16);
        bctx.fillStyle = odd ? '#f5f5f5' : '#e8323c';
        bctx.fillRect(x, 112, 16, 16);
      }
      bctx.strokeStyle = 'rgba(255,255,255,0.65)';
      bctx.lineWidth = 3;
      bctx.strokeRect(1.5, 1.5, 1021, 125);
      bctx.fillStyle = '#ffffff';
      bctx.font = 'bold 78px "Arial Black", Impact, system-ui, sans-serif';
      bctx.textAlign = 'center';
      bctx.textBaseline = 'middle';
      bctx.shadowColor = '#ff3a3a';
      bctx.shadowBlur = 14;
      bctx.fillText('START', 512, 66);
      bctx.shadowBlur = 0;
    }
    const bannerTex = new THREE.CanvasTexture(bannerCanvas);
    bannerTex.colorSpace = THREE.SRGBColorSpace;
    bannerTex.anisotropy = 8;
    this.textures.push(bannerTex);

    const bannerGeo = new THREE.PlaneGeometry(roadWidth * 0.8, 1.5);
    this.geometries.push(bannerGeo);
    const bannerMat = new THREE.MeshStandardMaterial({
      map: bannerTex,
      emissive: 0xffffff,
      emissiveMap: bannerTex,
      emissiveIntensity: 0.15,
      roughness: 0.6,
      metalness: 0.05,
      side: THREE.DoubleSide,
    });
    this.materials.push(bannerMat);
    const banner = new THREE.Mesh(bannerGeo, bannerMat);
    // 贴在横梁朝向赛道来车方向的一面（-切线）
    banner.position.set(0, 7.2 - 0.45, -0.26);
    banner.rotation.y = Math.PI;
    gate.add(banner);

    // 5 个发车灯：灯罩圆面朝向来车，前面一片暗红发光片
    const lampY = 7.2 - 0.45 - 0.55;
    const lampZ = -0.36;
    const shadeGeo = new THREE.CylinderGeometry(0.28, 0.28, 0.18, 10);
    shadeGeo.rotateX(Math.PI / 2);
    this.geometries.push(shadeGeo);
    const shadeMat = new THREE.MeshStandardMaterial({
      color: 0x1a1c20,
      metalness: 0.5,
      roughness: 0.45,
    });
    this.materials.push(shadeMat);

    const lensGeo = new THREE.CircleGeometry(0.2, 12);
    this.geometries.push(lensGeo);
    const lensMat = new THREE.MeshStandardMaterial({
      color: 0x4a1010,
      emissive: 0xff2222,
      emissiveIntensity: 0.35,
      roughness: 0.3,
      metalness: 0,
      side: THREE.DoubleSide,
    });
    this.materials.push(lensMat);

    for (let i = 0; i < 5; i++) {
      const lx = -roadWidth * 0.3 + (roadWidth * 0.6 * i) / 4;
      const shade = new THREE.Mesh(shadeGeo, shadeMat);
      shade.position.set(lx, lampY, lampZ);
      gate.add(shade);
      const lens = new THREE.Mesh(lensGeo, lensMat);
      lens.position.set(lx, lampY, lampZ - 0.092);
      lens.rotation.y = Math.PI;
      gate.add(lens);
    }

    this.group.add(gate);
  }

  // ---------------------------------------------------------------------------
  // 分叉提示 / 加速带 / 地形
  // ---------------------------------------------------------------------------

  private buildForkDecal(branch: BranchLayout): void {
    const tStart = branch.tStart;
    const t0 = tStart - 0.022;
    const t1 = tStart - 0.006;

    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, 512, 512);

    // 左箭头：内线（青色），先直行再向左弯
    ctx.strokeStyle = '#35e6ff';
    ctx.lineWidth = 34;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.shadowColor = '#35e6ff';
    ctx.shadowBlur = 16;
    ctx.beginPath();
    ctx.moveTo(150, 470);
    ctx.lineTo(150, 250);
    ctx.quadraticCurveTo(150, 150, 80, 120);
    ctx.stroke();
    ctx.fillStyle = '#35e6ff';
    ctx.beginPath();
    ctx.moveTo(34, 96);
    ctx.lineTo(104, 70);
    ctx.lineTo(112, 150);
    ctx.closePath();
    ctx.fill();

    // 右箭头：外线（橙色），直行
    ctx.strokeStyle = '#ffb02e';
    ctx.shadowColor = '#ffb02e';
    ctx.beginPath();
    ctx.moveTo(362, 470);
    ctx.lineTo(362, 130);
    ctx.stroke();
    ctx.fillStyle = '#ffb02e';
    ctx.beginPath();
    ctx.moveTo(362, 64);
    ctx.lineTo(420, 150);
    ctx.lineTo(304, 150);
    ctx.closePath();
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.fillStyle = '#eafcff';
    ctx.font = 'bold 44px "Microsoft YaHei", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(branch.name, 140, 496);
    ctx.fillStyle = '#fff2d8';
    ctx.fillText('主路', 372, 496);

    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 8;
    this.textures.push(map);

    const material = new THREE.MeshBasicMaterial({
      map,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });
    this.materials.push(material);

    this.buildDecalRibbon(this.main, t0, t1, map, `ForkDecal${branch.index}`, material);
  }

  private buildDecalRibbon(
    path: TrackPath,
    t0: number,
    t1: number,
    map: THREE.Texture,
    name: string,
    material: THREE.Material,
  ): void {
    const n = path.count;
    let a: number;
    let b: number;
    if (path.closed) {
      a = ((Math.round(t0 * n) % n) + n) % n;
      b = ((Math.round(t1 * n) % n) + n) % n;
      if (b <= a) b += n;
    } else {
      a = Math.max(0, Math.min(n - 1, Math.round(t0 * (n - 1))));
      b = Math.max(0, Math.min(n - 1, Math.round(t1 * (n - 1))));
      if (b <= a) b = Math.min(n - 1, a + 1);
    }

    const count = b - a + 1;
    const positions = new Float32Array(count * 2 * 3);
    const uvs = new Float32Array(count * 2 * 2);
    const indices: number[] = [];

    for (let j = 0; j < count; j++) {
      const raw = a + j;
      const i = path.closed ? ((raw % n) + n) % n : Math.min(n - 1, raw);
      const p = path.points[i]!;
      const tan = path.tangents[i]!;
      const hw = Math.max(1, (path.halfWidths[i] ?? this.halfWidth) - 0.8);
      const nx = -tan.z;
      const nz = tan.x;
      const y = p.y + 0.065;
      const o = j * 6;
      // 分叉箭头同样按最近中心线收边，弯道上不越过路面边缘 0.3 m。
      const lp = this.clampToRoadEdge(path, p.x - nx * hw, p.z - nz * hw, 0.3);
      const rp = this.clampToRoadEdge(path, p.x + nx * hw, p.z + nz * hw, 0.3);
      positions[o] = lp.x;
      positions[o + 1] = y;
      positions[o + 2] = lp.z;
      positions[o + 3] = rp.x;
      positions[o + 4] = y;
      positions[o + 5] = rp.z;

      const v = j / Math.max(1, count - 1);
      const uo = j * 4;
      uvs[uo] = 0;
      uvs[uo + 1] = v;
      uvs[uo + 2] = 1;
      uvs[uo + 3] = v;
    }

    for (let j = 0; j < count - 1; j++) {
      const p = j * 2;
      const q = p + 1;
      const r = p + 2;
      const s = p + 3;
      indices.push(p, q, r, q, s, r);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.receiveShadow = true;
    this.geometries.push(geometry);
    this.group.add(mesh);
  }

  /** 分叉前的高龙门架：左「支路名」、右「主路」 */
  private buildForkSign(branch: BranchLayout): void {
    const t = branch.tStart - 0.028;
    const idx = ((Math.round(t * this.sampleCount) % this.sampleCount) + this.sampleCount) % this.sampleCount;
    const p = this.main.points[idx]!;
    const tan = this.main.tangents[idx]!;
    const heading = Math.atan2(tan.x, tan.z);

    const group = new THREE.Group();
    group.name = `ForkSign${branch.index}`;
    group.position.copy(p);
    group.rotation.y = heading;

    const metal = new THREE.MeshStandardMaterial({
      color: 0x2b3038,
      roughness: 0.5,
      metalness: 0.65,
    });
    this.materials.push(metal);

    const postGeo = new THREE.BoxGeometry(0.35, 8.0, 0.35);
    this.geometries.push(postGeo);
    for (const side of [-1, 1] as const) {
      const post = new THREE.Mesh(postGeo, metal);
      post.position.set(side * (this.halfWidth + 1.4), 2.2, 0);
      post.castShadow = true;
      group.add(post);
    }

    const beamGeo = new THREE.BoxGeometry(2 * (this.halfWidth + 1.4) + 0.7, 0.5, 0.55);
    this.geometries.push(beamGeo);
    const beam = new THREE.Mesh(beamGeo, metal);
    beam.position.set(0, 6.35, 0);
    beam.castShadow = true;
    group.add(beam);

    const makePanel = (branchSide: boolean): THREE.Mesh => {
      const canvas = document.createElement('canvas');
      canvas.width = 512;
      canvas.height = 160;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const bg = ctx.createLinearGradient(0, 0, 512, 0);
        bg.addColorStop(0, branchSide ? '#062c38' : '#33200a');
        bg.addColorStop(1, branchSide ? '#0a4a5c' : '#4a2e0d');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, 512, 160);
        ctx.strokeStyle = branchSide ? '#35e6ff' : '#ffb02e';
        ctx.lineWidth = 8;
        ctx.strokeRect(6, 6, 500, 148);

        ctx.fillStyle = branchSide ? '#35e6ff' : '#ffb02e';
        ctx.font = 'bold 52px "Microsoft YaHei", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(branchSide ? branch.name : '主路', 300, 84);

        ctx.beginPath();
        if (branchSide) {
          ctx.moveTo(44, 80);
          ctx.lineTo(128, 30);
          ctx.lineTo(128, 62);
          ctx.lineTo(190, 62);
          ctx.lineTo(190, 98);
          ctx.lineTo(128, 98);
          ctx.lineTo(128, 130);
        } else {
          ctx.moveTo(468, 80);
          ctx.lineTo(384, 30);
          ctx.lineTo(384, 62);
          ctx.lineTo(322, 62);
          ctx.lineTo(322, 98);
          ctx.lineTo(384, 98);
          ctx.lineTo(384, 130);
        }
        ctx.closePath();
        ctx.fill();
      }

      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = 8;
      this.textures.push(texture);

      const mat = new THREE.MeshBasicMaterial({ map: texture, side: THREE.FrontSide });
      this.materials.push(mat);
      const geo = new THREE.PlaneGeometry(7.6, 2.3);
      this.geometries.push(geo);
      const panel = new THREE.Mesh(geo, mat);
      panel.position.set(branchSide ? 4.5 : -4.5, 5.0, -0.3);
      panel.rotation.y = Math.PI;
      return panel;
    };

    group.add(makePanel(true));
    group.add(makePanel(false));
    this.group.add(group);
  }

  private createBoostPadTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 512;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Unable to create 2D context for boost pad');

    ctx.clearRect(0, 0, 256, 512);
    ctx.fillStyle = 'rgba(32, 210, 255, 0.10)';
    ctx.fillRect(12, 8, 232, 496);

    const grad = ctx.createLinearGradient(0, 480, 0, 40);
    grad.addColorStop(0, 'rgba(70, 225, 255, 0.25)');
    grad.addColorStop(1, 'rgba(235, 255, 255, 1)');
    ctx.strokeStyle = grad;
    ctx.lineWidth = 26;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.shadowColor = '#39e7ff';
    ctx.shadowBlur = 22;

    for (const y of [350, 230, 110]) {
      ctx.beginPath();
      ctx.moveTo(36, y + 76);
      ctx.lineTo(128, y);
      ctx.lineTo(220, y + 76);
      ctx.stroke();
    }

    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(150, 245, 255, 0.7)';
    ctx.lineWidth = 5;
    ctx.strokeRect(14, 10, 228, 492);

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.anisotropy = 8;
    texture.needsUpdate = true;
    return texture;
  }

  private buildBoostPads(): void {
    for (let i = 0; i < this.layout.boostPads.length; i++) {
      const pad: BoostPad = this.layout.boostPads[i]!;
      this.buildPadQuad(pad, this.boostMaterial, `BoostPad${i}`, 2);
    }
    this.buildBoostPadArrows();
  }

  /**
   * 加速带上的立体箭头：平面贴图之上再立三个发光 V 形，
   * 冲过去的时候能看见箭头从脚下掠过，比一张贴图有速度感。
   */
  private buildBoostPadArrows(): void {
    const pads = this.layout.boostPads;
    if (pads.length === 0) return;

    // V 形箭头剖面（在 XY 平面，尖端朝 +Y），挤出 8 cm 再放平
    const w = 0.78;
    const h = 0.66;
    const t = 0.26;
    const shape = new THREE.Shape();
    shape.moveTo(-w, 0);
    shape.lineTo(0, h);
    shape.lineTo(w, 0);
    shape.lineTo(w - t, 0);
    shape.lineTo(0, h - t * 1.5);
    shape.lineTo(-w + t, 0);
    shape.closePath();

    const geometry = new THREE.ExtrudeGeometry(shape, {
      depth: 0.08,
      bevelEnabled: true,
      bevelSize: 0.02,
      bevelThickness: 0.02,
      bevelSegments: 1,
    });
    // 放平：形状的 +Y 变成 -Z（尖端指向实例的 -Z），挤出方向变成 +Y
    geometry.rotateX(-Math.PI / 2);
    geometry.translate(0, 0, h * 0.5);
    this.geometries.push(geometry);

    const material = new THREE.MeshStandardMaterial({
      color: 0x24d6ff,
      emissive: 0x1ea6d6,
      emissiveIntensity: 0.9,
      roughness: 0.35,
      metalness: 0,
    });
    this.materials.push(material);

    const perPad = 3;
    const arrows = new THREE.InstancedMesh(geometry, material, pads.length * perPad);
    arrows.name = 'BoostPadArrows';

    const matrix = new THREE.Matrix4();
    const quat = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const pos = new THREE.Vector3();
    const scale = new THREE.Vector3();
    let index = 0;

    for (const pad of pads) {
      const tanX = Math.sin(pad.heading);
      const tanZ = Math.cos(pad.heading);
      const size = Math.max(1.05, pad.radius * 0.4);
      // 尖端要指向 +tan，而形状尖端在 -Z，所以整体转 180°
      quat.setFromAxisAngle(up, pad.heading + Math.PI);
      for (let a = 0; a < perPad; a++) {
        const along = (a - 1) * pad.radius * 0.55;
        // 支路整体压低 2 cm，箭头跟着贴回支路路面。
        const yLift = pad.path === 'main' ? 0 : -0.02;
        pos.set(pad.x + tanX * along, pad.y + 0.1 + yLift, pad.z + tanZ * along);
        scale.set(size, size, size);
        matrix.compose(pos, quat, scale);
        arrows.setMatrixAt(index++, matrix);
      }
    }
    arrows.instanceMatrix.needsUpdate = true;
    this.group.add(arrows);
  }

  private buildDragZones(): void {
    if (this.layout.dragZones.length === 0) return;

    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 512;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = 'rgba(120, 82, 38, 0.55)';
    ctx.fillRect(0, 0, 256, 512);
    for (let i = 0; i < 5000; i++) {
      const g = 80 + Math.floor(Math.random() * 100);
      ctx.fillStyle = `rgba(${g}, ${g * 0.72}, ${g * 0.4}, ${(0.1 + Math.random() * 0.25).toFixed(2)})`;
      ctx.fillRect(Math.random() * 256, Math.random() * 512, 2 + Math.random() * 4, 2 + Math.random() * 4);
    }
    ctx.strokeStyle = 'rgba(255, 230, 180, 0.35)';
    ctx.lineWidth = 6;
    ctx.strokeRect(4, 4, 248, 504);

    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 8;
    this.textures.push(map);

    const material = new THREE.MeshStandardMaterial({
      map,
      transparent: true,
      roughness: 1,
      metalness: 0,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.materials.push(material);

    for (let i = 0; i < this.layout.dragZones.length; i++) {
      this.buildPadQuad(this.layout.dragZones[i]!, material, `DragZone${i}`, 1);
    }
  }

  private buildPadQuad(
    pad: BoostPad | DragZone,
    material: THREE.Material,
    name: string,
    renderOrder: number,
  ): void {
    const tanX = Math.sin(pad.heading);
    const tanZ = Math.cos(pad.heading);
    const rightX = -tanZ;
    const rightZ = tanX;
    const halfW = pad.radius * 0.95;
    const halfL = pad.radius * 1.25;
    // 支路整体压低 2 cm，加速带 / 减速带也跟着下沉。
    const y = pad.y + 0.075 + (pad.path === 'main' ? 0 : -0.02);

    const bx = pad.x - tanX * halfL;
    const bz = pad.z - tanZ * halfL;
    const fx = pad.x + tanX * halfL;
    const fz = pad.z + tanZ * halfL;

    const positions = new Float32Array([
      bx - rightX * halfW, y, bz - rightZ * halfW,
      bx + rightX * halfW, y, bz + rightZ * halfW,
      fx + rightX * halfW, y, fz + rightZ * halfW,
      fx - rightX * halfW, y, fz - rightZ * halfW,
    ]);
    const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    geometry.computeVertexNormals();

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.renderOrder = renderOrder;
    this.geometries.push(geometry);
    this.group.add(mesh);
  }

  /** 峡谷岩壁：沿主路两侧立起来的层状石墙，视觉上把这一段夹成峡谷。 */
  /**
   * 峡谷岩壁贴图：宽窄不一的砂岩层 + 竖向风化条纹 + 颗粒。
   * 关键点是「淡」——层理只是隐约的色带，太强就会像木纹或胶合板。
   */
  private createCanyonRockTexture(): THREE.CanvasTexture {
    const w = 256;
    const h = 512;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      // 底色接近白：真正的地层颜色由顶点色乘出来，贴图只负责细节。
      // 这里如果压得太暗，岩壁整体会比沙地黑一档（乘算会叠两次）。
      ctx.fillStyle = '#f4eee2';
      ctx.fillRect(0, 0, w, h);

      // 1) 沉积层：一层砂岩大约 0.3~1.2 m，明暗都很淡
      let y = 0;
      while (y < h) {
        const bandH = 12 + Math.random() * 40;
        const dark = Math.random() < 0.5;
        const v = dark ? 0 : 255;
        ctx.fillStyle = `rgba(${v}, ${v}, ${v}, ${(0.035 + Math.random() * 0.07).toFixed(3)})`;
        ctx.fillRect(0, y, w, bandH);
        // 层理面本身是一条细硬线，比整层色带更能读出「一层一层」
        ctx.fillStyle = dark ? 'rgba(60,45,30,0.16)' : 'rgba(255,252,240,0.18)';
        ctx.fillRect(0, y, w, 1.6);
        y += bandH + Math.random() * 7;
      }

      // 2) 竖向风化条纹：雨水冲刷的痕迹，用来打断纯横向的「木纹」感
      for (let i = 0; i < 54; i++) {
        const x = Math.random() * w;
        const y0 = Math.random() * h;
        const len = 50 + Math.random() * 300;
        const dark = Math.random() < 0.6;
        const v = dark ? 45 : 255;
        const alpha = (0.025 + Math.random() * 0.055).toFixed(3);
        const sw = 1 + Math.random() * 3.5;
        ctx.fillStyle = `rgba(${v}, ${v}, ${v}, ${alpha})`;
        // 上下各画一次，保证 wrap 后条纹跨过边界也连续
        for (const yy of [y0, y0 - h]) ctx.fillRect(x, yy, sw, len);
      }

      // 3) 颗粒
      for (let i = 0; i < 1400; i++) {
        const v = Math.random() < 0.5 ? 255 : 0;
        ctx.fillStyle = `rgba(${v}, ${v}, ${v}, ${(0.03 + Math.random() * 0.08).toFixed(3)})`;
        const s = 1 + Math.random() * 2.5;
        ctx.fillRect(Math.random() * w, Math.random() * h, s, s);
      }

      // 4) 细裂纹：竖向为主，像砂岩的干裂纹
      for (let i = 0; i < 12; i++) {
        let cx = Math.random() * w;
        let cy = Math.random() * h;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        for (let s = 0; s < 4; s++) {
          cx += (Math.random() - 0.5) * 12;
          cy += 14 + Math.random() * 30;
          ctx.lineTo(cx, cy);
        }
        ctx.strokeStyle = `rgba(52, 38, 24, ${(0.05 + Math.random() * 0.08).toFixed(3)})`;
        ctx.lineWidth = 0.8 + Math.random() * 0.8;
        ctx.stroke();
      }
    }

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.anisotropy = 4;
    texture.needsUpdate = true;
    this.textures.push(texture);
    return texture;
  }

  private buildCanyonWalls(): void {
    if (!this.def.canyonZones || this.def.canyonZones.length === 0) return;

    const rock = new THREE.Color(this.theme.rockColor);
    const strata = this.createCanyonRockTexture();

    // 墙脚碎石的矩阵先收集，最后一次性建 InstancedMesh
    const screeMatrices: THREE.Matrix4[] = [];
    const screeColors: THREE.Color[] = [];
    const screeRandom = mulberry32(0x9e3779b9);
    const screeColor = new THREE.Color();

    for (let z = 0; z < this.def.canyonZones.length; z++) {
      const zone = this.def.canyonZones[z]!;
      const n = this.main.count;
      const i0 = Math.round(zone.t0 * n);
      const i1 = Math.round(zone.t1 * n);
      const height = zone.height ?? 11;

      for (const side of [-1, 1] as const) {
        const count = i1 - i0 + 1;
        if (count < 2) continue;

        // 岩壁剖面：从墙脚一路升到顶棱，再向后铺出「台地 + 背坡」落地。
        // 只有内立面会是一张竖纸；加上台地和背坡，从路上看才像一整块岩体。
        // off = 相对路肩再向外的距离（m），y = 相对岩壁高度，s = 明度系数。
        const profile: Array<{ off: number; y: number; s: number }> = [
          { off: -0.5, y: -0.05, s: 0.5 },
          { off: 0, y: 0.06, s: 0.6 },
          { off: 0.22, y: 0.17, s: 0.68 },
          { off: 0.5, y: 0.3, s: 0.78 },
          { off: 0.8, y: 0.44, s: 0.88 },
          { off: 1.1, y: 0.58, s: 0.96 },
          { off: 1.38, y: 0.72, s: 1.03 },
          { off: 1.62, y: 0.86, s: 1.09 },
          { off: 1.85, y: 0.97, s: 1.13 },
          { off: 3.0, y: 1.0, s: 1.17 },
          { off: 5.8, y: 0.93, s: 1.05 },
          { off: 9.0, y: 0.7, s: 0.9 },
          { off: 12.4, y: 0.0, s: 0.62 },
        ];
        const rows = profile.length;
        // 顶棱之前的点属于内立面，之后的是台地和背坡
        const crestRow = 9;
        // 剖面弧长（用标称高度算），让贴图在顶面和背坡上不会被拉长
        const arc: number[] = [0];
        for (let r = 1; r < rows; r++) {
          const dx = profile[r]!.off - profile[r - 1]!.off;
          const dy = (profile[r]!.y - profile[r - 1]!.y) * 11;
          arc.push(arc[r - 1]! + Math.hypot(dx, dy));
        }

        const positions = new Float32Array(count * rows * 3);
        const colors = new Float32Array(count * rows * 3);
        const uvs = new Float32Array(count * rows * 2);
        const indices: number[] = [];
        // 支路穿过的位置必须留缺口：岩壁只沿主路生成，不知道支路的存在，
        // 会把峡谷险道的岔路口堵死（车却能从岩壁里穿过去）。
        const blocked = new Array<boolean>(count).fill(false);

        // 直角弯内侧：沿法线偏移会「折叠」到路面上（岩壁横切赛道）。
        // 把折进去的顶点沿最近中心线点的径向推回到应有的横向距离，
        // 岩壁就会绕着弯角包过去，而不是切进赛道。
        const clampOut = (
          cx: number,
          cz: number,
          minD: number,
          idx: number,
        ): [number, number] => {
          let best = Infinity;
          let bx = 0;
          let bz = 0;
          for (let j = -60; j <= 60; j++) {
            const q = this.main.points[((idx + j) % n + n) % n]!;
            const dx = cx - q.x;
            const dz = cz - q.z;
            const d = dx * dx + dz * dz;
            if (d < best) {
              best = d;
              bx = q.x;
              bz = q.z;
            }
          }
          const dist = Math.sqrt(best);
          if (dist >= minD || dist < 0.05) return [cx, cz];
          return [bx + ((cx - bx) / dist) * minD, bz + ((cz - bz) / dist) * minD];
        };

        // 到任意支路铺装边缘的净距（负数表示已经压进支路路面）
        const branchClearance = (px: number, pz: number): number => {
          let best = Infinity;
          for (const branch of this.branches) {
            const bi = branch.nearestIndex(px, pz);
            const bq = branch.points[bi]!;
            best = Math.min(best, Math.hypot(px - bq.x, pz - bq.z) - branch.halfWidthAt(bi));
          }
          return best;
        };
        // 背坡离支路铺装至少留 5 m：盖过支路路肩和路堤，岩壁才真正站在路边
        const APRON_BRANCH_MARGIN = 5.0;

        for (let k = 0; k < count; k++) {
          const i = (i0 + k) % n;
          const p = this.main.points[i]!;
          const tan = this.main.tangents[i]!;
          const hw = this.main.halfWidthAt(i) + 2.2;
          const nx = -tan.z * side;
          const nz = tan.x * side;
          // 支路可能从岩壁中段穿出去，所以内立面和岩壁中段都要查一遍
          blocked[k] =
            this.nearBranchArea(p.x + nx * (hw + 1.3), p.z + nz * (hw + 1.3), 4.5) ||
            this.nearBranchArea(p.x + nx * (hw + 5.5), p.z + nz * (hw + 5.5), 4.5);

          // 低频起伏 + 小噪声：像风化的峡谷边缘，而不是一排尖刺
          const wave =
            Math.sin(k * 0.11 + z * 1.7) * 0.1 + Math.sin(k * 0.37 + 2.1) * 0.035;
          const top = height * (0.9 + wave);
          // 横向起伏收小到 ±0.22 m：以前是 ±0.7 m，会把 Blender 岩壁模块
          // 从正面穿出来，露出一片浅色三角。细节现在由模块负责。
          const bulge = Math.sin(k * 0.07 + z * 2.3) * 0.22;
          // 同一层里也做一点明度抖动，避免整行一条死板的色带
          const segJitter = 0.96 + Math.sin(k * 0.53 + z) * 0.04;
          // 台地边缘参差不齐：越靠后的剖面点抖得越厉害
          const backJitter = 0.78 + 0.44 * (0.5 + 0.5 * Math.sin(k * 0.19 + z * 3.1));

          // 先把每行的横向偏移算出来：背坡有没有压到支路要整体判断
          const offs: number[] = new Array<number>(rows).fill(0);
          for (let r = 0; r < rows; r++) {
            const pr = profile[r]!;
            const depthScale = r >= crestRow ? backJitter : 1;
            // 内立面上做一点小台阶：砂岩被风化后一层凸一层凹，不要一条光滑斜面
            const ledge =
              r > 0 && r < crestRow
                ? Math.sin(k * 0.31 + r * 2.7) * 0.16 + Math.sin(k * 0.13 + r * 5.1) * 0.1
                : 0;
            offs[r] = hw + pr.off * depthScale + ledge + bulge * (1 - Math.min(1, pr.y) * 0.45);
          }
          // 峡谷险道和主路只隔 35 m 左右，背坡会直接铺到支路路面上：
          // 一旦越界就把顶棱之后的剖面收回来，形成贴着支路路肩的岩壁。
          let apronCap = Infinity;
          for (let r = crestRow; r < rows; r++) {
            const o = offs[r]!;
            if (branchClearance(p.x + nx * o, p.z + nz * o) >= APRON_BRANCH_MARGIN) continue;
            let cut = o;
            while (
              cut > offs[crestRow]! &&
              branchClearance(p.x + nx * cut, p.z + nz * cut) < APRON_BRANCH_MARGIN
            ) {
              cut -= 0.35;
            }
            apronCap = cut;
            break;
          }
          if (apronCap < Infinity) {
            for (let r = crestRow; r < rows; r++) offs[r] = Math.min(offs[r]!, apronCap);
          }

          // 层间凹槽 AO：只比较相邻两行的横向偏移（相对关系，不看绝对高度），
          // 所以台地收边、背坡被支路截断的位置不会跟着一起变暗。
          const grooveAO: number[] = new Array<number>(rows).fill(1);
          for (let r = 0; r < rows; r++) {
            if (r > 0) {
              // 这一层比下面那层明显内收：风化凹槽，按深度最多压暗 12%
              const recess = offs[r - 1]! - offs[r]!;
              if (recess > 0.1) grooveAO[r] = 1 - 0.12 * smoothstep(0.1, 0.45, recess);
            }
            // 挑檐下：上面一层明显外凸，这一行压在檐口的阴影里，再压 4%。
            // 台地顶面（r > crestRow）是朝天面，不受檐口影响，保持提亮。
            if (r < crestRow && offs[r + 1]! > offs[r]! + 0.1) {
              grooveAO[r] = grooveAO[r]! * 0.96;
            }
          }

          for (let r = 0; r < rows; r++) {
            const pr = profile[r]!;
            const base = (k * rows + r) * 3;
            const off = offs[r]!;
            // 内立面至少离路面边缘 1.2 m；背坡被支路截断时不能再被推回支路里
            const minD =
              r >= crestRow
                ? Math.min(hw + pr.off * backJitter + 0.4, off)
                : Math.max(this.main.halfWidthAt(i) + 1.2, hw + pr.off + 0.4);
            // 弯道内侧折进路面的顶点会被推回岩壁一侧
            const [wx, wz] = clampOut(p.x + nx * off, p.z + nz * off, minD, i);
            positions[base] = wx;
            positions[base + 1] = p.y - 0.35 + top * pr.y;
            positions[base + 2] = wz;

            // 烘焙进顶点色的静态光照（沿用线性空间：rock * shade），
            // 让岩壁有墙脚接触阴影、层间暗线、檐口阴影和受光的台地顶面。
            // 1) 墙脚与地面相接处逐渐展开
            const footAO = 0.72 + 0.28 * smoothstep(0, 0.35, pr.y);
            // 2) 顶棱阴影：棱线本身最暗，后一行稍浅；内立面整体比台地略暗
            const crestAO =
              r === crestRow
                ? 0.9
                : r === crestRow + 1
                  ? 0.94
                  : r < crestRow
                    ? 1 - 0.05 * (1 - pr.y)
                    : 1;
            // 3) 台地顶面按高度提亮，最多 8%（阳光打得到的地方）。
            // crestRow 是棱线本身，归顶棱阴影管；提亮只给棱线之后的朝天面，
            // 否则 0.90 的棱线阴影会被 1.08 抵消掉，顶棱下就看不到暗带了。
            const terraceAO = r > crestRow ? 1 + 0.08 * smoothstep(0.7, 1.0, pr.y) : 1;
            // 4) 竖向水痕/污渍：k、r 的确定性低频条纹，不用随机数
            const streak = 1 + 0.04 * Math.sin(k * 0.37 + r * 1.9) * Math.sin(k * 0.11 + 1.3);
            // 5) 每列整体明度低频抖动（叠加在 segJitter 的 ±4% 之上）
            const colJitter = 1 + 0.03 * Math.sin(k * 0.043 + z * 1.9 + side * 0.7);
            let light = footAO * grooveAO[r]! * crestAO * terraceAO * streak * colJitter;
            // 压暗有底线（别把墙脚压成黑块），提亮封顶（别爆白）
            light = Math.min(1.06, Math.max(0.55, light));

            const shade = pr.s * segJitter * light;
            colors[base] = Math.min(1, rock.r * shade);
            colors[base + 1] = Math.min(1, rock.g * shade);
            colors[base + 2] = Math.min(1, rock.b * shade);

            const uvBase = (k * rows + r) * 2;
            uvs[uvBase] = k * (this.main.spacing / 9);
            uvs[uvBase + 1] = arc[r]! / 9;
          }
        }

        // 自检：直角弯内侧相邻两列可能折叠到一起，横向距离过近就断开，
        // 宁可留缺口也不要让两张岩壁互相穿插。
        for (let k = 0; k < count - 1; k++) {
          if (blocked[k] && blocked[k + 1]) continue;
          let minGap = Infinity;
          for (const r of [0, crestRow]) {
            const a = (k * rows + r) * 3;
            const b = ((k + 1) * rows + r) * 3;
            minGap = Math.min(
              minGap,
              Math.hypot(positions[a]! - positions[b]!, positions[a + 2]! - positions[b + 2]!),
            );
          }
          if (minGap < 0.35) blocked[k + 1] = true;
        }
        // 两个缺口之间只隔几列会留下薄片，直接并成一个干净的大缺口
        let lastBlocked = -1;
        for (let k = 0; k < count; k++) {
          if (!blocked[k]) continue;
          if (lastBlocked >= 0 && k - lastBlocked - 1 <= 8) {
            for (let j = lastBlocked + 1; j < k; j++) blocked[j] = true;
          }
          lastBlocked = k;
        }

        // 缺口两端把岩壁逐渐降下去，避免留下刀片状的断口。
        for (let k = 0; k < count; k++) {
          let gapDist = Infinity;
          for (let j = 0; j < count; j++) {
            if (blocked[j]) gapDist = Math.min(gapDist, Math.abs(j - k));
          }
          if (!Number.isFinite(gapDist) || gapDist > 8) continue;
          const f = smoothstep(0, 8, gapDist);
          const baseY = this.main.points[(i0 + k) % n]!.y - 0.35;
          for (let r = 1; r < rows; r++) {
            const yi = (k * rows + r) * 3 + 1;
            positions[yi] = baseY + (positions[yi]! - baseY) * f;
          }
        }

        // 区段首尾同样收进地面：否则岩壁从中间「被刀切开」，断口是一面竖墙
        for (let k = 0; k < count; k++) {
          const edge = Math.min(k, count - 1 - k);
          if (edge >= 7) continue;
          const f = smoothstep(0, 7, edge);
          const baseY = this.main.points[(i0 + k) % n]!.y - 0.35;
          for (let r = 1; r < rows; r++) {
            const yi = (k * rows + r) * 3 + 1;
            positions[yi] = baseY + (positions[yi]! - baseY) * f;
          }
        }

        for (let k = 0; k < count - 1; k++) {
          if (blocked[k] || blocked[k + 1]) continue;
          for (let r = 0; r < rows - 1; r++) {
            const a = k * rows + r;
            const b = a + 1;
            const c = (k + 1) * rows + r;
            const d = c + 1;
            if (side > 0) indices.push(a, b, c, b, d, c);
            else indices.push(a, c, b, b, c, d);
          }
        }

        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
        geometry.setIndex(indices);
        geometry.computeVertexNormals();

        const material = new THREE.MeshStandardMaterial({
          map: strata,
          vertexColors: true,
          roughness: 1,
          metalness: 0,
          side: THREE.DoubleSide,
          flatShading: true,
        });

        const mesh = new THREE.Mesh(geometry, material);
        mesh.name = `CanyonWall${z}${side < 0 ? 'L' : 'R'}`;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        this.geometries.push(geometry);
        this.materials.push(material);
        this.group.add(mesh);

        // ---- 墙脚碎石：每 3~5 米一块，半埋进地面，把岩壁和沙地接起来 ----
        const step = Math.max(1, Math.round(3.6 / Math.max(0.5, this.main.spacing)));
        for (let k = 0; k < count; k += step) {
          if (blocked[k]) continue;
          const i = (i0 + k) % n;
          const p = this.main.points[i]!;
          const tan = this.main.tangents[i]!;
          const hw = this.main.halfWidthAt(i) + 2.2;
          const nx = -tan.z * side;
          const nz = tan.x * side;
          const size = 0.4 + screeRandom() * 0.75;
          // 这块碎石的最大水平半径：x 缩放 size，z 最多 size*1.2
          const rockRadius = size * 1.2;
          // 中心至少再让出自身半径，石头的边缘不会压到路面或护栏
          const off = hw + 0.2 + rockRadius + screeRandom() * 0.8;
          const x = p.x + nx * off;
          const zz = p.z + nz * off;
          // 支路铺装 + 石头半径 + 路肩余量
          if (this.nearBranchArea(x, zz, rockRadius + 1.5)) continue;

          const m = new THREE.Matrix4();
          const q = new THREE.Quaternion().setFromAxisAngle(
            new THREE.Vector3(0, 1, 0),
            screeRandom() * Math.PI * 2,
          );
          m.compose(
            new THREE.Vector3(x, p.y - 0.35 + size * 0.26, zz),
            q,
            new THREE.Vector3(size, size * (0.5 + screeRandom() * 0.3), size * (0.8 + screeRandom() * 0.4)),
          );
          screeMatrices.push(m);
          // 山脚碎石整体再压暗 6%，贴在墙脚的接触阴影里更自然
          screeColor.copy(rock).multiplyScalar((0.82 + screeRandom() * 0.16) * 0.94);
          screeColors.push(screeColor.clone());
        }
      }
    }

    // 碎石合并成一个 InstancedMesh
    if (screeMatrices.length > 0) {
      const geo = new THREE.DodecahedronGeometry(1, 0);
      const mat = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: 1,
        metalness: 0,
        flatShading: true,
      });
      const scree = new THREE.InstancedMesh(geo, mat, screeMatrices.length);
      scree.name = 'CanyonScree';
      scree.castShadow = true;
      scree.receiveShadow = true;
      for (let i = 0; i < screeMatrices.length; i++) {
        scree.setMatrixAt(i, screeMatrices[i]!);
        scree.setColorAt(i, screeColors[i]!);
      }
      scree.instanceMatrix.needsUpdate = true;
      if (scree.instanceColor) scree.instanceColor.needsUpdate = true;
      this.geometries.push(geo);
      this.materials.push(mat);
      this.group.add(scree);
    }
  }

  /** 高架桥：在抬高的路段下面加桥墩和横梁。 */
  private buildBridgeSupports(): void {
    if (!this.def.bridgeZones || this.def.bridgeZones.length === 0) return;

    const concrete = new THREE.MeshStandardMaterial({
      color: 0x8f877c,
      roughness: 0.9,
      metalness: 0,
    });
    this.materials.push(concrete);

    const pillarGeo = new THREE.BoxGeometry(1.8, 1, 1.8);
    const beamGeo = new THREE.BoxGeometry(1, 0.55, 1.1);
    this.geometries.push(pillarGeo, beamGeo);

    const n = this.main.count;
    for (const zone of this.def.bridgeZones) {
      const i0 = Math.round(zone.t0 * n);
      const i1 = Math.round(zone.t1 * n);
      const step = Math.max(8, Math.round(24 / this.main.spacing));
      for (let i = i0; i <= i1; i += step) {
        const idx = ((i % n) + n) % n;
        const p = this.main.points[idx]!;
        if (p.y < 1.4) continue;
        const tan = this.main.tangents[idx]!;
        const nx = -tan.z;
        const nz = tan.x;
        const hw = this.main.halfWidthAt(idx) + 0.9;
        const h = p.y - 0.15;
        for (const side of [-1, 1] as const) {
          const px = p.x + nx * hw * side;
          const pz = p.z + nz * hw * side;
          // 桥墩正好落在支路出口上时直接不生成，否则会挡住岔路。
          if (this.nearBranchArea(px, pz, 2.5)) continue;
          const pillar = new THREE.Mesh(pillarGeo, concrete);
          pillar.name = 'BridgePillar';
          pillar.position.set(px, h * 0.5, pz);
          pillar.scale.y = Math.max(0.2, h);
          pillar.castShadow = true;
          pillar.receiveShadow = true;
          this.group.add(pillar);
        }
        const beam = new THREE.Mesh(beamGeo, concrete);
        beam.name = 'BridgeBeam';
        // 横梁必须在路面以下，否则会从沥青里冒出来，像一道减速带
        beam.position.set(p.x, p.y - 0.55, p.z);
        beam.rotation.y = Math.atan2(tan.x, tan.z);
        beam.scale.x = hw * 2 + 0.8;
        beam.scale.y = 1.4;
        beam.castShadow = true;
        this.group.add(beam);
      }
    }
  }
}
