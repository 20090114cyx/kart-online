import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export interface KartPalette {
  /** 车身主色 */
  body: number;
  /** 侧箱 / 尾翼 / 车手服 */
  accent: number;
  /** 头盔 */
  helmet: number;
}

export interface KartVisual {
  group: THREE.Group;
  update(dt: number, speed: number, steer: number, drifting: boolean, boost?: number): void;
  dispose(): void;
}

interface Wheel {
  pivot: THREE.Group;
  mesh: THREE.Group;
  front: boolean;
}

const WHEEL_R = 0.32;
const MODEL_URL = `${import.meta.env.BASE_URL}models/kart.glb`;

// ---------------------------------------------------------------------------
// 车漆 / 金属需要环境反射，否则金属件在实时渲染里是黑的（场景本身没开 env）。
// 这里只给卡丁车材质挂一张很小的程序化环境贴图，不影响赛道、天空的既有配色。
// ---------------------------------------------------------------------------
let kartEnv: THREE.Texture | null = null;
let kartEnvTarget: THREE.WebGLRenderTarget | null = null;

export function initKartEnvironment(renderer: THREE.WebGLRenderer): void {
  if (kartEnv) return;
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0.0, '#6fa8dc');
  grad.addColorStop(0.42, '#cfe3f2');
  grad.addColorStop(0.5, '#f4ead6');
  grad.addColorStop(0.56, '#8d8069');
  grad.addColorStop(1.0, '#35322c');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 256);

  // 太阳亮斑：车漆高光的主要来源
  const sun = ctx.createRadialGradient(360, 62, 4, 360, 62, 54);
  sun.addColorStop(0, 'rgba(255,252,238,1)');
  sun.addColorStop(1, 'rgba(255,252,238,0)');
  ctx.fillStyle = sun;
  ctx.fillRect(0, 0, 512, 256);

  const tex = new THREE.CanvasTexture(canvas);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;

  const pmrem = new THREE.PMREMGenerator(renderer);
  kartEnvTarget = pmrem.fromEquirectangular(tex);
  kartEnv = kartEnvTarget.texture;
  tex.dispose();
  pmrem.dispose();
}

// ---------------------------------------------------------------------------
// Blender 车身模板：整个页面只加载一次，之后每个车手 clone 一份并换色。
// 加载失败时保持下面的程序化车身，游戏不会因为缺模型而白屏。
// ---------------------------------------------------------------------------
let kartTemplate: THREE.Group | null = null;

const templatePromise = new Promise<THREE.Group | null>((resolve) => {
  new GLTFLoader().load(
    MODEL_URL,
    (gltf) => {
      kartTemplate = gltf.scene;
      resolve(kartTemplate);
    },
    undefined,
    () => resolve(null),
  );
});

/** 提前触发模型下载（菜单阶段就能下完，进比赛时不会突然变形） */
export function preloadKartModel(): void {
  void templatePromise;
}

type FullPalette = Required<KartPalette>;

function tintClone(src: THREE.Group, palette: FullPalette): THREE.Group {
  const cache = new Map<THREE.Material, THREE.Material>();
  const clone = src.clone(true);

  const retint = (mat: THREE.Material): THREE.Material => {
    const cached = cache.get(mat);
    if (cached) return cached;
    const out = mat.clone() as THREE.MeshPhysicalMaterial;
    // Blender 里给材质起的名字，就是这里的换色依据
    if (mat.name === 'KartBody') out.color.setHex(palette.body);
    else if (mat.name === 'KartAccent') out.color.setHex(palette.accent);
    else if (mat.name === 'KartHelmet') out.color.setHex(palette.helmet);
    if (kartEnv) {
      out.envMap = kartEnv;
      // 车漆反射压低，金属/面罩才给足，否则红车会被天空反射冲成粉色
      const nm = mat.name;
      out.envMapIntensity =
        nm === 'KartBody' ? 0.3
        : nm === 'KartAccent' ? 0.45
        : nm === 'KartMetal' ? 1.1
        : nm === 'KartVisor' ? 0.9
        : nm === 'KartHelmet' ? 0.6
        : 0.55;
    }
    out.needsUpdate = true;
    cache.set(mat, out);
    return out;
  };

  clone.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.material = Array.isArray(mesh.material)
      ? mesh.material.map(retint)
      : retint(mesh.material);
  });

  return clone;
}

