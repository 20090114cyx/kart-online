/**
 * 道具赛核心：道具箱、抽奖、使用、命中。
 *
 * 职责划分：
 *  - 房主跑完整的道具逻辑（拾取、命中、减速），客机只根据快照显示；
 *  - 客机按 E 只发「我要用道具」，具体打没打中由房主决定；
 *  - 视觉部分（箱子、油渍）两边都有，客机端的箱子不做消失同步（v1 简化）。
 */

import * as THREE from 'three';
import type { Kart } from './kart';
import type { Track } from './track';

export const ITEM_NONE = 0;
export type ItemId = 1 | 2 | 3 | 4 | 5 | 6;

export const ITEM_INFO: Record<ItemId, { name: string; icon: string; color: string }> = {
  1: { name: '氮气', icon: '🚀', color: '#ffb347' },
  2: { name: '护盾', icon: '🛡️', color: '#5cd6ff' },
  3: { name: '油渍', icon: '🛢️', color: '#8f7cff' },
  4: { name: '沙尘弹', icon: '💨', color: '#e0c48a' },
  5: { name: '磁暴', icon: '🧲', color: '#ff5d7a' },
  6: { name: '闪电', icon: '⚡', color: '#ffe066' },
};

/** 命中后施加的减速：时间（秒）+ 速度倍率 */
const HIT_SPEC: Record<number, { time: number; scale: number; stun?: number }> = {
  3: { time: 1.1, scale: 0.85, stun: 1.1 }, // 油渍：打滑
  4: { time: 1.4, scale: 0.8 }, // 沙尘弹
  5: { time: 1.0, scale: 0.7 }, // 磁暴
  6: { time: 1.2, scale: 0.55 }, // 闪电
};

/** 名次对应的抽奖池：越靠后越容易拿到加速 / 闪电 */
const POOLS_BY_RANK: ItemId[][] = [
  [2, 3, 3, 5], // 第 1 名
  [1, 4, 2, 3], // 第 2 名
  [1, 4, 4, 6], // 第 3 名
  [6, 1, 1, 5], // 第 4 名
];

export interface ItemRacer {
  kart: Kart;
  progress: number;
  lap: number;
  finished: boolean;
  item: ItemId | 0;
  itemRoulette: number;
  shield: number;
  slow: number;
  slowScale: number;
  stun: number;
}

export type ItemEventType = 'pickup' | 'use' | 'hit' | 'block' | 'miss';

export interface ItemEvent {
  type: ItemEventType;
  item: ItemId;
  source: ItemRacer | null;
  /** 被打中的人（闪电会有多个事件） */
  target: ItemRacer | null;
}

interface ItemBox {
  x: number;
  y: number;
  z: number;
  active: boolean;
  respawn: number;
  spin: number;
}

interface Hazard {
  mesh: THREE.Mesh;
  x: number;
  z: number;
  life: number;
  /** 丢油渍的人，自己踩上去不生效 */
  owner: ItemRacer | null;
  arm: number;
}

const BOX_SIZE = 1.15;
const BOX_PICK_RADIUS = 1.5;
const BOX_RESPAWN = 3;
const BOX_FRACTIONS = [0.07, 0.2, 0.34, 0.5, 0.64, 0.8];
const BOX_LATERALS = [-3.4, 0, 3.4];
const OIL_LIFE = 20;
const OIL_RADIUS = 2.2;

export class ItemSystem {
  private track: Track | null = null;
  private scene: THREE.Scene;
  private boxes: ItemBox[] = [];
  private mesh: THREE.InstancedMesh | null = null;
  private hazards: Hazard[] = [];
  private dummy = new THREE.Object3D();
  private glow = 0;
  private visible = true;

  constructor(scene: THREE.Scene) {
    this.scene = scene;
  }

  /** 换图：重建箱子位置 */
  setTrack(track: Track): void {
    this.track = track;
    this.clearHazards();
    this.buildBoxes();
  }

  reset(): void {
    for (const box of this.boxes) {
      box.active = true;
      box.respawn = 0;
    }
    this.clearHazards();
  }

