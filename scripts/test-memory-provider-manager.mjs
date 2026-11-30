/**
 * Stage 4 协议一致性与生命周期测试（MPP v1.0 Conformance Suite）：
 *
 * 对全部三类真实实现运行同一套协议生命周期与业务读写验证：
 *   1. 默认内置模块 `narrative-card`（叙事衰减卡 + 全量档案）
 *   2. 内置向量模块 `local-vector`（确定性向量嵌入 + 离线词法回退双模式）
 *   3. 跨进程 `stdio` JSON-RPC 2.0 第三方模块（`examples/memory-provider-template/stdio-worker.mjs`）
 *
 * 同时验证：重启持久化、本地目录安装、默认未启用安全门禁、原子切换与归档卸载（保留用户记忆数据）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PROVIDER_ID, INSTALL_MARKER_FILE, MemoryProviderManager, VECTOR_PROVIDER_ID } from '../src/memory-provider-manager.js';
import { createProvider as createVectorProvider, manifest as vectorManifest } from '../src/providers/vector-memory-provider.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const templateDir = path.join(repoRoot, 'examples', 'memory-provider-template');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mpp-manager-test-'));

/** 供测试使用的纯本地确定性 8 维嵌入函数（不依赖外部网络或本地 HTTP 端口）。 */
async function deterministicEmbedder({ texts }) {
  const vectors = texts.map((text) => {
    const s = String(text || '');
    const vec = new Array(8).fill(0);
    for (let i = 0; i < s.length; i += 1) {
      vec[i % 8] += (s.charCodeAt(i) % 31) + 1;
    }
    const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0)) || 1;
    return vec.map((v) => v / norm);
  });
  return { vectors, dimension: 8 };
}

async function runConformanceSuite(label, manager, providerId) {
  console.log(`  -> Running MPP v1.0 conformance on [${label}] (${providerId})`);
  const sw = await manager.switchProvider(providerId);
  assert.equal(sw.ok, true, `${label} switch failed: ${JSON.stringify(sw)}`);
  assert.equal(manager.activeProviderId, providerId);

  const health = await manager.checkHealth(providerId);
  assert.equal(health.ok, true, `${label} healthCheck failed`);
  assert.ok(['healthy', 'degraded'].includes(health.status));

  // 会话生命周期
  const sStart = await manager.startSession({ sessionId: 'private:owner_1', platform: 'qq' });
  assert.equal(sStart.ok, true);

  // 写入与 eventId 幂等去重
  const w1 = await manager.write({
    eventId: `evt_${providerId}_1`,
    sessionId: 'private:owner_1',
    platform: 'qq',
    scope: 'private',
    eventType: 'dialogue',
    content: '主人最喜欢喝冰美式咖啡，不加糖。',
    speaker: '主人',
    isOwner: true,
    importance: 0.9,
    tags: ['饮食偏好', '咖啡'],
  });
  assert.equal(w1.ok, true, `${label} write #1 failed: ${JSON.stringify(w1)}`);
  assert.equal(w1.status, 'created');
  assert.ok(w1.memoryId);

  const wDup = await manager.write({
    eventId: `evt_${providerId}_1`,
    sessionId: 'private:owner_1',
    platform: 'qq',
    scope: 'private',
    content: '主人最喜欢喝冰美式咖啡，不加糖。',
  });
  assert.equal(wDup.ok, true);
  assert.equal(wDup.status, 'deduplicated');
  assert.equal(wDup.memoryId, w1.memoryId);

  const w2 = await manager.write({
    eventId: `evt_${providerId}_2`,
    sessionId: 'bili-public',
    platform: 'bili',
    scope: 'bili',
    eventType: 'observation',
    content: '今天在B站看了一个关于开源操作系统内核架构的深度科普视频。',
    importance: 0.72,
    tags: ['科普', '内核'],
  });
  assert.equal(w2.ok, true);

  // 检索
  const q1 = await manager.query({
    query: '冰美式咖啡',
    platform: 'qq',
    limit: 5,
  });
  assert.equal(q1.ok, true, `${label} query failed: ${JSON.stringify(q1)}`);
  assert.ok(q1.items.length >= 1, `${label} query returned empty items`);
  assert.ok(q1.items.some((item) => String(item.record?.content?.text ?? '').includes('冰美式咖啡')));

  // 更新 + 乐观锁冲突检测
  const u1 = await manager.update(w1.memoryId, {
    content: '主人最喜欢喝少冰美式咖啡，绝不加糖。',
    pinned: true,
    tags: ['饮食偏好', '咖啡', '重要'],
  }, { expectedVersion: 1 });
  assert.equal(u1.ok, true, `${label} update failed: ${JSON.stringify(u1)}`);
  assert.equal(u1.version, 2);

  const uConflict = await manager.update(w1.memoryId, {
    content: '旧版本覆盖尝试',
  }, { expectedVersion: 1 });
  assert.equal(uConflict.ok, false);
  assert.equal(uConflict.code, 'MPP_VERSION_CONFLICT');

  // 上下文召回
  const ctxQq = await manager.getContext({
    sessionId: 'private:owner_1',
    platform: 'qq',
    scope: 'private',
    query: '咖啡',
    maxChars: 1200,
  });
  assert.equal(ctxQq.ok, true);
  assert.ok(ctxQq.promptBlock.includes('美式咖啡'), `${label} context recall missing updated content: ${ctxQq.promptBlock}`);
  assert.ok(ctxQq.charCount <= 1200);

  // 导出
  const exported = await manager.exportData({});
  assert.equal(exported.ok, true);

  // 无范围删除必须被拒绝
  const badDel = await manager.delete({});
  assert.equal(badDel.ok, false);
  assert.equal(badDel.code, 'MPP_DELETE_SCOPE_REQUIRED');

  // 删除指定记忆并检查备份
  const delDry = await manager.delete({ memoryIds: [w2.memoryId], dryRun: true });
  assert.equal(delDry.ok, true);
  assert.equal(delDry.deletedCount, 1);

  const delReal = await manager.delete({ memoryIds: [w2.memoryId] });
  assert.equal(delReal.ok, true);
  assert.equal(delReal.deletedCount, 1);

  const sEnd = await manager.endSession({ sessionId: 'private:owner_1' });
  assert.equal(sEnd.ok, true);

  return { keptMemoryId: w1.memoryId };
}

