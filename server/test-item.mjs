/**
 * 道具赛协议自动化测试（黑盒，不改服务器源码）。
 *
 * 运行：node server/test-item.mjs
 * 方式：脚本自行 spawn server/room-server.mjs（PORT=8793），结束时只 kill 自己拉起的子进程。
 *
 * 覆盖用例：
 *   1 房主 start 带 items:true → 双方收到的 start 都带 items:true
 *   2 不传 items → 默认 false
 *   3 客机 useItem → 原样转给房主（带客机 id）
 *   4 房主 useItem → 不转发（避免房主自己请求自己）
 *   5 不在房间时 useItem → 不报错，之后 ping 仍然正常
 */

import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const PORT = 8793;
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
const openClients = new Set();

async function testCase(name, fn) {
  try {
    const detail = (await fn()) || '';
    results.push({ name, ok: true, detail });
  } catch (err) {
    const reason = err && err.message ? err.message : String(err);
    results.push({ name, ok: false, detail: reason });
  }
}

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

async function makeRoom(label) {
  const host = await Client.connect(`${label}房主`);
  host.send({ t: 'create', name: 'A' });
  await host.waitFor((m) => m.t === 'room' && m.selfId);
  const guest = await Client.connect(`${label}客机`);
  guest.send({ t: 'join', code: host.code, name: 'B' });
  await guest.waitFor((m) => m.t === 'room' && m.selfId);
  return { host, guest };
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

  await testCase('1 start 带 items:true 双方都收到', async () => {
    const { host, guest } = await makeRoom('道具A');
    const hostFrom = host.mark();
    const guestFrom = guest.mark();
    host.send({ t: 'start', trackId: 'forest', items: true });
    const hs = await host.waitFor((m) => m.t === 'start', { since: hostFrom, label: 'start' });
    const gs = await guest.waitFor((m) => m.t === 'start', { since: guestFrom, label: 'start' });
    assert(hs.items === true, `房主 items 应为 true，实际 ${hs.items}`);
    assert(gs.items === true, `客机 items 应为 true，实际 ${gs.items}`);
    assert(gs.trackId === 'forest', `赛道应为 forest，实际 ${gs.trackId}`);
    await host.close();
    await guest.close();
    return `trackId=${gs.trackId} items=${gs.items}`;
  });

  await testCase('2 start 不传 items 默认 false', async () => {
    const { host, guest } = await makeRoom('道具B');
    const from = guest.mark();
    host.send({ t: 'start', trackId: 'canyon' });
    const gs = await guest.waitFor((m) => m.t === 'start', { since: from, label: 'start' });
    assert(gs.items === false, `items 应为 false，实际 ${gs.items}`);
    await host.close();
    await guest.close();
    return `items=${gs.items}`;
  });

  await testCase('3 客机 useItem 转给房主', async () => {
    const { host, guest } = await makeRoom('道具C');
    guest.send({ t: 'useItem' });
    const msg = await host.waitFor((m) => m.t === 'useItem', { label: 'useItem' });
    assert(msg.id === guest.selfId, `id 应为 ${guest.selfId}，实际 ${msg.id}`);
    await host.close();
    await guest.close();
    return `from=${msg.id}`;
  });

  await testCase('4 房主 useItem 不转发', async () => {
    const { host, guest } = await makeRoom('道具D');
    const hostFrom = host.mark();
    const guestFrom = guest.mark();
    host.send({ t: 'useItem' });
    await sleep(300);
    const hostGot = host.messages.slice(hostFrom).filter((m) => m.t === 'useItem');
    const guestGot = guest.messages.slice(guestFrom).filter((m) => m.t === 'useItem');
    assert(hostGot.length === 0, `房主不该收到自己的 useItem，实际 ${hostGot.length}`);
    assert(guestGot.length === 0, `客机不该收到房主的 useItem，实际 ${guestGot.length}`);
    await host.close();
    await guest.close();
    return '无人收到';
  });

  await testCase('5 不在房间 useItem 不崩，ping 正常', async () => {
    const c = await Client.connect('游离');
    c.send({ t: 'useItem' });
    const from = c.mark();
    c.send({ t: 'ping', ts: 12345 });
    const pong = await c.waitFor((m) => m.t === 'pong', { since: from, label: 'pong' });
    assert(pong.ts === 12345, `pong.ts 应为 12345，实际 ${pong.ts}`);
    await c.close();
    return 'pong ok';
  });

  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  (${r.detail})` : ''}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n道具协议：${results.length - failed}/${results.length} 通过`);
  return failed === 0;
}

let ok = false;
try {
  ok = await main();
} catch (err) {
  console.error(`测试脚本失败：${err && err.message ? err.message : err}`);
} finally {
  for (const c of [...openClients]) await c.close();
  await stopServer();
}
process.exit(ok ? 0 : 1);
