/**
 * 测试用房间服务器启动 helper。
 *
 * 逻辑对齐 test-ping-pong.mjs 里现有的 spawn + 等端口就绪 + finally kill：
 *   - 只 spawn / kill 自己启动的子进程，不碰用户机器上正在跑的 5173 / 8787；
 *   - 端口默认 8787，被占用时自动向上找一个空闲端口；
 *   - 服务器就绪的判定是能成功建立一条 WebSocket 连接（/ws）。
 *
 * 用法：
 *   import { withServer, spawnServer, stopServer } from './spawn-server.mjs';
 *
 *   await withServer(async ({ port, wsUrl }) => {
 *     // ... 测试 ...
 *   });
 *
 *   // 或者手动管理：
 *   const server = await spawnServer();
 *   try { ... } finally { await stopServer(server); }
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url))); // kart/
const SERVER_PATH = resolve(ROOT, 'server', 'room-server.mjs');
const DEFAULT_PORT = 8787;
const PORT_SCAN_LIMIT = 50;
const SERVER_START_TIMEOUT_MS = 8000;
const PROBE_TIMEOUT_MS = 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 端口是否可用（按服务器实际监听的 0.0.0.0 探测）。 */
export function isPortFree(port) {
  return new Promise((resolveFree) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', () => resolveFree(false));
    probe.listen({ port, host: '0.0.0.0', exclusive: true }, () => {
      probe.close(() => resolveFree(true));
    });
  });
}

async function findFreePort(startPort, tries = PORT_SCAN_LIMIT) {
  for (let i = 0; i < tries; i += 1) {
    const port = startPort + i;
    if (port > 65535) break;
    if (await isPortFree(port)) return port;
  }
  throw new Error(`从 ${startPort} 起连续 ${tries} 个端口都被占用`);
}

function probeWebSocket(wsUrl) {
  return new Promise((resolveProbe) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch {}
      resolveProbe(ok);
    };
    const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
    ws.once('open', () => finish(true));
    ws.once('error', () => finish(false));
  });
}

// 兜底：即使脚本异常退出，也只 kill 自己 spawn 的进程。
const activeServers = new Set();
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const server of activeServers) {
      if (server.exited) continue;
      try {
        server.child.kill('SIGKILL');
      } catch {}
    }
  });
}

function startChild(port) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const server = {
    port,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    child,
    log: '',
    exited: false,
    spawnError: null,
  };

  child.stdout.on('data', (d) => {
    server.log += d.toString();
  });
  child.stderr.on('data', (d) => {
    server.log += d.toString();
  });
  child.on('error', (err) => {
    server.spawnError = err;
  });
  child.on('exit', () => {
    server.exited = true;
  });

  return server;
}

async function waitForServer(server, timeoutMs = SERVER_START_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.spawnError) throw new Error(`服务器 spawn 失败: ${server.spawnError.message}`);
    if (server.exited) throw new Error(`服务器提前退出: ${server.log}`);
    if (await probeWebSocket(server.wsUrl)) return server;
    await sleep(100);
  }
  throw new Error(`服务器启动超时（PORT=${server.port}）: ${server.log}`);
}

/** 启动房间服务器，返回 { port, wsUrl, child, log }。 */
export async function spawnServer({ port = Number(process.env.PORT) || DEFAULT_PORT } = {}) {
  installExitHook();

  let lastError = null;
  // 端口探测和真正 listen 之间可能有极小的竞态；失败就换下一个端口重试。
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = await findFreePort(port + attempt);
    const server = startChild(candidate);
    activeServers.add(server);
    try {
      return await waitForServer(server);
    } catch (err) {
      lastError = err;
      await stopServer(server);
    }
  }
  throw lastError || new Error('无法启动房间服务器');
}

/** 停止自己 spawn 的服务器，并等待端口真正释放。 */
export async function stopServer(server) {
  activeServers.delete(server);
  if (!server || !server.child || server.exited) return;

  await new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      try {
        server.child.kill('SIGKILL');
      } catch {}
      resolveStop();
    }, 1500);
    server.child.once('exit', () => {
      clearTimeout(timer);
      resolveStop();
    });
    try {
      server.child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolveStop();
    }
  });

  // 确认端口已经释放，避免紧接着的下一个测试 / 下一次运行撞上 TIME_WAIT 残留。
  for (let i = 0; i < 20; i += 1) {
    if (await isPortFree(server.port)) return;
    await sleep(50);
  }
}

/**
 * 启动服务器 → 执行 fn(server) → 无论成败都关掉服务器。
 * @template T
 * @param {(server: { port: number, wsUrl: string, child: import('node:child_process').ChildProcess, log: string }) => Promise<T>} fn
 * @param {{ port?: number }} [options]
 * @returns {Promise<T>}
 */
export async function withServer(fn, options) {
  const server = await spawnServer(options);
  try {
    return await fn(server);
  } finally {
    await stopServer(server);
  }
}
