/**
 * Stage 4 隔离性、并发压力与异常恢复测试：
 *   1. 多 Agent（agentId）严格存储隔离；
 *   2. 多会话（group:A vs group:B vs private）与跨平台（QQ 私密 vs B站公开）严格隔离；
 *   3. 并发写入/查询/更新不丢数据、不损坏 JSON；
 *   4. Provider 超时、连续异常熔断（degraded / MPP_CIRCUIT_OPEN）与宿主异常隔离（绝不拖垮 Connector）；
 *   5. 目标模块健康检查失败时 switchProvider 自动回滚到原可用模块；
 *   6. stdio 子进程意外退出后的状态感知与自愈重拉起。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PROVIDER_ID, MemoryProviderManager } from '../src/memory-provider-manager.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const templateDir = path.join(repoRoot, 'examples', 'memory-provider-template');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mpp-isolation-test-'));

try {
  let currentAgent = 'agent_alpha';
  const charDirs = {
    agent_alpha: path.join(tmpRoot, 'chars', 'agent_alpha', 'memory'),
    agent_beta: path.join(tmpRoot, 'chars', 'agent_beta', 'memory'),
  };
  fs.mkdirSync(charDirs.agent_alpha, { recursive: true });
  fs.mkdirSync(charDirs.agent_beta, { recursive: true });

  const manager = new MemoryProviderManager({
    stateDir: path.join(tmpRoot, 'state'),
    getCharacterDir: () => charDirs[currentAgent],
    getAgentId: () => currentAgent,
    callTimeoutMs: 400,
    failureThreshold: 2,
    circuitCooldownMs: 1500,
  });

  // 1. 多 Agent 数据隔离（默认 narrative-card）
  await manager.initializeProvider(DEFAULT_PROVIDER_ID);
  await manager.write({
    eventId: 'alpha_secret_1',
    sessionId: 'private:1001',
    platform: 'qq',
    scope: 'private',
    content: 'Alpha 专属机密：保险箱暗号是蓝鲸。',
    isOwner: true,
    importance: 0.95,
  });

  currentAgent = 'agent_beta';
  await manager.write({
    eventId: 'beta_secret_1',
    sessionId: 'private:1001',
    platform: 'qq',
    scope: 'private',
    content: 'Beta 专属记录：今天练习了古典吉他。',
    isOwner: true,
    importance: 0.9,
  });

  const betaQueryAlpha = await manager.query({ query: '蓝鲸', platform: 'qq' });
  assert.equal(betaQueryAlpha.ok, true);
  assert.equal(betaQueryAlpha.items.length, 0, 'Agent Beta 绝不能检索到 Agent Alpha 的记忆');

  currentAgent = 'agent_alpha';
  const alphaQueryOwn = await manager.query({ query: '蓝鲸', platform: 'qq' });
  assert.equal(alphaQueryOwn.ok, true);
  assert.equal(alphaQueryOwn.items.length, 1);

  // 2. 多会话与跨平台隐私边界隔离（群 A vs 群 B vs 私聊 vs B站公开）
  await manager.write({
    eventId: 'grp_a_msg',
    sessionId: 'group:50001',
    platform: 'qq',
    scope: 'group',
    content: '群50001内部讨论：周五晚上八点打团本。',
    speaker: '群友甲',
    importance: 0.8,
  });
  await manager.write({
    eventId: 'grp_b_msg',
    sessionId: 'group:50002',
    platform: 'qq',
    scope: 'group',
    content: '群50002内部讨论：周六下午读书分享会。',
    speaker: '群友乙',
    importance: 0.8,
  });

  const ctxGroupA = await manager.getContext({
    sessionId: 'group:50001',
    platform: 'qq',
    scope: 'group',
    maxChars: 1500,
  });
  assert.equal(ctxGroupA.ok, true);
  assert.equal(ctxGroupA.promptBlock.includes('群50002'), false, '群 50001 上下文绝不能串入群 50002 记忆');
  assert.equal(ctxGroupA.promptBlock.includes('蓝鲸'), false, '群聊上下文绝不能泄露主人私聊记忆');

  const ctxBili = await manager.getContext({
    platform: 'bili',
    scope: 'bili',
    maxChars: 1500,
  });
  assert.equal(ctxBili.ok, true);
  assert.equal(ctxBili.promptBlock.includes('蓝鲸'), false, 'B站公开上下文绝不能包含 QQ 私聊记忆');
  assert.equal(ctxBili.promptBlock.includes('打团本'), false, 'B站公开上下文绝不能包含 QQ 群聊记忆');

  // 3. 并发写入与查询压力验证（第三方模块 25 并发操作不丢条、不写坏文件）
  manager.installFromDirectory(templateDir);
  await manager.setProviderEnabled('json-kv-example', true);
  await manager.switchProvider('json-kv-example');

  const tasks = Array.from({ length: 25 }, (_, i) => manager.write({
    eventId: `conc_evt_${i}`,
    sessionId: 'group:88888',
    platform: 'qq',
    scope: 'group',
    content: `并发写入记忆条目 #${i}：稳定压测数据`,
    importance: 0.6,
  }));
  const results = await Promise.all(tasks);
  assert.equal(results.every((r) => r.ok === true), true, '并发写入全部返回成功');
  const concQuery = await manager.query({ sessionId: 'group:88888', limit: 50 });
  assert.equal(concQuery.total, 25, '并发写入后记录数应精确等于 25');

  // 4. 异常隔离、超时熔断与恢复（故障模块绝不导致进程未捕获崩溃）
  let shouldFail = true;
  let shouldHang = false;
  manager.registerProvider({
    id: 'flaky-provider',
    name: 'Flaky Provider',
    version: '0.1.0',
    protocolVersion: '1.0.0',
    author: 'Test Harness',
    description: 'Fault injection test provider for circuit breaker and rollback verification',
    entry: './index.js',
    capabilities: ['lifecycle.health', 'memory.write', 'memory.query'],
  }, () => ({
    async initialize() { return { ok: true }; },
    async healthCheck() {
      if (shouldFail) return { ok: false, status: 'unhealthy', details: { reason: 'storage-down' } };
      return { ok: true, status: 'healthy', latencyMs: 1 };
    },
    async write() {
      if (shouldHang) await new Promise((r) => setTimeout(r, 1200));
      if (shouldFail) throw new Error('Simulated disk IO failure');
      return { ok: true, status: 'created', memoryId: 'm1' };
    },
    async query() {
      if (shouldFail) throw new Error('Simulated query crash');
      return { ok: true, total: 0, items: [] };
    },
    async close() { return { ok: true }; },
  }), { enabled: true });

  // 5. 切换失败自动回滚：flaky-provider 当前 unhealthy，切换必须回滚并保留 json-kv-example 为活动模块
  const failedSwitch = await manager.switchProvider('flaky-provider', { allowDegraded: false });
  assert.equal(failedSwitch.ok, false);
  assert.equal(failedSwitch.rolledBack, true);
  assert.equal(manager.activeProviderId, 'json-kv-example', '目标模块健康检查不通过时必须回滚到原活动模块');

  // 原模块仍然可正常查询，数据无损
  const stillAlive = await manager.query({ sessionId: 'group:88888', limit: 5 });
  assert.equal(stillAlive.ok, true);
  assert.equal(stillAlive.items.length, 5);

  // 让 flaky-provider 先正常切换成功，再注入运行时超时与连续异常触发熔断
  shouldFail = false;
  const okSwitch = await manager.switchProvider('flaky-provider');
  assert.equal(okSwitch.ok, true);

  shouldHang = true;
  const timeoutRes = await manager.write({ content: '测试超时控制' });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.code, 'MPP_TIMEOUT');

  shouldHang = false;
  shouldFail = true;
  const errRes = await manager.write({ content: '第二次失败触发熔断' });
  assert.equal(errRes.ok, false);

  // 第 3 次调用应立即返回熔断保护错误 MPP_CIRCUIT_OPEN
  const circuitRes = await manager.query({ query: '测试' });
  assert.equal(circuitRes.ok, false);
  assert.equal(circuitRes.code, 'MPP_CIRCUIT_OPEN');
  assert.equal(manager.registry.get('flaky-provider').state, 'degraded');

  // 恢复底层健康后，通过 checkHealth 清除熔断锁并恢复服务
  shouldFail = false;
  const recovered = await manager.checkHealth('flaky-provider');
  assert.equal(recovered.ok, true);
  assert.equal(manager.registry.get('flaky-provider').state, 'ready');
  const writeAfterRecover = await manager.write({ content: '恢复后正常写入' });
  assert.equal(writeAfterRecover.ok, true);

  // 6. stdio 子进程意外退出隔离与自愈重拉起
  const stdioDir = path.join(tmpRoot, 'stdio-crash-pkg');
  fs.mkdirSync(stdioDir, { recursive: true });
  for (const f of ['index.js', 'stdio-worker.mjs']) {
    fs.copyFileSync(path.join(templateDir, f), path.join(stdioDir, f));
  }
  const stdioManifest = JSON.parse(fs.readFileSync(path.join(templateDir, 'manifest.json'), 'utf8'));
  stdioManifest.id = 'stdio-crash-test';
  stdioManifest.transport = 'stdio';
  stdioManifest.entry = './stdio-worker.mjs';
  stdioManifest.command = { runtime: 'node', args: [] };
  fs.writeFileSync(path.join(stdioDir, 'manifest.json'), JSON.stringify(stdioManifest, null, 2));

  manager.installFromDirectory(stdioDir);
  await manager.setProviderEnabled('stdio-crash-test', true);
  const swStdio = await manager.switchProvider('stdio-crash-test');
  assert.equal(swStdio.ok, true);

  // 模拟子进程意外被外部终止
  const stdioEntry = manager.registry.get('stdio-crash-test');
  stdioEntry.instance.child.kill();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(stdioEntry.state, 'degraded', '子进程意外退出后应标记为 degraded 且不导致宿主崩溃');

  // 再次调用业务接口或健康检查应自动重新拉起子进程
  const autoRespawnWrite = await manager.write({ content: '子进程重启后自动恢复写入' });
  assert.equal(autoRespawnWrite.ok, true);
  assert.equal(stdioEntry.state, 'ready');

  await manager.closeAll();
  console.log('test-memory-provider-isolation: ALL PASSED');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
