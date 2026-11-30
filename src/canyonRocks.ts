import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Track } from './track';

export interface CanyonRocks {
  group: THREE.Group;
  dispose(): void;
}

/** 一块岩壁模块：几何体和材质来自 GLB，所有赛道实例共享同一份。 */
interface CliffAsset {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
}

/** 与 tools/blender/build_canyon_rocks.py 的导出文件名一一对应 */
const MODULE_NAMES = ['cliff_a', 'cliff_b', 'cliff_c'] as const;

/**
 * 正面基准面在局部 z = +0.45（模块主体向 -Z 延伸）。
 * 摆放时要把原点再外推这么多，正面才会落在预期的横向距离上。
 */
const FRONT_OFFSET = 0.45;
/** 模块标称高度（米），用来把峡谷段高度换算成纵向缩放上限 */
const NOMINAL_HEIGHT = 11.0;
/** 实例总数硬上限 */
const MAX_INSTANCES = 160;

/** 固定种子的 PRNG，保证每次加载摆位完全一致（mulberry32）。 */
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

// ---------------------------------------------------------------------------
// 模型加载：三个模块并发下载，整个页面只加载一次，多个 Track 实例共享。
// 加载失败时返回 null，调用方保持空 group，游戏不会因为缺模型而崩。
// ---------------------------------------------------------------------------
function loadOne(url: string): Promise<CliffAsset | null> {
  return new Promise((resolve) => {
    new GLTFLoader().load(
      url,
      (gltf) => {
        // 每个模块只有一个网格；万一 Blender 侧拆成了多个，取顶点最多的那块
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
      () => resolve(null),
    );
  });
}

let assetsPromise: Promise<CliffAsset[] | null> | null = null;

function loadCliffAssets(): Promise<CliffAsset[] | null> {
  if (assetsPromise) return assetsPromise;
  assetsPromise = Promise.all(
    MODULE_NAMES.map((name) =>
      loadOne(`${import.meta.env.BASE_URL}models/rocks/${name}.glb`),
    ),
  )
    .then((list) => {
      const ok = list.filter((a): a is CliffAsset => a !== null);
      if (ok.length !== list.length) {
        const missing = MODULE_NAMES.filter((_, i) => !list[i]);
        console.warn('[canyonRocks] 岩壁模块加载失败', missing);
        return null;
      }
      return ok;
    })
    .catch((err) => {
      console.warn('[canyonRocks] 岩壁模块加载失败', err);
      return null;
    });
  return assetsPromise;
}

// ---------------------------------------------------------------------------
// 摆放
// ---------------------------------------------------------------------------
interface Placement {
  matrix: THREE.Matrix4;
  /** 实例色明度系数 */
  shade: number;
  side: -1 | 1;
}

function tryPlace(
  track: Track,
  index: number,
  side: -1 | 1,
  zoneHeight: number,
  rand: () => number,
  dummy: THREE.Object3D,
): Placement | null {
  const main = track.main;
  const n = main.count;
  const p = main.points[index];
  const tan = main.tangents[index];
  if (!p || !tan) return null;

  // 向外的法线（远离路中心）
  const nx = -tan.z * side;
  const nz = tan.x * side;

  // 与程序化岩壁的墙脚基准对齐
  const hw = main.halfWidthAt(index) + 2.2;
  // 正面在局部 +0.45，所以原点要多外推 0.45 m：
  // 正面最终落在 hw - 0.15 附近，比墙脚（hw - 0.5）凸出约 0.35 m。
  // 再叠加 ±0.35 m 的前后错位：相邻模块的层理唇口就不会和对方的正面几乎共面，
  // 否则会互相穿插、露出一列小碎三角。
  const depthJitter = (rand() * 2 - 1) * 0.15;
  const originD = hw + FRONT_OFFSET + depthJitter;
  const px = p.x + nx * originD;
  const pz = p.z + nz * originD;
  const py = p.y - 0.35;

  // 正面中点（局部 +Z 朝向路中心）：支路出口处两个位置各查一次
  const fx = px - nx * FRONT_OFFSET;
  const fz = pz - nz * FRONT_OFFSET;
  if (track.isNearBranch(px, pz, 5.0) || track.isNearBranch(fx, fz, 5.0)) return null;

  // 前方约 4 m 的切线夹角过大：急弯处相邻模块会互相穿插
  const ahead = main.tangents[(index + 4) % n];
  if (!ahead || tan.dot(ahead) < 0.82) return null;

  // 陡坡上模块会悬空：前后各看 4 个采样点
  const back = main.points[(index - 4 + n) % n];
  const front = main.points[(index + 4) % n];
  if (back && Math.abs(p.y - back.y) > 3) return null;
  if (front && Math.abs(p.y - front.y) > 3) return null;

  // 局部 +Z 朝向路中心，再叠加 ±4° 随机偏转，避免整排方向完全一致
  const rotY = Math.atan2(-nx, -nz) + (rand() * 2 - 1) * ((4 * Math.PI) / 180);

  const sx = 0.85 + rand() * 0.3;
  const sz = sx * (0.92 + rand() * 0.16);
  let sy = 0.9 + rand() * 0.25;
  // 不要高过该段程序化岩壁太多
  sy = Math.min(sy, (zoneHeight * 1.05) / NOMINAL_HEIGHT);

  dummy.position.set(px, py, pz);
  dummy.rotation.set(0, rotY, 0);
  dummy.scale.set(sx, sy, sz);
  dummy.updateMatrix();

  return { matrix: dummy.matrix.clone(), shade: 0.84 + rand() * 0.18, side };
}

function collectPlacements(track: Track): Placement[] {
  const zones = track.def.canyonZones ?? [];
  if (zones.length === 0) return [];

  const main = track.main;
  const n = main.count;
  const spacing = Math.max(0.01, main.spacing);
  const rand = mulberry32(0x51ed270b);
  const dummy = new THREE.Object3D();

  let out: Placement[] = [];

  for (const zone of zones) {
    const i0 = Math.round(zone.t0 * n);
    const i1 = Math.round(zone.t1 * n);
    const zoneHeight = zone.height ?? NOMINAL_HEIGHT;

    for (const side of [-1, 1] as const) {
      let i = i0;
      let guard = 0;
      // 按弧长推进：每 7.5~9.5 m 一块，换算成采样索引步长。
      // 模块宽 10.6~11.4 m，这样相邻两块会重叠 1~4 m，接缝不会漏出背后的岩壁。
      while (i <= i1 && i < n && guard++ < 5000) {
        const stepM = 7.5 + rand() * 2.0;
        const idxStep = Math.max(1, Math.round(stepM / spacing));

        const placement = tryPlace(track, i, side, zoneHeight, rand, dummy);
        if (placement) out.push(placement);

        i += idxStep;
      }
    }
  }

  // 实例总数超限时整体加大步长（等间隔抽稀），保证不超过上限
  if (out.length > MAX_INSTANCES) {
    const stride = Math.ceil(out.length / MAX_INSTANCES);
    const kept: Placement[] = [];
    for (let i = 0; i < out.length; i += stride) kept.push(out[i]!);
    kept.length = Math.min(kept.length, MAX_INSTANCES);
    out = kept;
  }

  return out;
}

/**
 * 沿峡谷段两侧摆 Blender 岩壁模块。
 * 同步返回空 group，GLB 到达后才往 group 里加 InstancedMesh。
 */
export function buildCanyonRocks(track: Track): CanyonRocks {
  const group = new THREE.Group();
  group.name = 'CanyonRocks';
  const meshes: THREE.InstancedMesh[] = [];
  let disposed = false;

  void loadCliffAssets().then((assets) => {
    if (disposed || !assets) return;

    const placements = collectPlacements(track);
    if (placements.length === 0) return;

    // 三种变体轮流用：(index + side) % 3
    const buckets: Placement[][] = [[], [], []];
    for (let i = 0; i < placements.length; i++) {
      const pl = placements[i]!;
      const variant = (((i + pl.side) % 3) + 3) % 3;
      buckets[variant]!.push(pl);
    }

    const color = new THREE.Color();
    for (let v = 0; v < assets.length; v++) {
      const bucket = buckets[v]!;
      if (bucket.length === 0) continue;
      const asset = assets[v]!;

      const mesh = new THREE.InstancedMesh(asset.geometry, asset.material, bucket.length);
      mesh.name = `CanyonRock_${MODULE_NAMES[v]}`;
      for (let k = 0; k < bucket.length; k++) {
        const pl = bucket[k]!;
        mesh.setMatrixAt(k, pl.matrix);
        color.setScalar(pl.shade);
        mesh.setColorAt(k, color);
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      // InstancedMesh 的包围球不会随实例自动更新，关掉视锥裁剪，避免整批被裁掉
      mesh.frustumCulled = false;

      group.add(mesh);
      meshes.push(mesh);
    }
  });

  return {
    group,
    dispose(): void {
      disposed = true;
      group.removeFromParent();
      group.clear();
      // 只释放实例缓冲（instanceMatrix / instanceColor）；
      // geometry / material 是模块级缓存、跨赛道复用，这里不能 dispose，
      // 否则重新开赛道后模型会整批消失。
      for (const mesh of meshes) mesh.dispose();
      meshes.length = 0;
    },
  };
}
