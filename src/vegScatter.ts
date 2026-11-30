import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Track } from './track';
import type { TrackTheme } from './trackDefs';

export interface VegScatter {
  group: THREE.Group;
  dispose(): void;
}

/** 一份共享的几何体 + 材质（来自 GLB，同种模型的所有实例共用）。 */
interface VegAsset {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
}

/** 一个待写入 InstancedMesh 的实例。 */
interface InstanceSpec {
  matrix: THREE.Matrix4;
  /** 明度抖动系数：只做接近白色的乘法，不会给烘焙好的颜色二次染色。 */
  shade: number;
}

/** 沙漠巨石落位（碎石堆要贴着巨石摆）。 */
interface BoulderSpot {
  x: number;
  z: number;
  /** 巨石自身的水平半径（米） */
  radius: number;
}

interface Bounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

const PINE_NAMES = ['pine_a', 'pine_b', 'pine_c'] as const;
const BUSH_NAMES = ['bush_a', 'bush_b'] as const;
const BOULDER_NAMES = ['boulder_a', 'boulder_b', 'boulder_c'] as const;
const PEBBLES_NAME = 'pebbles_a';

/** 空间分块格子边长（米）：每块只覆盖一小片，视锥裁剪才有意义。 */
const CHUNK_SIZE = 140;

/** 灌木丛数量，bush_a / bush_b 各占一半。 */
const BUSH_COUNT = 160;
/** 碎石堆数量。 */
const PEBBLE_COUNT = 45;
/** 贴近路肩的巨石数量：沙漠段远景太散，路边需要一圈近景石群。 */
const ROADSIDE_BOULDER_COUNT = 84;
/** 新巨石模型的标称水平半径（米），用来把旧的十二面体缩放换算过来。 */
const BOULDER_RADIUS = 1.6;

/**
 * 沙漠远景填充：buildDesert 的细节只铺到路肩外 27 m 左右，再往外就是整片光板沙地。
 * 下面这组常量只在 scenery === 'desert' 的填充 pass 里用，方便单独调密度。
 */
/** 到主路中心线的横向带（米）：从 18 m 起，避开已有灌木的 3~16 m 路肩带。 */
const DESERT_FILL_INNER = 18;
const DESERT_FILL_OUTER = 150;
/** 灌木 / 碎石堆 / 巨石数量（远景远多于近景，否则密度不够看起来仍是光板）。 */
const DESERT_FILL_BUSH_COUNT = 260;
const DESERT_FILL_PEBBLE_COUNT = 160;
const DESERT_FILL_BOULDER_COUNT = 70;
/** 相对 GLB 原尺寸的缩放区间。 */
const DESERT_FILL_BUSH_SCALE: readonly [number, number] = [0.6, 1.4];
const DESERT_FILL_PEBBLE_SCALE: readonly [number, number] = [0.7, 1.6];
const DESERT_FILL_BOULDER_SCALE: readonly [number, number] = [1.0, 3.2];
/** 碎石成堆：每堆颗数与堆内间距（米），模拟戈壁上的碎石带。 */
const DESERT_FILL_PEBBLE_CLUSTER: readonly [number, number] = [1, 3];
const DESERT_FILL_PEBBLE_GAP: readonly [number, number] = [0.5, 1.5];
/** 避让：隧道山体半径、支路口余量、巨石到路肩的额外净距。 */
const DESERT_FILL_TUNNEL_CLEARANCE = 34;
const DESERT_FILL_BRANCH_MARGIN = 8;
const DESERT_FILL_BOULDER_EDGE_GAP = 6;
/** 灌木 / 碎石到路面边缘的最小净距（叠在自身半径之上）。 */
const DESERT_FILL_ROAD_GAP = 2.5;
/** 单个实例的采样重试上限：被弯道 / 支路 / 隧道连续判废时放弃这一株。 */
const DESERT_FILL_ATTEMPTS = 80;

/** 固定种子的 PRNG（mulberry32），保证每次加载摆位完全一致。 */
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

/** 在 [min, max] 区间里取随机值，配合上面的常量成对调整。 */
function randRange(rand: () => number, range: readonly [number, number]): number {
  return range[0]! + rand() * (range[1]! - range[0]!);
}