  /** 非道具赛时把箱子和油渍一起藏起来（逻辑仍保留，切回道具赛立刻恢复）。 */
  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    if (this.mesh) this.mesh.visible = visible;
    for (const h of this.hazards) h.mesh.visible = visible;
  }

  dispose(): void {
    this.clearHazards();
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
      (this.mesh.material as THREE.Material).dispose();
      this.mesh = null;
    }
    this.boxes = [];
  }

  /** 当前哪些箱子还在（bit i = 第 i 个箱子），房主每帧快照带一位掩码。 */
  boxMask(): number {
    let mask = 0;
    for (let i = 0; i < this.boxes.length && i < 31; i++) {
      if (this.boxes[i]!.active) mask |= 1 << i;
    }
    return mask;
  }

  /** 客机：按房主掩码显示箱子，避免出现「房主吃掉了、客机还看得到」。 */
  applyBoxMask(mask: number): void {
    let changed = false;
    for (let i = 0; i < this.boxes.length && i < 31; i++) {
      const active = (mask & (1 << i)) !== 0;
      if (this.boxes[i]!.active !== active) {
        this.boxes[i]!.active = active;
        changed = true;
      }
    }
    if (changed) this.writeMatrices();
  }

  /** 供调试 / 自动化：箱子与油渍数量 */
  debug(): { boxes: number; active: number; hazards: number; visible: boolean; list: { x: number; y: number; z: number; active: boolean }[] } {
    return {
      boxes: this.boxes.length,
      active: this.boxes.filter((b) => b.active).length,
      hazards: this.hazards.length,
      visible: this.visible,
      list: this.boxes.map((b) => ({ x: b.x, y: b.y, z: b.z, active: b.active })),
    };
  }

  private buildBoxes(): void {
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
      (this.mesh.material as THREE.Material).dispose();
      this.mesh = null;
    }
    this.boxes = [];
    const track = this.track;
    if (!track) return;

    for (const t of BOX_FRACTIONS) {
      // 和加速带 / 跳台太近就不放（0.022 ≈ 每圈 40 m）
      const nearPad = track.layout.boostPads.some((p) => {
        this.dummy.position.set(p.x, p.y, p.z);
        return Math.abs(track.progressAt(this.dummy.position) - t) < 0.022;
      });
      if (nearPad) continue;
      for (const lateral of BOX_LATERALS) {
        const pose = track.getPoseAt(t, lateral);
        this.boxes.push({
          x: pose.pos.x,
          y: pose.pos.y + BOX_SIZE * 0.75,
          z: pose.pos.z,
          active: true,
          respawn: 0,
          spin: Math.random() * Math.PI * 2,
        });
      }
    }

    if (this.boxes.length === 0) return;
    const geo = new THREE.BoxGeometry(BOX_SIZE, BOX_SIZE, BOX_SIZE);
    const mat = new THREE.MeshStandardMaterial({
      color: 0x49d8ff,
      emissive: 0x1f8fb8,
      emissiveIntensity: 0.9,
      metalness: 0.25,
      roughness: 0.3,
      transparent: true,
      opacity: 0.92,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, this.boxes.length);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.visible = this.visible;
    this.scene.add(mesh);
    this.mesh = mesh;
    this.writeMatrices();
  }

  private writeMatrices(): void {
    const mesh = this.mesh;
    if (!mesh) return;
    for (let i = 0; i < this.boxes.length; i++) {
      const box = this.boxes[i]!;
      const scale = box.active ? 1 : 0.0001;
      this.dummy.position.set(box.x, box.y, box.z);
      this.dummy.rotation.set(0.4, box.spin, 0.25);
      this.dummy.scale.setScalar(scale);
      this.dummy.updateMatrix();
      mesh.setMatrixAt(i, this.dummy.matrix);
    }
    mesh.instanceMatrix.needsUpdate = true;
  }

  /**
   * 每帧推进：箱子旋转 / 刷新、油渍寿命、拾取判定。
   * 只有房主需要传 active=true；客机传 false 只跑视觉。
   */
  update(dt: number, racers: ItemRacer[], active: boolean): ItemEvent[] {
    const events: ItemEvent[] = [];
    this.glow += dt;

    for (const box of this.boxes) {
      box.spin += dt * 1.4;
      if (active && !box.active) {
        box.respawn -= dt;
        if (box.respawn <= 0) box.active = true;
      }
    }
    if (this.mesh) {
      const mat = this.mesh.material as THREE.MeshStandardMaterial;
      mat.emissiveIntensity = 0.65 + Math.sin(this.glow * 3) * 0.3;
      this.writeMatrices();
    }

    // 油渍倒计时 + 命中
    for (let i = this.hazards.length - 1; i >= 0; i--) {
      const h = this.hazards[i]!;
      h.life -= dt;
      h.arm = Math.max(0, h.arm - dt);
      if (h.life <= 0) {
        this.removeHazard(i);
        continue;
      }
      if (!active) continue;
      for (const r of racers) {
        if (r === h.owner || r.finished) continue;
        if (h.arm > 0) continue;
        const dx = r.kart.pos.x - h.x;
        const dz = r.kart.pos.z - h.z;
        if (dx * dx + dz * dz > OIL_RADIUS * OIL_RADIUS) continue;
        // 踩到油渍：整片清掉，避免连续触发
        const event = this.applyHit(3, h.owner, r);
        if (event) events.push(event);
        this.removeHazard(i);
        break;
      }
    }

    if (!active) return events;

    // 道具箱拾取
    for (const r of racers) {
      if (r.finished || r.item !== ITEM_NONE) continue;
      if (r.kart.stunTimer > 0) continue;
      for (const box of this.boxes) {
        if (!box.active) continue;
        const dx = r.kart.pos.x - box.x;
        const dz = r.kart.pos.z - box.z;
        if (dx * dx + dz * dz > BOX_PICK_RADIUS * BOX_PICK_RADIUS) continue;
        if (Math.abs(r.kart.pos.y - box.y) > 2.6) continue;
        box.active = false;
        box.respawn = BOX_RESPAWN;
        const item = this.rollItem(r, racers);
        r.item = item;
        r.itemRoulette = 1.2;
        events.push({ type: 'pickup', item, source: r, target: null });
        break;
      }
    }

    return events;
  }

  /** 按名次抽奖：落后的人更容易拿到加速 / 闪电 */
  private rollItem(racer: ItemRacer, racers: ItemRacer[]): ItemId {
    let rank = 0;
    const myScore = racer.lap + racer.progress;
    for (const r of racers) {
      if (r === racer) continue;
      if (r.lap + r.progress > myScore) rank++;
    }
    const pool = POOLS_BY_RANK[Math.min(POOLS_BY_RANK.length - 1, rank)]!;
    return pool[Math.floor(Math.random() * pool.length)]!;
  }

  /**
   * 使用道具。返回事件给调用方播声音 / 闪屏。
   * 由房主调用（客机通过 useItem 请求，同样走这里）。
   */
  use(item: ItemId, source: ItemRacer, racers: ItemRacer[]): ItemEvent[] {
    const events: ItemEvent[] = [{ type: 'use', item, source, target: null }];
    const myScore = source.lap + source.progress;
    const ahead = (range: number): ItemRacer | null => {
      let best: ItemRacer | null = null;
      let bestGap = Infinity;
      const length = this.track?.main.length ?? 2000;
      for (const r of racers) {
        if (r === source || r.finished) continue;
        const gap = (r.lap + r.progress - myScore) * length;
        if (gap > 1 && gap <= range && gap < bestGap) {
          bestGap = gap;
          best = r;
        }
      }
      return best;
    };

    switch (item) {
      case 1:
        // 氮气：和加速带共用 boost
        source.kart.applyBoost(1.8, 8);
        break;
      case 2:
        source.shield = Math.max(source.shield, 3);
        break;
      case 3:
        this.dropOil(source);
        break;
      case 4: {
        const target = ahead(35);
        if (target) {
          const event = this.applyHit(4, source, target);
          if (event) events.push(event);
        } else {
          events.push({ type: 'miss', item, source, target: null });
        }
        break;
      }
      case 5: {
        const target = ahead(50);
        if (target) {
          const event = this.applyHit(5, source, target);
          if (event) events.push(event);
        } else {
          events.push({ type: 'miss', item, source, target: null });
        }
        break;
      }
      case 6: {
        for (const r of racers) {
          if (r === source || r.finished) continue;
          const event = this.applyHit(6, source, r);
          if (event) events.push(event);
        }
        break;
      }
      default:
        break;
    }
    return events;
  }

  /** 供客机：只用快照里的减速状态驱动本地预测，不跑拾取 */
  private applyHit(item: ItemId, source: ItemRacer | null, target: ItemRacer): ItemEvent | null {
    if (target.finished) return null;
    if (target.shield > 0) {
      target.shield = 0;
      return { type: 'block', item, source, target };
    }
    const spec = HIT_SPEC[item];
    if (!spec) return null;
    target.slow = Math.max(target.slow, spec.time);
    target.slowScale = Math.min(target.slowScale, spec.scale);
    if (spec.stun) target.stun = Math.max(target.stun, spec.stun);
    return { type: 'hit', item, source, target };
  }

  private dropOil(source: ItemRacer): void {
    const k = source.kart;
    const x = k.pos.x - Math.sin(k.heading) * 4.5;
    const z = k.pos.z - Math.cos(k.heading) * 4.5;
    const y = (this.track?.groundHeightAt(x, z) ?? k.pos.y) + 0.06;

    const geo = new THREE.CircleGeometry(OIL_RADIUS, 20);
    const mat = new THREE.MeshStandardMaterial({
      color: 0x161022,
      roughness: 0.15,
      metalness: 0.6,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(x, y, z);
    mesh.visible = this.visible;
    this.scene.add(mesh);

    this.hazards.push({ mesh, x, z, life: OIL_LIFE, owner: source, arm: 0.6 });
    // 太多油渍就清最早的
    while (this.hazards.length > 12) this.removeHazard(0);
  }

  private removeHazard(index: number): void {
    const h = this.hazards[index];
    if (!h) return;
    this.scene.remove(h.mesh);
    h.mesh.geometry.dispose();
    (h.mesh.material as THREE.Material).dispose();
    this.hazards.splice(index, 1);
  }

  private clearHazards(): void {
    while (this.hazards.length > 0) this.removeHazard(0);
  }
}