// ---------------------------------------------------------------------------
// 轮子：轮胎用旋转体做出圆肩，轮辋是 5 根辐条 + 刹车盘，比原来的圆柱耐看很多
// ---------------------------------------------------------------------------
function buildWheelParts(tireMat: THREE.Material, rimMat: THREE.Material, darkMat: THREE.Material) {
  const hw = 0.125; // 轮胎半宽
  const bead = 0.185; // 胎唇（轮辋外径）

  // 轮胎截面（x = 半径, y = 横向偏移），绕 Y 轴旋转成胎体
  const profile: THREE.Vector2[] = [
    new THREE.Vector2(bead, -hw),
    new THREE.Vector2(0.246, -hw - 0.009),
    new THREE.Vector2(0.296, -hw + 0.008),
    new THREE.Vector2(WHEEL_R, -0.068),
    new THREE.Vector2(WHEEL_R, 0.068),
    new THREE.Vector2(0.296, hw - 0.008),
    new THREE.Vector2(0.246, hw + 0.009),
    new THREE.Vector2(bead, hw),
  ];
  const tireGeo = new THREE.LatheGeometry(profile, 30);
  tireGeo.rotateZ(Math.PI / 2); // 轴向转到 X

  // 胎体内筒：把旋转体两端的大孔堵住，从侧面看不穿
  const drumGeo = new THREE.CylinderGeometry(bead + 0.004, bead + 0.004, hw * 2 - 0.006, 26);
  drumGeo.rotateZ(Math.PI / 2);

  // 轮辋：深色盘面打底 + 金属辐条/中心盖，合并成两个网格
  const rimGeos: THREE.BufferGeometry[] = [];
  const discGeos: THREE.BufferGeometry[] = [];
  for (const sx of [-1, 1]) {
    const faceX = sx * (hw - 0.007);

    const disc = new THREE.CylinderGeometry(0.178, 0.178, 0.014, 26);
    disc.rotateZ(Math.PI / 2);
    disc.translate(faceX, 0, 0);
    discGeos.push(disc);

    const hub = new THREE.CylinderGeometry(0.046, 0.046, 0.03, 16);
    hub.rotateZ(Math.PI / 2);
    hub.translate(faceX + sx * 0.008, 0, 0);
    rimGeos.push(hub);

    for (let i = 0; i < 5; i++) {
      const spoke = new THREE.BoxGeometry(0.016, 0.132, 0.04);
      spoke.translate(0, 0.088, 0);
      spoke.rotateX((i / 5) * Math.PI * 2);
      spoke.translate(faceX + sx * 0.006, 0, 0);
      rimGeos.push(spoke);
    }
  }
  const rimGeo = mergeGeometries(rimGeos, false) ?? new THREE.BufferGeometry();
  const discGeo = mergeGeometries(discGeos, false) ?? new THREE.BufferGeometry();
  for (const g of rimGeos) g.dispose();
  for (const g of discGeos) g.dispose();

  const group = new THREE.Group();
  const tire = new THREE.Mesh(tireGeo, tireMat);
  tire.castShadow = true;
  group.add(tire);

  const drum = new THREE.Mesh(drumGeo, darkMat);
  group.add(drum);

  // 盘面压暗，金属辐条才会「浮」出来
  group.add(new THREE.Mesh(discGeo, darkMat));

  const rim = new THREE.Mesh(rimGeo, rimMat);
  rim.castShadow = true;
  group.add(rim);

  return { group, tireGeo, drumGeo, rimGeo, discGeo };
}