/**
 * 与 scenery.ts 的 trackBounds 保持一致：主环 + 支路的点集包围盒。
 * 只用来复现同一批 spots，不参与其他布局。
 */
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
  return { minX, maxX, minZ, maxZ };
}

// ---------------------------------------------------------------------------
// 模型加载：按「目录 + 文件名集合」缓存，整个页面每种集合只加载一次。
// 单个模型失败返回 null，不抛错；调用方据此决定是否保留程序化兜底。
// ---------------------------------------------------------------------------
function loadOne(url: string): Promise<VegAsset | null> {
  return new Promise((resolve) => {
    new GLTFLoader().load(
      url,
      (gltf) => {
        // 每个模型只有一个网格；万一 Blender 侧拆成了多个，取顶点最多的那块
        const meshes: THREE.Mesh[] = [];
        gltf.scene.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (mesh.isMesh) meshes.push(mesh);
        });
        if (meshes.length === 0) {
          resolve(null);
          return;
        }

        let best = meshes[0]!;
        let bestVerts = -1;
        for (const mesh of meshes) {
          const verts = mesh.geometry.getAttribute('position')?.count ?? 0;
          if (verts > bestVerts) {
            bestVerts = verts;
            best = mesh;
          }
        }

        const geometry = best.geometry;
        const material = Array.isArray(best.material) ? best.material[0]! : best.material;

        // COLOR_0 顶点色：GLTFLoader 一般会自动打开，这里再确认一次
        if (geometry.hasAttribute('color')) material.vertexColors = true;
        if (material instanceof THREE.MeshStandardMaterial) {
          material.roughness = 0.95;
          material.metalness = 0;
        }
        material.side = THREE.FrontSide;
        material.needsUpdate = true;

        resolve({ geometry, material });
      },
      undefined,
      (err) => {
        console.warn('[vegScatter] 模型加载失败', url, err);
        resolve(null);
      },
    );
  });
}

const assetSetCache = new Map<string, Promise<VegAsset[] | null>>();

function loadAssetSet(dir: string, names: readonly string[]): Promise<VegAsset[] | null> {
  const key = `${dir}/${names.join(',')}`;
  const cached = assetSetCache.get(key);
  if (cached) return cached;

  const promise = Promise.all(
    names.map((name) => loadOne(`${import.meta.env.BASE_URL}models/${dir}/${name}.glb`)),
  )
    .then((list) => {
      if (list.some((asset) => asset === null)) {
        const missing = names.filter((_, i) => !list[i]);
        console.warn('[vegScatter] 模型加载失败', dir, missing);
        return null;
      }
      return list as VegAsset[];
    })
    .catch((err) => {
      console.warn('[vegScatter] 模型加载失败', dir, names, err);
      return null;
    });

  assetSetCache.set(key, promise);
  return promise;
}

// ---------------------------------------------------------------------------
// 实例摆放
// ---------------------------------------------------------------------------

/**
 * 复现 scenery.ts 里的 spots 生成：同一随机种子、同一范围、同一避让条件。
 * 这样新松树会正好替换掉旧树的位置，兜底 mesh 隐藏时不会出现整片空缺。
 */
