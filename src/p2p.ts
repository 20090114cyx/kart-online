/**
 * P2P 直连（WebRTC DataChannel）。
 *
 * 房间仍然由房间服务器管理，只把游戏数据（输入 / 快照）改走浏览器之间的直连：
 *  - 客机当 offerer（由它创建 data channel），房主当 answerer；
 *  - offer / answer / ICE 通过房间服务器转发（信令），不经过公网中继；
 *  - 两条 data channel：`ctrl` 可靠有序（输入、开始、重开），`state` 不可靠无序（快照）；
 *  - 连不上（对称 NAT 等）就由调用方继续用服务器中继，不影响能玩。
 */

export type P2PRole = 'offerer' | 'answerer';

export interface P2PSignal {
  kind: 'offer' | 'answer' | 'ice';
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
}

export interface P2POptions {
  role: P2PRole;
  /** 把信令交给房间服务器转发 */
  sendSignal: (signal: P2PSignal) => void;
  onOpen: () => void;
  onData: (channel: 'ctrl' | 'state', data: Record<string, unknown>) => void;
  onFail: (reason: string) => void;
  timeoutMs?: number;
}

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export class P2PLink {
  private pc: RTCPeerConnection;
  private ctrl: RTCDataChannel | null = null;
  private state: RTCDataChannel | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private timer: number | null = null;
  private finished = false;
  private opened = false;

  constructor(private readonly opts: P2POptions) {
    this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.pc.addEventListener('icecandidate', (event) => {
      if (!event.candidate || this.finished) return;
      this.opts.sendSignal({ kind: 'ice', candidate: event.candidate.toJSON() });
    });
    this.pc.addEventListener('connectionstatechange', () => {
      const state = this.pc.connectionState;
      if (state === 'failed') this.fail('直连失败');
    });

    if (opts.role === 'offerer') {
      this.attach(this.pc.createDataChannel('ctrl', { ordered: true }));
      this.attach(this.pc.createDataChannel('state', { ordered: false, maxRetransmits: 0 }));
      void this.makeOffer();
    } else {
      this.pc.addEventListener('datachannel', (event) => this.attach(event.channel));
    }

    this.timer = window.setTimeout(() => {
      if (!this.opened) this.fail('直连超时');
    }, opts.timeoutMs ?? 12000);
  }

  get open(): boolean {
    return !this.finished && this.opened;
  }

  /** 可靠通道：输入、重开等不能丢的消息 */
  sendCtrl(message: unknown): boolean {
    if (!this.ctrl || this.ctrl.readyState !== 'open') return false;
    try {
      this.ctrl.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /** 不可靠通道：快照（丢一帧无所谓，但不能被队头阻塞） */
  sendState(message: unknown): boolean {
    if (!this.state || this.state.readyState !== 'open') return false;
    try {
      this.state.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  async handleSignal(signal: P2PSignal): Promise<void> {
    if (this.finished) return;
    try {
      if (signal.kind === 'offer' && signal.sdp) {
        await this.pc.setRemoteDescription(signal.sdp);
        await this.flushIce();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        if (answer.sdp) this.opts.sendSignal({ kind: 'answer', sdp: answer });
      } else if (signal.kind === 'answer' && signal.sdp) {
        if (this.pc.signalingState === 'have-local-offer') {
          await this.pc.setRemoteDescription(signal.sdp);
          await this.flushIce();
        }
      } else if (signal.kind === 'ice' && signal.candidate) {
        if (this.pc.remoteDescription) {
          await this.pc.addIceCandidate(signal.candidate);
        } else {
          this.pendingIce.push(signal.candidate);
        }
      }
    } catch (err) {
      this.fail(err instanceof Error ? err.message : '信令处理失败');
    }
  }

  close(): void {
    if (this.finished) return;
    this.finished = true;
    this.opened = false;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.ctrl?.close();
    this.state?.close();
    this.ctrl = null;
    this.state = null;
    this.pc.close();
  }

  private async makeOffer(): Promise<void> {
    try {
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      if (offer.sdp) this.opts.sendSignal({ kind: 'offer', sdp: offer });
    } catch (err) {
      this.fail(err instanceof Error ? err.message : '创建直连失败');
    }
  }

  private async flushIce(): Promise<void> {
    const queued = this.pendingIce;
    this.pendingIce = [];
    for (const candidate of queued) {
      try {
        await this.pc.addIceCandidate(candidate);
      } catch {
        // 单个 candidate 失败不影响整体
      }
    }
  }

  private attach(channel: RTCDataChannel): void {
    const kind = channel.label === 'state' ? 'state' : 'ctrl';
    if (kind === 'state') this.state = channel;
    else this.ctrl = channel;

    channel.addEventListener('open', () => this.markOpen());
    channel.addEventListener('message', (event) => {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (data && typeof data === 'object') this.opts.onData(kind, data);
    });
    channel.addEventListener('close', () => {
      if (this.opened) this.fail('直连断开');
    });
  }

  private markOpen(): void {
    if (this.finished || this.opened) return;
    if (!this.ctrl || this.ctrl.readyState !== 'open') return;
    this.opened = true;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.opts.onOpen();
  }

  private fail(reason: string): void {
    if (this.finished) return;
    this.close();
    this.opts.onFail(reason);
  }
}