try {
  const stateDir = path.join(tmpRoot, 'state');
  const charMemDir = path.join(tmpRoot, 'character-memory');
  fs.mkdirSync(charMemDir, { recursive: true });

  // 构造一个带确定性嵌入器的向量模块注册用于离线无端口环境验证，同时验证默认离线降级能力
  const manager = new MemoryProviderManager({
    stateDir,
    getCharacterDir: () => charMemDir,
    getAgentId: () => 'agent_main',
  });

  // 1. 默认内置 narrative-card 协议一致性测试
  await runConformanceSuite('Builtin Narrative Card', manager, DEFAULT_PROVIDER_ID);

  // 2. 内置 local-vector（离线无 embedding 服务时自动词法降级，不报错崩溃）
  await manager.configureProvider(VECTOR_PROVIDER_ID, { dimension: 8 });
  await runConformanceSuite('Builtin Local Vector (Offline Lexical Fallback)', manager, VECTOR_PROVIDER_ID);

  // 2b. 内置 local-vector（带真实向量余弦检索）
  const vecDeterministicManifest = { ...vectorManifest, id: 'local-vector-det', name: 'Deterministic Vector', builtin: false };
  manager.registerProvider(
    vecDeterministicManifest,
    () => createVectorProvider({ embedFn: deterministicEmbedder }),
    { enabled: true },
  );
  await manager.configureProvider('local-vector-det', { dimension: 8, minScore: 0.05 }, { remoteAuthorized: true });
  await runConformanceSuite('Local Vector (Cosine Embedding)', manager, 'local-vector-det');

  // 3. 本地安装第三方模块（ESM 模式）+ 默认未启用安全门禁
  const installed = manager.installFromDirectory(templateDir);
  assert.equal(installed.ok, true);
  assert.equal(installed.providerId, 'json-kv-example');
  assert.equal(installed.enabled, false, '新安装的第三方模块必须默认处于禁用状态');
  assert.equal(fs.existsSync(path.join(manager.providersDir, 'json-kv-example', INSTALL_MARKER_FILE)), true);

  // 未启用前切换必须被拦截并自动回滚原模块
  const blockedSwitch = await manager.switchProvider('json-kv-example');
  assert.equal(blockedSwitch.ok, false);
  assert.equal(blockedSwitch.code, 'MPP_UNTRUSTED_PROVIDER');
  assert.equal(blockedSwitch.rolledBack, true);

  // 用户启用后运行完整协议一致性测试
  const enabledRes = await manager.setProviderEnabled('json-kv-example', true);
  assert.equal(enabledRes.ok, true);
  await runConformanceSuite('Third-Party ESM Template', manager, 'json-kv-example');

  // 4. 跨进程 stdio JSON-RPC 2.0 子进程模块完整协议一致性测试
  const stdioDir = path.join(tmpRoot, 'stdio-provider-pkg');
  fs.mkdirSync(stdioDir, { recursive: true });
  for (const f of ['index.js', 'stdio-worker.mjs']) {
    fs.copyFileSync(path.join(templateDir, f), path.join(stdioDir, f));
  }
  const stdioManifest = JSON.parse(fs.readFileSync(path.join(templateDir, 'manifest.json'), 'utf8'));
  stdioManifest.id = 'json-kv-stdio';
  stdioManifest.name = 'JSON KV Subprocess Provider';
  stdioManifest.transport = 'stdio';
  stdioManifest.entry = './stdio-worker.mjs';
  stdioManifest.command = { runtime: 'node', args: [] };
  fs.writeFileSync(path.join(stdioDir, 'manifest.json'), JSON.stringify(stdioManifest, null, 2));

  const stdioInstall = manager.installFromDirectory(stdioDir);
  assert.equal(stdioInstall.ok, true);
  await manager.setProviderEnabled('json-kv-stdio', true);
  await runConformanceSuite('Third-Party Stdio Subprocess', manager, 'json-kv-stdio');

  // 关闭所有运行句柄后模拟进程重启，验证磁盘数据持久化
  await manager.closeAll();

  const restartedManager = new MemoryProviderManager({
    stateDir,
    getCharacterDir: () => charMemDir,
    getAgentId: () => 'agent_main',
  });
  restartedManager.discoverLocalProviders();
  assert.equal(restartedManager.activeProviderId, 'json-kv-stdio', '重启后应保持上次激活的 Provider');

  const qAfterRestart = await restartedManager.query({ query: '少冰美式咖啡', platform: 'qq' });
  assert.equal(qAfterRestart.ok, true);
  assert.equal(qAfterRestart.items.length, 1, '重启后已写入并更新的记忆必须完整保留');

  // 切回默认 narrative-card，验证默认模块数据在多次切换后毫发无损
  const backToDefault = await restartedManager.switchProvider(DEFAULT_PROVIDER_ID);
  assert.equal(backToDefault.ok, true);
  const qDefaultAfterSwitch = await restartedManager.query({ query: '少冰美式咖啡', platform: 'qq' });
  assert.equal(qDefaultAfterSwitch.ok, true);
  assert.ok(qDefaultAfterSwitch.items.length >= 1, '切回默认模块后原有叙事记忆必须完好无损');

  // 5. 安全归档卸载第三方模块（代码移入 backups/，数据目录保留）
  const uninst = await restartedManager.uninstallProvider('json-kv-example');
  assert.equal(uninst.ok, true);
  assert.equal(uninst.dataPreserved, true);
  assert.equal(fs.existsSync(uninst.archivedCodeDir), true, '卸载代码必须归档在 backups 目录');
  assert.equal(fs.existsSync(path.join(restartedManager.dataRootDir, 'json-kv-example')), true, '卸载不得硬删用户记忆数据目录');

  await restartedManager.closeAll();
  console.log('test-memory-provider-manager: ALL PASSED');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