function collectSpots(
  track: Track,
  theme: TrackTheme,
): Array<{ x: number; z: number; s: number; r: number }> {
  const bounds = trackBounds(track);
  const random = mulberry32(theme.scenery === 'desert' ? 20261128 : 20261126);
  const spots: Array<{ x: number; z: number; s: number; r: number }> = [];
  for (let i = 0; i < theme.treeCount; i++) {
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
  return spots;
}

/** 按水平网格把实例分桶：key 是格子坐标，value 是落在该格子的实例。 */
function pushChunk(
  chunks: Map<string, InstanceSpec[]>,
  matrix: THREE.Matrix4,
  shade: number,
): void {
  const cx = Math.floor(matrix.elements[12]! / CHUNK_SIZE);
  const cz = Math.floor(matrix.elements[14]! / CHUNK_SIZE);
  const key = `${cx}:${cz}`;
  let bucket = chunks.get(key);
  if (!bucket) {
    bucket = [];
    chunks.set(key, bucket);
  }
  bucket.push({ matrix: matrix.clone(), shade });
}

/**
 * 给一个 (变体, 格子) 建 InstancedMesh。
 * 每块只覆盖 140 m 见方，所以保留视锥裁剪；包围球必须显式算，
 * 否则 three 只会按几何体原点附近估一个球，远处实例会被整块裁掉。
 */
function buildChunkMeshes(
  group: THREE.Group,
  meshes: THREE.InstancedMesh[],
  asset: VegAsset,
  name: string,
  chunks: Map<string, InstanceSpec[]>,
): void {
  const color = new THREE.Color();
  for (const [key, specs] of chunks) {
    if (specs.length === 0) continue;

    const mesh = new THREE.InstancedMesh(asset.geometry, asset.material, specs.length);
    mesh.name = `${name}-${key}`;
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]!;
      mesh.setMatrixAt(i, spec.matrix);
      color.setScalar(spec.shade);
      mesh.setColorAt(i, color);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    // 分块后可以正常吃视锥裁剪；包围球要把实例矩阵算进去
    mesh.frustumCulled = true;
    mesh.computeBoundingSphere();

    group.add(mesh);
    meshes.push(mesh);
  }
}

/** 单块 InstancedMesh（数量少、体积小的灌木 / 碎石用）。 */
function buildSingleMesh(
  group: THREE.Group,
  meshes: THREE.InstancedMesh[],
  asset: VegAsset,
  name: string,
  specs: InstanceSpec[],
): void {
  if (specs.length === 0) return;

  const mesh = new THREE.InstancedMesh(asset.geometry, asset.material, specs.length);
  mesh.name = name;
  const color = new THREE.Color();
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]!;
    mesh.setMatrixAt(i, spec.matrix);
    color.setScalar(spec.shade);
    mesh.setColorAt(i, color);
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.frustumCulled = true;
  mesh.computeBoundingSphere();

  group.add(mesh);
  meshes.push(mesh);
}

function buildForest(
  group: THREE.Group,
  meshes: THREE.InstancedMesh[],
  track: Track,
  theme: TrackTheme,
  pines: VegAsset[],
  bushes: VegAsset[] | null,
): void {
  const spots = collectSpots(track, theme);
  const rand = mulberry32(0x3f6a91);

  const quaternion = new THREE.Quaternion();
  const position = new THREE.Vector3();
  const scale = new THREE.Vector3();
  const matrix = new THREE.Matrix4();
  const upAxis = new THREE.Vector3(0, 1, 0);

  // 每种松树一棵「格子 -> 实例」表；按 i % 3 均匀分配
  const chunks: Array<Map<string, InstanceSpec[]>> = pines.map(() => new Map());

  for (let i = 0; i < spots.length; i++) {
    const spot = spots[i]!;
    // 尺寸抖动沿用原来的程序化树：高度比宽度抖得更狠
    const w = 0.85 + rand() * 0.3;
    const h = 0.85 + rand() * 0.4;
    quaternion.setFromAxisAngle(upAxis, spot.r);
    scale.set(spot.s * w, spot.s * h, spot.s * w);
    // 模型原点在底部中心，直接放在 y = 0
    position.set(spot.x, 0, spot.z);
    matrix.compose(position, quaternion, scale);

    // 只做接近白色的明度抖动：GLB 已经烘焙好绿色，不能再乘主题树冠色
    pushChunk(chunks[i % pines.length]!, matrix, 0.9 + rand() * 0.18);
  }

  for (let v = 0; v < pines.length; v++) {
    buildChunkMeshes(group, meshes, pines[v]!, PINE_NAMES[v], chunks[v]!);
  }

  if (!bushes || bushes.length === 0) return;

  // 灌木：路肩外 3~16 m 的环带，沿主路采样再向外偏移，保证落在环带附近
  const bushRand = mulberry32(0x51c3a7);
  const bushChunks: Array<Map<string, InstanceSpec[]>> = bushes.map(() => new Map());
  const main = track.main;
  const n = main.count;

  for (let i = 0; i < BUSH_COUNT; i++) {
    for (let attempt = 0; attempt < 80; attempt++) {
      const index = Math.floor(bushRand() * n);
      const p = main.points[index]!;
      const tan = main.tangents[index]!;
      const side = bushRand() < 0.5 ? -1 : 1;
      const off = track.halfWidth + 3 + bushRand() * 13;
      const x = p.x - tan.z * side * off;
      const z = p.z + tan.x * side * off;

      if (track.distanceToTunnel(x, z) < 25) continue;
      if (track.isNearBranch(x, z, 6)) continue;
      // 曲线内侧 / 支路附近可能已经跑到别的路旁，用真实最近距离再确认一次
      const d = track.distanceToCenterline(x, z);
      if (d < track.halfWidth + 3 || d > track.halfWidth + 16) continue;

      const s = 0.7 + bushRand() * 0.7;
      quaternion.setFromAxisAngle(upAxis, bushRand() * Math.PI * 2);
      scale.set(s, s, s);
      position.set(x, 0, z);
      matrix.compose(position, quaternion, scale);
      // 灌木同样按格子分块：160 丛如果合成一个 mesh，
      // 包围球会覆盖整条赛道，背面和远处的灌木永远参与绘制。
      pushChunk(bushChunks[i % bushes.length]!, matrix, 0.9 + bushRand() * 0.18);
      break;
    }
  }

  for (let v = 0; v < bushes.length; v++) {
    buildChunkMeshes(group, meshes, bushes[v]!, BUSH_NAMES[v], bushChunks[v]!);
  }
}

