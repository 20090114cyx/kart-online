/**
 * 房间码联机客户端。
 *
 * 分工：
 *  - 服务器只做房间管理和消息中继；
 *  - 房主客户端跑完整物理，按 30 Hz 发快照；
 *  - 客机把本地输入发给房主，接收快照并做本地预测 / 远端插值。
 */

import { P2PLink, type P2PSignal } from './p2p';

export type NetLink = 'relay' | 'p2p';

export interface NetPlayer {
  id: string;
  name: string;
  slot: number;
}

export interface NetInput {
  throttle: number;
  brake: number;
  steer: number;
  drift: boolean;
}

export interface NetRoomInfo {
  code: string;
  selfId: string;
  hostId: string;
  players: NetPlayer[];
  state: 'lobby' | 'racing';
}

export interface NetStart {
  trackId: string;
  players: NetPlayer[];
  hostId: string;
  /** 房主选择的玩法：true = 道具赛 */
  items?: boolean;
}

/** 房主每 30 Hz 广播的一台车状态。 */
export interface NetKartSnapshot {
  x: number;
  y: number;
  z: number;
  /** heading，弧度 */
  h: number;
  /** 速度 m/s */
  speed: number;
  /** 速度 km/h（HUD 用） */
  kmh: number;
  charge: number;
  drift: boolean;
  boost: number;
  boostTimer: number;
  slip: number;
  grounded: boolean;
  pitch: number;
  lap: number;
  progress: number;
  finished: boolean;
  finishTime: number;
  finishRank: number;
  lapTime: number;
  bestTime: number;
  /** 道具槽：0 = 空，1..6 = 道具 ID */
  item: number;
  /** 护盾剩余秒数 */
  shield: number;
  /** 被道具减速的剩余秒数 */
  slow: number;
  /** 打滑 / 眩晕剩余秒数 */
  stun: number;
}

/** 房主权威快照。karts 的顺序与客户端 racers 数组一致。 */
export interface NetSnapshot {
  tick: number;
  time: number;
  state: 'countdown' | 'racing' | 'finished';
  countdown: number;
  laps: number;
  karts: NetKartSnapshot[];
  /** 房主回显的客机输入时间戳（客机用它算 输入→房主→本机 的往返） */
  echoTs?: number;
  /** 道具箱存活掩码：bit i = 第 i 个箱子还在 */
  boxes?: number;
}

type RoomHandler = (room: NetRoomInfo) => void;
type StartHandler = (msg: NetStart) => void;
type InputHandler = (id: string, input: NetInput, seq: number, ts: number) => void;
type StateHandler = (snapshot: NetSnapshot) => void;
type PongHandler = (ts: number) => void;
type UseItemHandler = (id: string) => void;
type VoidHandler = () => void;
type MessageHandler = (message: string) => void;
type CloseHandler = (wasInRoom: boolean) => void;
export interface NetConnectOptions {
  /** 首次连接失败后再重试几次（Render 免费档冷启动要几十秒）。 */
  retries?: number;
  /** 每次重试前回调，用来在大厅显示「服务器唤醒中…」。 */
  onRetry?: (attempt: number, delayMs: number) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

export class NetClient {
  selfId = '';
  code = '';
  hostId = '';
  players: NetPlayer[] = [];
  roomState: 'idle' | 'lobby' | 'racing' = 'idle';

  onRoom: RoomHandler | null = null;
  onStart: StartHandler | null = null;
  onInput: InputHandler | null = null;
  onState: StateHandler | null = null;
  onPong: PongHandler | null = null;
  onUseItem: UseItemHandler | null = null;
  onRestart: VoidHandler | null = null;
  onRequestRestart: VoidHandler | null = null;
  onRoomClosed: MessageHandler | null = null;
  onError: MessageHandler | null = null;
  onClose: CloseHandler | null = null;
  /** 数据通道变化：relay = 走服务器中继，p2p = 浏览器直连 */
  onLink: ((link: NetLink) => void) | null = null;

  /** 当前游戏数据走哪条路 */
  link: NetLink = 'relay';
  /** 直连状态，UI 用来提示「正在打洞 / 已直连 / 改走中继」 */
  p2pState: 'idle' | 'connecting' | 'open' | 'failed' = 'idle';

  private p2p: P2PLink | null = null;
  private lastStateTick = 0;

  private ws: WebSocket | null = null;
  private opening: Promise<void> | null = null;
  private closedByUs = false;

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** 是否正在建立连接（含重试等待）。 */
  get connecting(): boolean {
    return this.opening !== null;
  }

