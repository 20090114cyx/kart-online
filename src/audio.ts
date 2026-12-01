/**
 * 纯程序化合成的音频（零素材）：
 *  - 引擎：锯齿波 + 方波 → 低通，音高随速度/加速变化
 *  - 漂移胎噪：白噪声 → 带通，音量随滑移角
 *  - 风噪：白噪声 → 高通，随速度平方
 *  - 小喷 / 加速带：噪声扫频 + 正弦上扬，一次性触发
 *  - 事件音：倒计时、撞墙、过圈、最后一圈、冲线、界面点击
 *
 * 浏览器要求首次用户手势后才能出声，所以用 attach() 延迟初始化。
 */

export interface AudioState {
  speed: number; // m/s
  maxSpeed: number;
  drifting: boolean;
  slip: number; // 弧度
  boostTimer: number;
  throttle: number;
}

export class GameAudio {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private engineOsc: OscillatorNode | null = null;
  private engineOsc2: OscillatorNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private engineGain: GainNode | null = null;

  private screechFilter: BiquadFilterNode | null = null;
  private screechGain: GainNode | null = null;
  private windGain: GainNode | null = null;

  private lastBoost = 0;
  private muted = false;

  // 一次性音效的去重时间：同一时刻可能被多个 racer / 子步重复触发
  private lastBoostPad = -1;
  private lastLapAt = -10;
  private lastUiAt = -10;

  attach(): void {
    const start = (): void => {
      this.init();
      if (this.ctx && this.ctx.state === 'suspended') void this.ctx.resume();
    };
    window.addEventListener('keydown', start);
    window.addEventListener('pointerdown', start);

    // 界面点击音：只认按钮 / 链接，驾驶用的触控键和画布不发声。
    // 用捕获阶段是为了先于按钮自己的 click 处理，按下即响，手感更实。
    window.addEventListener(
      'pointerdown',
      (e) => {
        const target = e.target as HTMLElement | null;
        if (!target || typeof target.closest !== 'function') return;
        const hit = target.closest<HTMLElement>('button, a, [role="button"], .track-card');
        if (!hit) return;
        // 方向键 / 漂移键每按一次都响会盖住引擎声，直接排除
        if (hit.hasAttribute('data-touch') || hit.id === 'touchDrift') return;
        this.uiClick();
      },
      { capture: true },
    );
  }

  private init(): void {
    if (this.ctx) return;

    let ctx: AudioContext;
    try {
      ctx = new AudioContext();
    } catch {
      return;
    }
    this.ctx = ctx;

    const master = ctx.createGain();
    master.gain.value = 0.55;
    master.connect(ctx.destination);
    this.master = master;

    // ---- 噪声缓冲（胎噪 / 风噪 / 小喷共用） ----
    const len = Math.floor(ctx.sampleRate * 2);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    this.noiseBuffer = buf;

    // ---- 引擎 ----
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.value = 70;

    const osc2 = ctx.createOscillator();
    osc2.type = 'square';
    osc2.frequency.value = 106;
    osc2.detune.value = 6;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 900;
    filter.Q.value = 1.1;

    const engineGain = ctx.createGain();
    engineGain.gain.value = 0.05;

    osc.connect(filter);
    osc2.connect(filter);
    filter.connect(engineGain);
    engineGain.connect(master);
    osc.start();
    osc2.start();

    this.engineOsc = osc;
    this.engineOsc2 = osc2;
    this.engineFilter = filter;
    this.engineGain = engineGain;

    // ---- 漂移胎噪 ----
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1500;
    bp.Q.value = 7;

    const sg = ctx.createGain();
    sg.gain.value = 0;

    src.connect(bp);
    bp.connect(sg);
    sg.connect(master);
    src.start();

    this.screechFilter = bp;
    this.screechGain = sg;

    // ---- 风噪 ----
    const src2 = ctx.createBufferSource();
    src2.buffer = buf;
    src2.loop = true;

    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 800;

    const wg = ctx.createGain();
    wg.gain.value = 0;

    src2.connect(hp);
    hp.connect(wg);
    wg.connect(master);
    src2.start();

    this.windGain = wg;
  }