/**
 * 到最近一条路（主路 + 支路）路面边缘的净距：主路和支路半宽不同，
 * 所以按每条路自己的半宽逐点算，不能直接用 track.halfWidth。
 */
function roadEdgeClearance(track: Track, x: number, z: number): number {
  let best = Infinity;
  for (const path of track.paths) {
    const i = path.nearestIndex(x, z);
    const p = path.points[i]!;
    best = Math.min(best, Math.hypot(x - p.x, z - p.z) - path.halfWidthAt(i));
  }
  return best;
}

function buildDesert(
  group: THREE.Group,
  meshes: THREE.InstancedMesh[],
  track: Track,
  theme: TrackTheme,
  boulders: VegAsset[],
  pebbles: VegAsset | null,
): void {
  const bounds = trackBounds(track);
  const rand = mulberry32(0x6b2d17);

  const quaternion = new THREE.Quaternion();
  const position = new THREE.Vector3();
  const scale = new THREE.Vector3();
  const matrix = new THREE.Matrix4();
  const upAxis = new THREE.Vector3(0, 1, 0);

  const rockCount = Math.max(20, Math.round(theme.treeCount * 0.45));
  const chunks: Array<Map<string, InstanceSpec[]>> = boulders.map(() => new Map());
  const spots: BoulderSpot[] = [];

  for (let i = 0; i < rockCount; i++) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const x = bounds.minX - 120 + rand() * (bounds.maxX - bounds.minX + 240);
      const z = bounds.minZ - 120 + rand() * (bounds.maxZ - bounds.minZ + 240);
      // 旧代码的 s 是「半径 1 的十二面体 × s」；新模型标称半径 1.6 m，
      // 水平缩放除以 1.6 后占地半径仍是 s，纵向再压扁一点。
      const s = 1.6 + rand() * 5.5;
      const hs = s / BOULDER_RADIUS;
      const sy = hs * (0.55 + rand() * 0.4);
      const rockRadius = BOULDER_RADIUS * hs;
      // 按自身半径 + 路肩余量避让，石头边缘不会压到路面
      if (roadEdgeClearance(track, x, z) < rockRadius + 3.0) continue;
      if (track.distanceToTunnel(x, z) < 30) continue;

      quaternion.setFromAxisAngle(upAxis, rand() * Math.PI * 2);
      scale.set(hs, sy, hs);
      position.set(x, 0, z);
      matrix.compose(position, quaternion, scale);
      pushChunk(chunks[i % boulders.length]!, matrix, 0.9 + rand() * 0.18);
      spots.push({ x, z, radius: rockRadius });
      break;
    }
  }

  // 路肩巨石带：原来只在赛道外一大圈随机散布，起点附近最近的一块也在 55 m 外，
  // 沙漠看起来像一块空沙地。沿主路两侧 5~27 m 再补一圈近景石群。
  const sideRand = mulberry32(0x71b4ce);
  const main = track.main;
  const n = main.count;
  for (let i = 0; i < ROADSIDE_BOULDER_COUNT; i++) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const index = Math.floor(sideRand() * n);
      const p = main.points[index]!;
      const tan = main.tangents[index]!;
      const side = sideRand() < 0.5 ? -1 : 1;
      const off = track.halfWidth + 5 + sideRand() * 22;
      const x = p.x - tan.z * side * off;
      const z = p.z + tan.x * side * off;
      const s = 1.3 + sideRand() * 2.8;
      const hs = s / BOULDER_RADIUS;
      if (roadEdgeClearance(track, x, z) < s + 1.2) continue;
      if (track.distanceToTunnel(x, z) < 26) continue;
      // 支路出口不能摆石头，否则会堵住岔路
      if (track.isNearBranch(x, z, 8)) continue;

      const sy = hs * (0.55 + sideRand() * 0.4);
      quaternion.setFromAxisAngle(upAxis, sideRand() * Math.PI * 2);
      scale.set(hs, sy, hs);
      position.set(x, 0, z);
      matrix.compose(position, quaternion, scale);
      pushChunk(chunks[i % boulders.length]!, matrix, 0.9 + sideRand() * 0.18);
      spots.push({ x, z, radius: BOULDER_RADIUS * hs });
      break;
    }
  }

  for (let v = 0; v < boulders.length; v++) {
    buildChunkMeshes(group, meshes, boulders[v]!, BOULDER_NAMES[v], chunks[v]!);
  }

  if (!pebbles) return;

  // 碎石堆：贴着离路较近的巨石摆，保持在路外 4~20 m
  const pebbleRand = mulberry32(0x2d9f43);
  const bases = spots.filter((spot) => roadEdgeClearance(track, spot.x, spot.z) <= 18);
  const specs: InstanceSpec[] = [];

  for (let i = 0; i < PEBBLE_COUNT; i++) {
    for (let attempt = 0; attempt < 120; attempt++) {
      let x: number;
      let z: number;
      if (bases.length > 0) {
        const base = bases[Math.floor(pebbleRand() * bases.length)]!;
        const angle = pebbleRand() * Math.PI * 2;
        const r = base.radius + 0.8 + pebbleRand() * 3.5;
        x = base.x + Math.cos(angle) * r;
        z = base.z + Math.sin(angle) * r;
      } else {
        // 没有近路巨石时退回主路环带取样，保证碎石堆仍然出现
        const index = Math.floor(pebbleRand() * track.main.count);
        const p = track.main.points[index]!;
        const tan = track.main.tangents[index]!;
        const side = pebbleRand() < 0.5 ? -1 : 1;
        const off = track.halfWidth + 4 + pebbleRand() * 16;
        x = p.x - tan.z * side * off;
        z = p.z + tan.x * side * off;
      }

      const clearance = roadEdgeClearance(track, x, z);
      if (clearance < 4 || clearance > 20) continue;
      if (track.distanceToTunnel(x, z) < 30) continue;

      const s = 0.5 + pebbleRand() * 0.7;
      quaternion.setFromAxisAngle(upAxis, pebbleRand() * Math.PI * 2);
      scale.set(s, s, s);
      position.set(x, 0, z);
      matrix.compose(position, quaternion, scale);
      specs.push({ matrix: matrix.clone(), shade: 0.9 + pebbleRand() * 0.18 });
      break;
    }
  }

  buildSingleMesh(group, meshes, pebbles, PEBBLES_NAME, specs);
}

