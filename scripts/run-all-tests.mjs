// 一条命令跑完所有能自动跑的测试。
//
// 用法：
//   npm.cmd test
//
// 说明：
//   - 不含 npm run build（慢，而且会写 dist），构建请单独跑；
//   - 不含 scripts/minimap-preview.mjs（它是浏览器模块，不是 Node 脚本）；
//   - 每个测试自己负责启动 / 关闭房间服务器，无需手工先开 8787。

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const STEPS = [
  { name: 'tsc --noEmit（类型检查）', command: 'npx.cmd', args: ['tsc', '--noEmit'] },
  { name: 'server/test-room-server.mjs（房间协议边界）', command: 'node', args: ['server/test-room-server.mjs'] },
  { name: 'server/test-duplicate-start.mjs（重复开始守卫）', command: 'node', args: ['server/test-duplicate-start.mjs'] },
  { name: 'server/test-ping-pong.mjs（延迟测量协议）', command: 'node', args: ['server/test-ping-pong.mjs'] },
  { name: 'server/test-signal.mjs（WebRTC 信令转发）', command: 'node', args: ['server/test-signal.mjs'] },
  { name: 'server/test-item.mjs（道具赛协议）', command: 'node', args: ['server/test-item.mjs'] },
  { name: 'scripts/track-preview.mjs（赛道布局验证）', command: 'node', args: ['scripts/track-preview.mjs'] },
];

const STEP_TIMEOUT_MS = 5 * 60 * 1000;

function formatDuration(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

function main() {
  console.log('');
  console.log('==================== 运行全部测试 ====================');
  console.log(`共 ${STEPS.length} 项，工作目录 ${ROOT}`);
  console.log('');

  const results = [];

  for (let i = 0; i < STEPS.length; i += 1) {
    const step = STEPS[i];
    console.log(`---- [${i + 1}/${STEPS.length}] ${step.name} ----`);
    const startedAt = Date.now();
    // shell: true 在 Windows 下更稳（npx.cmd / node 都能直接解析）。
    const commandLine = [step.command, ...step.args].join(' ');
    const proc = spawnSync(commandLine, {
      cwd: ROOT,
      env: process.env,
      stdio: 'inherit',
      shell: true,
      timeout: STEP_TIMEOUT_MS,
    });
    const duration = Date.now() - startedAt;

    let ok = proc.status === 0 && !proc.error;
    let reason = '';
    if (proc.error) {
      ok = false;
      reason = proc.error.message;
    } else if (proc.signal) {
      ok = false;
      reason = `被信号 ${proc.signal} 终止${proc.signal === 'SIGTERM' ? '（可能超时）' : ''}`;
    } else if (proc.status !== 0) {
      ok = false;
      reason = `退出码 ${proc.status}`;
    }

    results.push({ name: step.name, ok, duration, reason });
    console.log('');
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${step.name}  (${formatDuration(duration)})${reason ? `  -- ${reason}` : ''}`);
    console.log('');
  }

  const failed = results.filter((r) => !r.ok);

  console.log('==================== 测试汇总 ====================');
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${formatDuration(r.duration).padStart(6)}  ${r.name}${r.ok ? '' : `  -- ${r.reason}`}`);
  }
  console.log('--------------------------------------------------');
  console.log(`通过 ${results.length - failed.length}/${results.length}`);

  if (failed.length > 0) {
    console.log('');
    console.log('失败项：');
    for (const r of failed) console.log(`  - ${r.name}${r.reason ? `  -- ${r.reason}` : ''}`);
    console.log('');
    console.log('构建请单独跑：npm.cmd run build');
    process.exit(1);
  }

  console.log('');
  console.log('全部通过。构建请单独跑：npm.cmd run build');
  console.log('（minimap-preview.mjs 是浏览器模块：npm.cmd run dev 后打开 minimap-preview.html）');
  process.exit(0);
}

main();