export function createKartVisual(palette: Partial<KartPalette> = {}): KartVisual {
  const root = new THREE.Group();
  const full: FullPalette = {
    body: palette.body ?? 0xe63946,
    accent: palette.accent ?? 0xf5f6f8,
    helmet: palette.helmet ?? 0x37d3ff,
  };

  // 车身倾斜容器（只绕自身 Z 轴滚转，不影响朝向）
  const bodyGroup = new THREE.Group();
  root.add(bodyGroup);

  // 材质建好后再挂环境贴图：直接传 envMap: undefined 会刷一屏 three.js 警告
  const withEnv = <T extends THREE.MeshStandardMaterial>(mat: T, intensity: number): T => {
    if (kartEnv) {
      mat.envMap = kartEnv;
      mat.envMapIntensity = intensity;
    }
    return mat;
  };

  const bodyMat = withEnv(
    new THREE.MeshStandardMaterial({
      color: full.body,
      roughness: 0.34,
      metalness: 0.3,
    }),
    0.3,
  );
  const accentMat = withEnv(
    new THREE.MeshStandardMaterial({
      color: full.accent,
      roughness: 0.4,
      metalness: 0.08,
    }),
    0.45,
  );
  const darkMat = withEnv(
    new THREE.MeshStandardMaterial({
      color: 0x24272c,
      roughness: 0.62,
      metalness: 0.25,
    }),
    0.55,
  );
  const tireMat = new THREE.MeshStandardMaterial({ color: 0x141619, roughness: 0.95, metalness: 0.0 });
  const rimMat = withEnv(
    new THREE.MeshStandardMaterial({
      color: 0xd7dbe1,
      roughness: 0.22,
      metalness: 0.9,
    }),
    1.1,
  );
  const helmetMat = withEnv(
    new THREE.MeshStandardMaterial({
      color: full.helmet,
      roughness: 0.2,
      metalness: 0.15,
    }),
    0.6,
  );

  // 程序化车身：GLB 到达之前先顶上，到达后整体隐藏
  const fallback: THREE.Object3D[] = [];
  const add = (mesh: THREE.Mesh, x: number, y: number, z: number): THREE.Mesh => {
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    bodyGroup.add(mesh);
    fallback.push(mesh);
    return mesh;
  };

  // 底盘
  add(new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.34, 2.5), bodyMat), 0, 0.5, 0);

  // 前鼻锥（略窄、略低）
  const nose = add(new THREE.Mesh(new THREE.BoxGeometry(1.05, 0.3, 0.9), bodyMat), 0, 0.46, 1.35);
  nose.rotation.x = -0.06;

  // 前保险杠
  add(new THREE.Mesh(new THREE.BoxGeometry(1.55, 0.22, 0.28), accentMat), 0, 0.42, 1.72);

  // 侧箱
  add(new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.34, 1.5), accentMat), -0.85, 0.5, -0.1);
  add(new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.34, 1.5), accentMat), 0.85, 0.5, -0.1);

  // 驾驶舱
  add(new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.36, 1.0), darkMat), 0, 0.83, -0.05);

  // 座椅靠背
  const seat = add(new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.5, 0.16), darkMat), 0, 0.95, -0.62);
  seat.rotation.x = 0.22;

  // 车手：躯干 + 头
  add(new THREE.Mesh(new THREE.CapsuleGeometry(0.19, 0.28, 6, 12), accentMat), 0, 1.06, -0.18);
  const head = add(new THREE.Mesh(new THREE.SphereGeometry(0.2, 18, 14), helmetMat), 0, 1.34, -0.12);
  head.scale.set(1, 0.95, 1.08);

  // 尾翼
  add(new THREE.Mesh(new THREE.BoxGeometry(1.62, 0.08, 0.36), accentMat), 0, 1.04, -1.24);
  add(new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.34, 0.3), darkMat), -0.66, 0.87, -1.22);
  add(new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.34, 0.3), darkMat), 0.66, 0.87, -1.22);

  // 排气
  add(new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.28, 10), darkMat), -0.34, 0.62, -1.3)
    .rotation.x = Math.PI / 2;
  add(new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.28, 10), darkMat), 0.34, 0.62, -1.3)
    .rotation.x = Math.PI / 2;

  // ---------------- Blender 车身 ----------------
  const glbHolder = new THREE.Group();
  bodyGroup.add(glbHolder);
  let disposed = false;
  let loadedClone: THREE.Group | null = null;

  void templatePromise.then((tpl) => {
    if (disposed || !tpl) return;
    loadedClone = tintClone(tpl, full);
    glbHolder.add(loadedClone);
    for (const obj of fallback) obj.visible = false;
  });

  // ---------------- 冲刺尾焰 ----------------
  // 锥体：底面贴在排气管上，尖朝车后（-Z）
  const flameGeo = new THREE.ConeGeometry(0.2, 1.3, 12, 1, true);
  flameGeo.translate(0, 0.65, 0);
  flameGeo.rotateX(-Math.PI / 2);

  // 沿锥体高度方向的渐隐贴图，让它像喷流而不是一个三角片
  const flameCanvas = document.createElement('canvas');
  flameCanvas.width = 16;
  flameCanvas.height = 128;
  const fctx = flameCanvas.getContext('2d');
  if (fctx) {
    const g = fctx.createLinearGradient(0, 0, 0, 128);
    g.addColorStop(0, 'rgba(255,255,255,0)');
    g.addColorStop(0.4, 'rgba(255,255,255,0.45)');
    g.addColorStop(0.85, 'rgba(255,255,255,0.95)');
    g.addColorStop(1, 'rgba(255,255,255,1)');
    fctx.fillStyle = g;
    fctx.fillRect(0, 0, 16, 128);
  }
  const flameTex = new THREE.CanvasTexture(flameCanvas);
  flameTex.colorSpace = THREE.SRGBColorSpace;

  const flameOuterMat = new THREE.MeshBasicMaterial({
    color: 0xff6a18,
    map: flameTex,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const flameInnerMat = new THREE.MeshBasicMaterial({
    color: 0xffc061,
    map: flameTex,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const flames: Array<{ outer: THREE.Mesh; inner: THREE.Mesh }> = [];
  for (const x of [-0.3, 0.3]) {
    const outer = new THREE.Mesh(flameGeo, flameOuterMat);
    outer.position.set(x, 0.6, -1.6);
    outer.renderOrder = 3;
    outer.visible = false;
    bodyGroup.add(outer);

    const inner = new THREE.Mesh(flameGeo, flameInnerMat);
    inner.position.z = 0.02;
    inner.scale.set(0.52, 0.52, 0.55);
    inner.renderOrder = 4;
    outer.add(inner);

    flames.push({ outer, inner });
  }

  const flameLight = new THREE.PointLight(0xff8a3d, 0, 9, 2);
  flameLight.position.set(0, 0.66, -1.7);
  bodyGroup.add(flameLight);

  // ---------------- 轮子 ----------------
  const wheelParts = buildWheelParts(tireMat, rimMat, darkMat);
  const wheels: Wheel[] = [];
  const layout: Array<[number, number, boolean]> = [
    [-0.86, 0.86, true],
    [0.86, 0.86, true],
    [-0.88, -0.9, false],
    [0.88, -0.9, false],
  ];

  for (const [x, z, front] of layout) {
    const pivot = new THREE.Group();
    pivot.position.set(x, WHEEL_R, z);

    const mesh = wheelParts.group.clone(true);
    mesh.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).castShadow = true;
    });

    pivot.add(mesh);
    bodyGroup.add(pivot);
    wheels.push({ pivot, mesh, front });
  }

  // ---------------- 接触阴影 ----------------
  // 只有方向光的硬阴影时，强光下车身周围几乎没有暗部，车看起来像浮在路面上。
  // 这里补一张径向渐变的假阴影贴片：跟着车走、随速度轻微拉长，落地感立刻出来。
  const shadowCanvas = document.createElement('canvas');
  shadowCanvas.width = 128;
  shadowCanvas.height = 128;
  const shadowCtx = shadowCanvas.getContext('2d');
  if (shadowCtx) {
    const grad = shadowCtx.createRadialGradient(64, 64, 6, 64, 64, 62);
    grad.addColorStop(0, 'rgba(0, 0, 0, 0.66)');
    grad.addColorStop(0.5, 'rgba(0, 0, 0, 0.36)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    shadowCtx.fillStyle = grad;
    shadowCtx.fillRect(0, 0, 128, 128);
  }
  const shadowTex = new THREE.CanvasTexture(shadowCanvas);
  shadowTex.colorSpace = THREE.SRGBColorSpace;

  const shadowMat = new THREE.MeshBasicMaterial({
    map: shadowTex,
    transparent: true,
    opacity: 0.8,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const shadowGeo = new THREE.PlaneGeometry(2.7, 3.7);
  shadowGeo.rotateX(-Math.PI / 2);
  const contactShadow = new THREE.Mesh(shadowGeo, shadowMat);
  contactShadow.position.y = 0.035;
  contactShadow.renderOrder = 1;
  root.add(contactShadow);

  let roll = 0;
  let lean = 0;
  let clock = 0;
  let flameLevel = 0;

  const api: KartVisual = {
    group: root,
    update(dt: number, speed: number, steer: number, drifting: boolean, boost = 0): void {
      roll += (speed / WHEEL_R) * dt;
      const steerAngle = steer * 0.42;
      for (const w of wheels) {
        w.mesh.rotation.x = roll;
        if (w.front) w.pivot.rotation.y = steerAngle;
      }

      // 速度越快阴影越长、越淡，模拟运动模糊下的接触阴影
      const sp = Math.min(Math.abs(speed), 45) / 45;
      contactShadow.scale.set(1 - sp * 0.06, 1, 1 + sp * 0.32);
      shadowMat.opacity = 0.8 - sp * 0.16;

      const targetLean = drifting ? -steer * 0.07 : -steer * 0.02;
      lean += (targetLean - lean) * (1 - Math.exp(-10 * dt));
      bodyGroup.rotation.z = lean;
      bodyGroup.position.y = drifting ? -0.015 : 0;

      // ---------------- 尾焰 ----------------
      clock += dt;
      flameLevel += (boost - flameLevel) * (1 - Math.exp(-(boost > flameLevel ? 24 : 8) * dt));
      const lv = flameLevel;
      const flicker = 0.82 + 0.18 * Math.sin(clock * 53) * Math.sin(clock * 29 + 1.1);
      for (let i = 0; i < flames.length; i++) {
        const f = flames[i]!;
        const on = lv > 0.02;
        f.outer.visible = on;
        if (!on) continue;
        const phase = i * 1.7;
        const wob = Math.sin(clock * 41 + phase) * 0.09;
        const len = (0.55 + lv * 1.05) * flicker;
        f.outer.scale.set(0.95 + lv * 0.55 + wob, 0.95 + lv * 0.55 - wob, len);
        f.outer.rotation.z = Math.sin(clock * 37 + phase) * 0.05;
        f.inner.scale.set(0.42, 0.42, 0.4 + lv * 0.3);
      }
      flameOuterMat.opacity = lv * 0.55 * flicker;
      flameInnerMat.opacity = lv * 0.6 * flicker;
      flameLight.intensity = lv * 18 * flicker;
    },
    dispose(): void {
      disposed = true;
      wheelParts.tireGeo.dispose();
      wheelParts.drumGeo.dispose();
      wheelParts.rimGeo.dispose();
      wheelParts.discGeo.dispose();
      flameGeo.dispose();
      shadowGeo.dispose();
      shadowMat.dispose();
      shadowTex.dispose();
      bodyMat.dispose();
      accentMat.dispose();
      darkMat.dispose();
      tireMat.dispose();
      rimMat.dispose();
      helmetMat.dispose();
      flameOuterMat.dispose();
      flameInnerMat.dispose();
      flameTex.dispose();
      // GLB 实例的材质是 clone 出来的，需要单独释放
      loadedClone?.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats) m.dispose();
      });
    },
  };

  return api;
}