/**
 * 沙漠远景填充：buildDesert 把细节都堆在路肩附近（5~27 m），再远只剩 20 块随机巨石，
 * 于是起跑直道两侧到天边是一整片纯色沙地。这里在 18~150 m 的带里补三层：
 * 灌木给地表一点起伏，碎石带把大片沙地切碎，巨石提供远处剪影。
 * 全部按格子分块，远景块才能被视锥裁掉。
 */
function buildDesertFill(
  group: THREE.Group,
  meshes: THREE.InstancedMesh[],
  track: Track,
  boulders: VegAsset[],
  pebbles: VegAsset | null,
  bushes: VegAsset[] | null,
): void {
  const rand = mulberry32(0x8e3b57);
  const main = track.main;
  const n = main.count;

  const quaternion = new THREE.Quaternion();
  const position = new THREE.Vector3();
  const scale = new THREE.Vector3();
  const matrix = new THREE.Matrix4();
  const upAxis = new THREE.Vector3(0, 1, 0);

  /**
   * 取一个落在主路两侧远带的候选点。做法和 buildForest 的灌木一致：
   * 随机取采样点 + 法线偏移，再用真实最近距离复核——弯道内侧的法线会互相穿插，
   * 只按偏移公式取点会堆到路面上。支路和隧道附近也在这里一并剔掉。
   * radius / edgeGap 用来保证物体边缘离路面足够远（大石头不能只按中心点避让）。
   */
  const pickFar = (radius: number, edgeGap: number): { x: number; z: number } | null => {
    const index = Math.floor(rand() * n);
    const p = main.points[index]!;
    const tan = main.tangents[index]!;
    const side = rand() < 0.5 ? -1 : 1;
    const off = DESERT_FILL_INNER + rand() * (DESERT_FILL_OUTER - DESERT_FILL_INNER);
    const x = p.x - tan.z * side * off;
    const z = p.z + tan.x * side * off;

    if (track.distanceToTunnel(x, z) < DESERT_FILL_TUNNEL_CLEARANCE) return null;
    // 支路口附近不摆东西，否则会像把岔路堵住
    if (track.isNearBranch(x, z, DESERT_FILL_BRANCH_MARGIN)) return null;
    // 到任意一条路的真实最近距离：内侧可能已经压到别的路段，外侧也可能飞出带外
    const d = track.distanceToCenterline(x, z);
    if (d < DESERT_FILL_INNER || d > DESERT_FILL_OUTER) return null;
    if (roadEdgeClearance(track, x, z) < radius + edgeGap) return null;
    return { x, z };
  };

  // 灌木：远景最密的一层。明度抖动和 buildDesert 一样只做接近白色的乘法，
  // 免得远处出现一块块比沙地更亮的色斑。
  if (bushes && bushes.length > 0) {
    const bushChunks: Array<Map<string, InstanceSpec[]>> = bushes.map(() => new Map());
    for (let i = 0; i < DESERT_FILL_BUSH_COUNT; i++) {
      for (let attempt = 0; attempt < DESERT_FILL_ATTEMPTS; attempt++) {
        const s = randRange(rand, DESERT_FILL_BUSH_SCALE);
        const spot = pickFar(s, DESERT_FILL_ROAD_GAP);
        if (!spot) continue;

        quaternion.setFromAxisAngle(upAxis, rand() * Math.PI * 2);
        scale.set(s, s, s);
        position.set(spot.x, 0, spot.z);
        matrix.compose(position, quaternion, scale);
        pushChunk(bushChunks[i % bushes.length]!, matrix, 0.88 + rand() * 0.2);
        break;
      }
    }
    for (let v = 0; v < bushes.length; v++) {
      buildChunkMeshes(group, meshes, bushes[v]!, BUSH_NAMES[v], bushChunks[v]!);
    }
  }

  // 碎石堆：先定堆心，再在 0.5~1.5 m 内撒 1~3 颗。堆心按「最大碎石 + 最大间距」
  // 留净距，整堆一起满足路肩避让，不用逐颗再算一遍。
  if (pebbles) {
    const pebbleChunks = new Map<string, InstanceSpec[]>();
    const clusterRadius =
      Math.max(DESERT_FILL_PEBBLE_SCALE[0]!, DESERT_FILL_PEBBLE_SCALE[1]!) +
      DESERT_FILL_PEBBLE_GAP[1]!;

    for (let i = 0; i < DESERT_FILL_PEBBLE_COUNT; i++) {
      for (let attempt = 0; attempt < DESERT_FILL_ATTEMPTS; attempt++) {
        const spot = pickFar(clusterRadius, DESERT_FILL_ROAD_GAP);
        if (!spot) continue;

        const count = Math.round(randRange(rand, DESERT_FILL_PEBBLE_CLUSTER));
        for (let k = 0; k < count; k++) {
          const angle = rand() * Math.PI * 2;
          const r = randRange(rand, DESERT_FILL_PEBBLE_GAP);
          const s = randRange(rand, DESERT_FILL_PEBBLE_SCALE);
          quaternion.setFromAxisAngle(upAxis, rand() * Math.PI * 2);
          scale.set(s, s, s);
          position.set(spot.x + Math.cos(angle) * r, 0, spot.z + Math.sin(angle) * r);
          matrix.compose(position, quaternion, scale);
          pushChunk(pebbleChunks, matrix, 0.88 + rand() * 0.2);
        }
        break;
      }
    }

    buildChunkMeshes(group, meshes, pebbles, PEBBLES_NAME, pebbleChunks);
  }

  // 巨石：远景里唯一的立体剪影，比灌木退得更远（边缘离路肩 6 m），
  // 隧道 34 m 内不放，免得从山体里长出来。
  const boulderChunks: Array<Map<string, InstanceSpec[]>> = boulders.map(() => new Map());
  for (let i = 0; i < DESERT_FILL_BOULDER_COUNT; i++) {
    for (let attempt = 0; attempt < DESERT_FILL_ATTEMPTS; attempt++) {
      const s = randRange(rand, DESERT_FILL_BOULDER_SCALE);
      // s 是模型缩放，占地半径要把标称半径乘回去
      const radius = BOULDER_RADIUS * s;
      const spot = pickFar(radius, DESERT_FILL_BOULDER_EDGE_GAP);
      if (!spot) continue;

      const sy = s * (0.55 + rand() * 0.4);
      quaternion.setFromAxisAngle(upAxis, rand() * Math.PI * 2);
      scale.set(s, sy, s);
      position.set(spot.x, 0, spot.z);
      matrix.compose(position, quaternion, scale);
      pushChunk(boulderChunks[i % boulders.length]!, matrix, 0.9 + rand() * 0.18);
      break;
    }
  }
  for (let v = 0; v < boulders.length; v++) {
    buildChunkMeshes(group, meshes, boulders[v]!, BOULDER_NAMES[v], boulderChunks[v]!);
  }
}

