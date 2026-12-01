/**
 * WebRTC 信令转发自动化测试（黑盒，不改服务器源码）。
 *
 * 运行：node server/test-signal.mjs
 * 方式：脚本自行 spawn server/room-server.mjs（PORT=8792），结束时只 kill 自己拉起的子进程。
 *
 * 覆盖用例：
 *   1  客机 offer 原样转给房主（from = 客机 id）
 *   2  房主 answer 原样转给客机
 *   3  ICE candidate 原样转发
 *   4  不认识的 kind（hack）不转发
 *   5  信号不会回显给发送者自己
 *   6  别的房间的客户端收不到信号
 *   7  不在房间时发信号不报错、服务器不崩
 *   8  data 缺失 / 不是对象时不崩，之后 ping 仍然正常
 */

import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const PORT = 8792;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;
const HEALTH_URL = `http://127.0.0.1:${PORT}/healthz`;
const TIMEOUT_MS = 4000;
const SERVER_START_TIMEOUT_MS = 8000;
const SERVER_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SERVER_PATH = resolve(SERVER_DIR, 'server', 'room-server.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

const results = [];

async function testCase(name, fn) {
  try {
    const detail = (await fn()) || '';
    results.push({ name, ok: true, detail });
  } catch (err) {
    const reason = err && err.message ? err.message : String(err);
    results.push({ name, ok: false, detail: reason });
  }
}

const openClients = new Set();

class Client {
  constructor(label) {
    this.label = label;
    this.ws = null;
    this.messages = [];
    this.listeners = new Set();
    this.selfId = null;
    this.code = null;
  }

  static async connect(label) {
    const c = new Client(label);
    await c.open();
    return c;
  }

  open() {
    return new Promise((resolveOpen, rejectOpen) => {
      const ws = new WebSocket(WS_URL);
      this.ws = ws;
      const timer = setTimeout(() => rejectOpen(new Error(`${this.label}: 连接超时`)), TIMEOUT_MS);

      ws.on('open', () => {
        clearTimeout(timer);
        openClients.add(this);
        resolveOpen();
      });

      ws.on('error', (err) => {
        clearTimeout(timer);
        rejectOpen(new Error(`${this.label}: ${err.message}`));
      });

      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        let msg;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        this.messages.push(msg);
        if (msg && msg.t === 'room') {
          this.selfId = msg.selfId;
          this.code = msg.code;
        }
        for (const fn of [...this.listeners]) fn(msg);
      });
    });
  }

  send(obj) {
    assert(this.ws && this.ws.readyState === WebSocket.OPEN, `${this.label}: 连接未打开`);
    this.ws.send(JSON.stringify(obj));
  }

  mark() {
    return this.messages.length;
  }

  waitFor(pred, { timeout = TIMEOUT_MS, label = '消息', since = 0 } = {}) {
    for (let i = since; i < this.messages.length; i++) {
      if (pred(this.messages[i])) return Promise.resolve(this.messages[i]);
    }
    return new Promise((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        this.listeners.delete(onMsg);
        rejectMsg(new Error(`${this.label}: 等待 ${label} 超时`));
      }, timeout);
      const onMsg = () => {
        for (let i = since; i < this.messages.length; i++) {
          if (pred(this.messages[i])) {
            clearTimeout(timer);
            this.listeners.delete(onMsg);
            resolveMsg(this.messages[i]);
            return;
          }
        }
      };
      this.listeners.add(onMsg);
    });
  }

  signalsSince(since) {
    return this.messages.slice(since).filter((m) => m && m.t === 'signal');
  }

  async close() {
    openClients.delete(this);
    const ws = this.ws;
    this.ws = null;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise((done) => {
      const t = setTimeout(done, 400);
      ws.once('close', () => {
        clearTimeout(t);
        done();
      });
      try {
        ws.close();
      } catch {
        clearTimeout(t);
        done();
      }
    });
  }
}

async function closeAllClients() {
  for (const c of [...openClients]) await c.close();
}

let child = null;

async function startServer() {
  child = spawn(process.execPath, [SERVER_PATH], {
    cwd: SERVER_DIR,
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
  });
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(HEALTH_URL);
      if (res.ok) return;
    } catch {
      // 还没起来
    }
    await sleep(120);
  }
  throw new Error('房间服务器启动超时');
}

async function stopServer() {
  if (!child) return;
  const proc = child;
  child = null;
  if (proc.exitCode !== null) return;
  await new Promise((done) => {
    const t = setTimeout(done, 1500);
    proc.once('exit', () => {
      clearTimeout(t);
      done();
    });
    proc.kill();
  });
}