  /** 单音：8 ms 起音、指数衰减；给 slideTo 时做滑音。 */
  private note(
    freq: number,
    delay: number,
    dur: number,
    opts: { type?: OscillatorType; gain?: number; slideTo?: number } = {},
  ): void {
    const ctx = this.ctx;
    const master = this.master;
    if (!ctx || !master) return;

    const t = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    osc.type = opts.type ?? 'triangle';
    osc.frequency.setValueAtTime(freq, t);
    if (opts.slideTo) osc.frequency.exponentialRampToValueAtTime(opts.slideTo, t + dur);

    const g = ctx.createGain();
    const peak = opts.gain ?? 0.1;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + Math.min(0.008, dur * 0.4));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    osc.connect(g);
    g.connect(master);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  }

  /** 一段滤波噪声：默认带通，sweepTo 让中心频率随时间滑动。 */
  private noiseBurst(
    delay: number,
    dur: number,
    freq: number,
    opts: { type?: BiquadFilterType; q?: number; gain?: number; sweepTo?: number } = {},
  ): void {
    const ctx = this.ctx;
    const master = this.master;
    const buf = this.noiseBuffer;
    if (!ctx || !master || !buf) return;

    const t = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;

    const filter = ctx.createBiquadFilter();
    filter.type = opts.type ?? 'bandpass';
    filter.frequency.setValueAtTime(freq, t);
    if (opts.sweepTo) filter.frequency.exponentialRampToValueAtTime(opts.sweepTo, t + dur);
    filter.Q.value = opts.q ?? 1;

    const g = ctx.createGain();
    const peak = opts.gain ?? 0.1;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + Math.min(0.012, dur * 0.4));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    src.connect(filter);
    filter.connect(g);
    g.connect(master);
    // 随机起点：连续触发时不会每次都放同一段噪声，听感不重复
    src.start(t, Math.random() * 1.5);
    src.stop(t + dur + 0.02);
  }

  /** 一次性音效的节流：gap 秒内重复调用只响第一次。 */
  private canPlay(gap: number): boolean {
    if (!this.ctx) return false;
    if (this.ctx.currentTime - this.lastLapAt < gap) return false;
    this.lastLapAt = this.ctx.currentTime;
    return true;
  }

  /** 倒计时：3 / 2 / 1 各一声，GO 更亮更长。 */
  countdown(step: number | 'go'): void {
    if (step === 'go') {
      this.note(880, 0, 0.45, { type: 'square', gain: 0.055 });
      this.note(1320, 0.01, 0.5, { type: 'triangle', gain: 0.07, slideTo: 1400 });
      this.noiseBurst(0, 0.35, 900, { gain: 0.05, sweepTo: 2600, q: 0.9 });
      return;
    }
    // 三声同音高、干脆利落；不叠噪声，免得和引擎低鸣糊在一起
    this.note(720, 0, 0.11, { type: 'square', gain: 0.05 });
    this.note(1080, 0, 0.09, { type: 'sine', gain: 0.028 });
  }

  /** 加速带：比漂移小喷更「硬」，一声金属弹片 + 快速上扬的气流。 */
  boostPad(): void {
    if (!this.ctx) return;
    // update() 里靠这个时间戳压掉同一帧的通用小喷声，避免两层叠在一起
    this.lastBoostPad = this.ctx.currentTime;
    this.noiseBurst(0, 0.32, 900, { gain: 0.14, sweepTo: 4200, q: 1.2 });
    this.note(320, 0, 0.24, { type: 'square', gain: 0.045, slideTo: 980 });
    this.note(1560, 0.015, 0.1, { type: 'sine', gain: 0.045, slideTo: 2100 });
  }

  /** 撞墙 / 撞车：低频闷响 + 短促沙土噪声，强度 0..1。 */
  impact(strength: number): void {
    if (!this.ctx) return;
    const amp = Math.min(1, Math.max(0, strength));
    if (amp < 0.12) return;

    this.note(120, 0, 0.2, { type: 'sine', gain: 0.14 * amp, slideTo: 44 });
    this.noiseBurst(0, 0.15, 1100, { type: 'lowpass', gain: 0.12 * amp, sweepTo: 320 });
    // 高速撞墙多一层金属刮擦；低速剐蹭就只是一声闷响
    if (amp > 0.45) {
      this.noiseBurst(0.01, 0.26, 2400, { q: 2.2, gain: 0.05 * amp, sweepTo: 1200 });
    }
  }

  /** 过圈：两声轻快的上行提示音。 */
  lap(): void {
    if (!this.canPlay(0.3)) return;
    this.note(880, 0, 0.14, { gain: 0.07 });
    this.note(1318.5, 0.1, 0.3, { gain: 0.07 });
  }

  /** 进入最后一圈：三声更急的上行音，和普通过圈区分开。 */
  finalLap(): void {
    if (!this.canPlay(0.3)) return;
    this.note(784, 0, 0.12, { type: 'square', gain: 0.045 });
    this.note(988, 0.11, 0.12, { type: 'square', gain: 0.045 });
    this.note(1318.5, 0.22, 0.34, { gain: 0.07 });
  }

  /** 冲线：一小段大调琶音，尾巴拖长一点。 */
  finish(): void {
    if (!this.canPlay(0.5)) return;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((f, i) => this.note(f, i * 0.09, 0.5 - i * 0.05, { gain: 0.075 }));
    this.note(1567.98, 0.36, 0.55, { gain: 0.05 });
    this.noiseBurst(0.34, 0.4, 3200, { q: 1.4, gain: 0.03, sweepTo: 5200 });
  }

  /** 界面点击：非常轻的一声短促提示，不抢引擎声。 */
  uiClick(): void {
    if (!this.ctx || this.ctx.currentTime - this.lastUiAt < 0.05) return;
    this.lastUiAt = this.ctx.currentTime;
    this.note(1180 + Math.random() * 140, 0, 0.045, { type: 'sine', gain: 0.032 });
    this.note(590, 0, 0.04, { type: 'sine', gain: 0.018 });
  }

  // ---------------- 道具音效 ----------------

  /** 撞到道具箱：清脆的两声上行提示。 */
  itemPick(): void {
    if (!this.canPlay(0.12)) return;
    this.note(1046.5, 0, 0.09, { type: 'triangle', gain: 0.06 });
    this.note(1568, 0.07, 0.14, { type: 'triangle', gain: 0.055, slideTo: 1760 });
  }

  /** 放出道具：短促的气流 + 一点金属感。 */
  itemUse(): void {
    if (!this.canPlay(0.12)) return;
    this.noiseBurst(0, 0.2, 600, { gain: 0.09, sweepTo: 2600, q: 1 });
    this.note(300, 0, 0.12, { type: 'square', gain: 0.035, slideTo: 720 });
  }

  /** 被道具打中：闷响 + 一串下滑噪声，和撞墙区分开。 */
  itemHit(): void {
    if (!this.canPlay(0.2)) return;
    this.note(200, 0, 0.28, { type: 'sawtooth', gain: 0.07, slideTo: 60 });
    this.noiseBurst(0, 0.3, 1600, { gain: 0.09, sweepTo: 240, q: 0.8 });
  }

  /** 护盾挡下：清脆的金属「叮」。 */
  itemBlock(): void {
    if (!this.canPlay(0.12)) return;
    this.note(1760, 0, 0.18, { type: 'sine', gain: 0.06, slideTo: 2200 });
    this.note(2637, 0.02, 0.12, { type: 'sine', gain: 0.03 });
  }

  private boostSound(): void {
    const ctx = this.ctx;
    const master = this.master;
    const buf = this.noiseBuffer;
    if (!ctx || !master || !buf) return;

    const t = ctx.currentTime;

    const src = ctx.createBufferSource();
    src.buffer = buf;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.3;
    bp.frequency.setValueAtTime(480, t);
    bp.frequency.exponentialRampToValueAtTime(3600, t + 0.34);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.2, t + 0.035);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.46);

    src.connect(bp);
    bp.connect(g);
    g.connect(master);
    src.start(t);
    src.stop(t + 0.5);

    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(190, t);
    o.frequency.exponentialRampToValueAtTime(880, t + 0.24);

    const og = ctx.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.075, t + 0.02);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);

    o.connect(og);
    og.connect(master);
    o.start(t);
    o.stop(t + 0.34);
  }

  /** 落地闷响：低频下坠 + 短促的沙土噪声，强度 0..1 */
  land(impact: number): void {
    const ctx = this.ctx;
    const master = this.master;
    const buf = this.noiseBuffer;
    if (!ctx || !master || !buf) return;

    const amp = Math.min(1, Math.max(0, impact));
    if (amp < 0.04) return;
    const t = ctx.currentTime;

    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(130, t);
    o.frequency.exponentialRampToValueAtTime(40, t + 0.2);
    const og = ctx.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.16 * amp, t + 0.012);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
    o.connect(og);
    og.connect(master);
    o.start(t);
    o.stop(t + 0.34);

    const src = ctx.createBufferSource();
    src.buffer = buf;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900, t);
    lp.frequency.exponentialRampToValueAtTime(240, t + 0.26);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.085 * amp, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.34);
    src.connect(lp);
    lp.connect(g);
    g.connect(master);
    src.start(t);
    src.stop(t + 0.36);
  }

  update(_dt: number, s: AudioState): void {
    const ctx = this.ctx;
    if (!ctx || !this.engineOsc || !this.engineGain) return;

    const t = ctx.currentTime;
    const ratio = Math.min(1, Math.max(0, s.speed / s.maxSpeed));
    const boosting = s.boostTimer > 0;

    const baseF = 62 + ratio * 128 + (boosting ? 26 : 0);
    this.engineOsc.frequency.setTargetAtTime(baseF, t, 0.06);
    if (this.engineOsc2) this.engineOsc2.frequency.setTargetAtTime(baseF * 1.51, t, 0.06);
    if (this.engineFilter) {
      this.engineFilter.frequency.setTargetAtTime(620 + ratio * 2100 + (boosting ? 900 : 0), t, 0.08);
    }

    const engineVol = 0.045 + ratio * 0.07 + (s.throttle > 0 ? 0.018 : 0);
    this.engineGain.gain.setTargetAtTime(engineVol, t, 0.08);

    if (this.screechGain && this.screechFilter) {
      const screech = s.drifting ? Math.min(1, Math.abs(Math.sin(s.slip)) * 1.7) : 0;
      this.screechGain.gain.setTargetAtTime(screech * 0.095, t, 0.05);
      this.screechFilter.frequency.setTargetAtTime(1150 + ratio * 1000, t, 0.1);
    }

    if (this.windGain) {
      this.windGain.gain.setTargetAtTime(ratio * ratio * 0.05, t, 0.15);
    }

    if (s.boostTimer > 0.05 && this.lastBoost <= 0.05 && t - this.lastBoostPad > 0.25) {
      this.boostSound();
    }
    this.lastBoost = s.boostTimer;
  }

  /**
   * 离开比赛（回到菜单 / 选图）时整车声音淡出。
   * 菜单里主循环会提前 return，不再调用 update()，循环音的增益会一直停在
   * 上一帧的值——必须显式收回去，否则引擎声会一直在选图界面里响。
   */
  silence(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime;
    this.engineGain?.gain.setTargetAtTime(0, t, 0.1);
    this.screechGain?.gain.setTargetAtTime(0, t, 0.08);
    this.windGain?.gain.setTargetAtTime(0, t, 0.12);
    this.lastBoost = 0;
  }

  toggleMute(): boolean {
    this.muted = !this.muted;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.muted ? 0 : 0.55, this.ctx.currentTime, 0.03);
    }
    return this.muted;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  dispose(): void {
    if (this.ctx) void this.ctx.close();
    this.ctx = null;
  }
}