  get isHost(): boolean {
    return this.selfId !== '' && this.selfId === this.hostId;
  }

  get inRoom(): boolean {
    return this.roomState !== 'idle';
  }

  /** 连接 /ws（Vite 代理到房间服务器）。重复调用复用同一个连接。 */
  connect(options: NetConnectOptions = {}): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.opening) return this.opening;

    const retries = Math.max(0, options.retries ?? 0);
    this.closedByUs = false;

    this.opening = (async () => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await this.openSocket();
          return;
        } catch (err) {
          if (attempt >= retries || this.closedByUs) throw err;
          const delay = Math.min(5000, 700 * 2 ** attempt);
          options.onRetry?.(attempt + 1, delay);
          await sleep(delay);
          if (this.closedByUs) throw err;
        }
      }
    })().finally(() => {
      this.opening = null;
    });

    return this.opening;
  }

  /** 建一条 WebSocket；失败或掉线由调用方决定是否重试。 */
  private openSocket(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/ws`;
      let opened = false;

      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        reject(new Error('无法创建 WebSocket 连接'));
        return;
      }
      this.ws = ws;

      ws.addEventListener('open', () => {
        opened = true;
        resolve();
      });

      ws.addEventListener('message', (event) => {
        this.handleMessage(event.data);
      });

      ws.addEventListener('error', () => {
        // 没打开就报错 = 连不上（服务器没起 / 免费档休眠中）
        if (!opened) reject(new Error('无法连接房间服务器'));
      });

      ws.addEventListener('close', () => {
        const wasInRoom = this.roomState !== 'idle';
        if (this.ws === ws) this.ws = null;
        this.resetRoom();
        if (!opened) {
          reject(new Error('无法连接房间服务器'));
          return;
        }
        const intentional = this.closedByUs;
        this.closedByUs = false;
        if (!intentional) this.onClose?.(wasInRoom);
      });
    });
  }

  async createRoom(name: string): Promise<void> {
    await this.connect();
    this.send({ t: 'create', name: cleanName(name) });
  }

  async joinRoom(code: string, name: string): Promise<void> {
    await this.connect();
    const normalized = code.trim().toUpperCase();
    if (normalized.length !== 4) throw new Error('房间码是 4 位');
    this.send({ t: 'join', code: normalized, name: cleanName(name) });
  }

  /** 离开房间但保持 WebSocket，方便回到大厅后立刻再创建 / 加入。 */
  leave(): void {
    if (this.inRoom) this.send({ t: 'leave' });
    this.resetRoom();
  }

  start(trackId: string, items = false): void {
    this.send({ t: 'start', trackId, items });
  }

  sendInput(input: NetInput, seq: number, ts = 0): void {
    // 直连建立后输入直接打给房主，不再绕服务器
    if (this.p2p?.open && this.p2p.sendCtrl({ t: 'input', id: this.selfId, input, seq, ts })) return;
    this.send({ t: 'input', input, seq, ts });
  }

  /** 客机请求使用道具；房主验证后执行，客机自己不能加状态。 */
  useItem(): void {
    if (this.p2p?.open && this.p2p.sendCtrl({ t: 'useItem', id: this.selfId })) return;
    this.send({ t: 'useItem' });
  }

  /** 测 本机 ↔ 服务器 往返：服务器原样回显 ts。 */
  ping(ts: number): void {
    this.send({ t: 'ping', ts });
  }

  sendState(state: NetSnapshot): void {
    // 快照走不可靠通道：丢一帧无所谓，但不能被队头阻塞
    if (this.p2p?.open && this.p2p.sendState({ t: 'state', state })) return;
    this.send({ t: 'state', state });
  }

  restart(): void {
    this.send({ t: 'restart' });
  }

  requestRestart(): void {
    this.send({ t: 'requestRestart' });
  }

  disconnect(): void {
    this.closedByUs = true;
    this.resetRoom();
    this.ws?.close();
    this.ws = null;
    this.opening = null;
  }

  private resetRoom(): void {
    this.stopP2P();
    this.p2pState = 'idle';
    this.lastStateTick = 0;
    this.selfId = '';
    this.code = '';
    this.hostId = '';
    this.players = [];
    this.roomState = 'idle';
  }

  private send(message: unknown): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(message));
  }

  private handleMessage(raw: unknown): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(raw)) as Record<string, unknown>;
    } catch {
      return;
    }
    this.dispatch(msg);
  }

  /** 服务器消息和 P2P 数据通道消息走同一套处理逻辑。 */
  private dispatch(msg: Record<string, unknown>): void {
    switch (msg.t) {
      case 'room': {
        const room = msg as unknown as NetRoomInfo;
        const playerCount = Array.isArray(room.players) ? room.players.length : 0;
        const previous = this.players.length;
        this.selfId = room.selfId;
        this.code = room.code;
        this.hostId = room.hostId;
        this.players = Array.isArray(room.players) ? room.players : [];
        this.roomState = room.state === 'racing' ? 'racing' : 'lobby';
        this.onRoom?.(room);
        this.syncP2P(playerCount, previous);
        break;
      }
      case 'signal': {
        const data = msg.data as P2PSignal | undefined;
        if (data) void this.handleSignal(data);
        break;
      }
      case 'start': {
        this.roomState = 'racing';
        this.lastStateTick = 0;
        this.onStart?.(msg as unknown as NetStart);
        break;
      }
      case 'input': {
        const input = msg.input as NetInput | undefined;
        if (input) {
          this.onInput?.(String(msg.id ?? ''), input, Number(msg.seq ?? 0), Number(msg.ts ?? 0));
        }
        break;
      }
      case 'pong':
        this.onPong?.(Number(msg.ts ?? 0));
        break;
      case 'useItem':
        this.onUseItem?.(String(msg.id ?? ''));
        break;
      case 'state': {
        const state = msg.state as NetSnapshot | undefined;
        if (!state || !Array.isArray(state.karts)) break;
        // 直连的不可靠通道会乱序到达，丢掉比上一帧旧的快照
        const tick = Number(state.tick ?? 0);
        if (tick > 0) {
          if (tick <= this.lastStateTick) break;
          this.lastStateTick = tick;
        }
        this.onState?.(state);
        break;
      }
      case 'restart':
        this.lastStateTick = 0;
        this.onRestart?.();
        break;
      case 'requestRestart':
        this.onRequestRestart?.();
        break;
      case 'roomClosed':
        this.resetRoom();
        this.onRoomClosed?.(String(msg.reason ?? '房间已关闭'));
        break;
      case 'error':
        this.onError?.(String(msg.message ?? '联机出错'));
        break;
      default:
        break;
    }
  }

  // ---------------- P2P 直连 ----------------

  /** 房间里凑够两个人就开始打洞；人走了就收掉。 */
  private syncP2P(playerCount: number, previousCount: number): void {
    if (playerCount < 2) {
      if (previousCount >= 2) {
        this.stopP2P();
        this.p2pState = 'idle';
      }
      return;
    }
    if (this.p2p || this.p2pState === 'connecting' || this.p2pState === 'open') return;
    if (this.p2pState === 'failed') return;
    // 客机发起（由它建数据通道），房主被动应答
    this.startP2P(this.isHost ? 'answerer' : 'offerer');
  }

  private startP2P(role: 'offerer' | 'answerer'): void {
    this.p2p?.close();
    this.p2pState = 'connecting';
    let link: P2PLink;
    try {
      link = new P2PLink({
        role,
        sendSignal: (signal) => this.send({ t: 'signal', data: signal }),
        onOpen: () => {
          if (this.p2p !== link) return;
          this.setLink('p2p');
          this.p2pState = 'open';
        },
        onData: (_channel, data) => {
          if (this.p2p !== link) return;
          this.dispatch(data);
        },
        onFail: (_reason) => {
          if (this.p2p !== link) return;
          this.p2p = null;
          this.p2pState = 'failed';
          this.setLink('relay');
        },
      });
    } catch {
      // 浏览器不支持 / 被安全策略禁用：安静退回服务器中继
      this.p2p = null;
      this.p2pState = 'failed';
      this.setLink('relay');
      return;
    }
    this.p2p = link;
  }

  private async handleSignal(signal: P2PSignal): Promise<void> {
    // 房主收到客机的 offer 才开始建连
    if (!this.p2p) {
      if (signal.kind !== 'offer') return;
      this.startP2P('answerer');
    }
    await this.p2p?.handleSignal(signal);
  }

  private stopP2P(): void {
    this.p2p?.close();
    this.p2p = null;
    this.setLink('relay');
  }

  private setLink(link: NetLink): void {
    if (this.link === link) return;
    this.link = link;
    this.onLink?.(link);
  }
}

function cleanName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '玩家';
  return Array.from(trimmed).slice(0, 8).join('');
}