async function main() {
  await startServer();

  const host = await Client.connect('房主A');
  host.send({ t: 'create', name: 'A' });
  await host.waitFor((m) => m.t === 'room' && m.selfId);
  const code = host.code;
  const hostId = host.selfId;

  const guest = await Client.connect('客机B');
  guest.send({ t: 'join', code, name: 'B' });
  await guest.waitFor((m) => m.t === 'room' && m.selfId);
  const guestId = guest.selfId;

  const offer = { kind: 'offer', sdp: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' } };
  const answer = { kind: 'answer', sdp: { type: 'answer', sdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n' } };
  const ice = { kind: 'ice', candidate: { candidate: 'candidate:1 1 udp 2122260223 192.168.1.9 54321 typ host', sdpMid: '0' } };

  await testCase('1 客机 offer 原样转给房主', async () => {
    const from = host.mark();
    guest.send({ t: 'signal', data: offer });
    const msg = await host.waitFor((m) => m.t === 'signal', { since: from, label: 'offer' });
    assert(msg.from === guestId, `from 应为 ${guestId}，实际 ${msg.from}`);
    assert(msg.data && msg.data.kind === 'offer', 'kind 应为 offer');
    assert(msg.data.sdp.sdp === offer.sdp.sdp, 'SDP 内容被改动');
  });

  await testCase('2 房主 answer 原样转给客机', async () => {
    const from = guest.mark();
    host.send({ t: 'signal', data: answer });
    const msg = await guest.waitFor((m) => m.t === 'signal', { since: from, label: 'answer' });
    assert(msg.from === hostId, `from 应为 ${hostId}，实际 ${msg.from}`);
    assert(msg.data.kind === 'answer', 'kind 应为 answer');
    assert(msg.data.sdp.sdp === answer.sdp.sdp, 'SDP 内容被改动');
  });

  await testCase('3 ICE candidate 原样转发', async () => {
    const from = host.mark();
    guest.send({ t: 'signal', data: ice });
    const msg = await host.waitFor((m) => m.t === 'signal', { since: from, label: 'ice' });
    assert(msg.data.kind === 'ice', 'kind 应为 ice');
    assert(msg.data.candidate.candidate === ice.candidate.candidate, 'candidate 内容被改动');
    assert(msg.data.candidate.sdpMid === '0', 'sdpMid 丢失');
  });

  await testCase('4 未知 kind 不转发', async () => {
    const from = host.mark();
    guest.send({ t: 'signal', data: { kind: 'hack', payload: 1 } });
    await sleep(350);
    assert(host.signalsSince(from).length === 0, '未知 kind 被转发了');
  });

  await testCase('5 信号不回显给发送者', async () => {
    const from = guest.mark();
    guest.send({ t: 'signal', data: { kind: 'ice', candidate: { candidate: 'candidate:9 1 udp 1 10.0.0.2 1 typ host' } } });
    await host.waitFor((m) => m.t === 'signal', { since: 0, label: 'ice 二次转发' });
    assert(guest.signalsSince(from).length === 0, '发送者收到了自己的信号');
  });

  const other = await Client.connect('陌生人C');
  await testCase('6 别的房间收不到信号', async () => {
    other.send({ t: 'create', name: 'C' });
    await other.waitFor((m) => m.t === 'room' && m.selfId);
    const from = other.mark();
    guest.send({ t: 'signal', data: offer });
    await sleep(350);
    assert(other.signalsSince(from).length === 0, '信号串到了别的房间');
  });

  await testCase('7 不在房间发信号不报错', async () => {
    const stranger = await Client.connect('路人D');
    const from = stranger.mark();
    stranger.send({ t: 'signal', data: offer });
    stranger.send({ t: 'ping', ts: 123 });
    const pong = await stranger.waitFor((m) => m.t === 'pong', { since: from, label: 'pong' });
    assert(pong.ts === 123, '服务器状态异常');
    await stranger.close();
  });

  await testCase('8 data 缺失 / 非对象时不崩', async () => {
    const from = host.mark();
    guest.send({ t: 'signal' });
    guest.send({ t: 'signal', data: 'not-an-object' });
    guest.send({ t: 'signal', data: [1, 2, 3] });
    await sleep(250);
    assert(host.signalsSince(from).length === 0, '非法 data 被转发了');
    host.send({ t: 'ping', ts: 777 });
    const pong = await host.waitFor((m) => m.t === 'pong' && m.ts === 777, { label: 'pong 777' });
    assert(pong.ts === 777, '服务器状态异常');
  });

  await closeAllClients();
  await stopServer();

  console.log('');
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  -- ${r.detail}` : ''}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`信令测试：通过 ${results.length - failed.length}/${results.length}`);
  if (failed.length > 0) {
    console.log('');
    for (const r of failed) console.log(`  - ${r.name}  -- ${r.detail}`);
    process.exitCode = 1;
  }
}

main().catch(async (err) => {
  console.error('测试异常：', err && err.message ? err.message : err);
  await closeAllClients().catch(() => {});
  await stopServer().catch(() => {});
  process.exitCode = 1;
});