/**
 * 同步返回空 group，GLB 到达并摆好后才往 group 里加 InstancedMesh，
 * 然后回调 onReady() 让 scenery 隐藏程序化兜底。
 * 加载失败时保持空 group、不回调，旧的程序化资产继续兜底。
 */
export function buildVegScatter(
  track: Track,
  theme: TrackTheme,
  onReady: () => void,
): VegScatter {
  const group = new THREE.Group();
  group.name = 'VegScatter';
  const meshes: THREE.InstancedMesh[] = [];
  let disposed = false;

  const forest = theme.scenery === 'forest';

  void Promise.all([
    loadAssetSet(forest ? 'veg' : 'boulders', forest ? PINE_NAMES : BOULDER_NAMES),
    loadAssetSet(forest ? 'veg' : 'boulders', forest ? BUSH_NAMES : [PEBBLES_NAME]),
    // 第三项给沙漠远景补灌木用；森林本来就加载 veg/bush_*，缓存键相同会直接复用
    loadAssetSet('veg', BUSH_NAMES),
  ]).then(([main, extras, bushAssets]) => {
    if (disposed || !main) return;

    if (forest) {
      buildForest(group, meshes, track, theme, main, extras);
    } else {
      const pebbleAssets = extras ? extras[0]! : null;
      buildDesert(group, meshes, track, theme, main, pebbleAssets);
      // 远景填充放在近景之后：路肩巨石已经占好位，远带只负责把空沙地补满
      buildDesertFill(group, meshes, track, main, pebbleAssets, bushAssets);
    }

    // 主资产已经就位，可以撤掉程序化树 / 碎石了（附加资产缺失不影响兜底切换）
    onReady();
  });

  return {
    group,
    dispose(): void {
      disposed = true;
      group.removeFromParent();
      group.clear();
      // 只释放实例缓冲（instanceMatrix / instanceColor）；
      // geometry / material 是模块级缓存、跨场景复用，这里不能 dispose，
      // 否则重新开赛道后模型会整批消失。
      for (const mesh of meshes) mesh.dispose();
      meshes.length = 0;
    },
  };
}
