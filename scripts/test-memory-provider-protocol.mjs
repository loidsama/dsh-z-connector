/**
 * Stage 4 单元测试：Memory Provider Protocol (MPP v1.0) 核心协议校验与外部通信契约测试。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ERROR_TYPES,
  MPP_PROTOCOL_VERSION,
  MemoryProviderError,
  SECRET_MASK,
  checkEnvironmentCompatibility,
  checkProtocolCompatibility,
  checkProviderDependencies,
  diffRequiresRestart,
  normalizeContextRequest,
  normalizeDeleteFilter,
  normalizeMemoryError,
  normalizeQueryRequest,
  normalizeWriteInput,
  redactConfigSecrets,
  restoreConfigSecrets,
  validateProviderConfig,
  validateProviderManifest,
} from '../src/memory-provider-protocol.js';
import {
  CHANNEL_CAPABILITIES,
  normalizeChannelAdapter,
  normalizeInboundEnvelope,
  normalizeOutboundEnvelope,
} from '../src/external-channel-contract.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpp-proto-test-'));

try {
  // 1. 协议版本兼容性检查
  {
    const exact = checkProtocolCompatibility('1.0.0');
    assert.equal(exact.compatible, true);
    assert.equal(exact.warning, '');

    const minorHigher = checkProtocolCompatibility('1.3.0');
    assert.equal(minorHigher.compatible, true);
    assert.equal(minorHigher.degradedNegotiation, true);
    assert.ok(minorHigher.warning.includes('1.3.0'));

    const majorMismatch = checkProtocolCompatibility('2.0.0');
    assert.equal(majorMismatch.compatible, false);
    assert.equal(majorMismatch.code, 'MPP_PROTOCOL_INCOMPATIBLE');

    const malformed = checkProtocolCompatibility('v1');
    assert.equal(malformed.compatible, false);
  }

  // 2. Manifest 合法性、保留 ID、路径越界与能力校验
  {
    const valid = validateProviderManifest({
      id: 'demo-provider',
      name: 'Demo Provider',
      version: '0.2.1',
      protocolVersion: MPP_PROTOCOL_VERSION,
      author: 'Open Source Dev',
      description: 'Test manifest',
      entry: './index.js',
      transport: 'esm',
      capabilities: ['lifecycle.health', 'memory.write', 'memory.query', 'context.recall'],
      extensions: ['ext.demo.graph_traverse'],
      configSchema: [
        { key: 'topK', type: 'integer', label: 'Top K', default: 5, min: 1, max: 20 },
      ],
    }, { dir: tmpDir });
    assert.equal(valid.id, 'demo-provider');
    assert.equal(valid.author.name, 'Open Source Dev');
    assert.equal(valid.capabilities.includes('context.recall'), true);

    // 禁止保留 ID
    assert.throws(() => validateProviderManifest({
      id: 'default',
      name: 'Bad ID',
      version: '0.1.0',
      protocolVersion: '1.0.0',
      entry: './index.js',
      capabilities: ['lifecycle.health', 'memory.write', 'memory.query'],
    }), (err) => err.code === 'MPP_MANIFEST_INVALID');

    // 禁止缺少必需能力
    assert.throws(() => validateProviderManifest({
      id: 'missing-cap',
      name: 'Missing Cap',
      version: '0.1.0',
      protocolVersion: '1.0.0',
      author: 'Dev',
      description: 'Missing write cap',
      entry: './index.js',
      capabilities: ['lifecycle.health', 'memory.query'],
    }), (err) => err.type === ERROR_TYPES.PROTOCOL_INCOMPATIBLE);

    // 禁止入口路径穿越模块根目录
    assert.throws(() => validateProviderManifest({
      id: 'traversal-entry',
      name: 'Traversal',
      version: '0.1.0',
      protocolVersion: '1.0.0',
      author: 'Dev',
      description: 'Path traversal check',
      entry: '../outside.js',
      capabilities: ['lifecycle.health', 'memory.write', 'memory.query'],
    }, { dir: tmpDir }), (err) => err.code === 'MPP_PERMISSION_DENIED');

    // 禁止第三方伪造 builtin 标记
    const forged = validateProviderManifest({
      id: 'forged-builtin',
      name: 'Forged',
      version: '0.1.0',
      protocolVersion: '1.0.0',
      author: 'Dev',
      description: 'Builtin flag check',
      builtin: true,
      entry: './index.js',
      capabilities: ['lifecycle.health', 'memory.write', 'memory.query'],
    }, { allowBuiltin: false });
    assert.equal(forged.builtin, false);
  }

  // 3. 运行环境与依赖检查
  {
    assert.equal(checkEnvironmentCompatibility({ node: '>=20.0.0', platforms: [process.platform] }).ok, true);
    assert.equal(checkEnvironmentCompatibility({ node: '>=99.0.0', platforms: [process.platform] }).ok, false);
    assert.equal(checkEnvironmentCompatibility({ node: '>=20.0.0', platforms: ['aix'] }).ok, false);

    const depMissing = checkProviderDependencies({
      dependencies: [
        { name: '__non_existent_pkg_mpp_test__', kind: 'npm', required: true, description: '缺少测试包' },
      ],
    }, { resolveFromDir: tmpDir });
    assert.equal(depMissing.ok, false);
    assert.equal(depMissing.missing.length, 1);
  }

  // 4. 动态 configSchema 全 9 种类型校验、脱敏与重载判定
  {
    const schema = [
      { key: 'title', type: 'string', label: '标题', required: true, minLength: 2, maxLength: 20 },
      { key: 'threshold', type: 'number', label: '阈值', default: 0.5, min: 0, max: 1 },
      { key: 'limit', type: 'integer', label: '上限', default: 10, min: 1, max: 100 },
      { key: 'enabled', type: 'boolean', label: '启用', default: true },
      { key: 'mode', type: 'select', label: '模式', default: 'fast', options: [{ value: 'fast', label: '快' }, { value: 'accurate', label: '准' }] },
      { key: 'apiSecret', type: 'secret', label: '密钥', default: '' },
      { key: 'dbDir', type: 'path', pathKind: 'dir', label: '目录', default: '', requiresRestart: true },
      { key: 'tags', type: 'list', label: '标签', default: ['a'] },
      { key: 'extra', type: 'object', label: '扩展', default: { k: 1 } },
    ];

    const bad = validateProviderConfig({ title: 'x', limit: 500 }, schema, { providerId: 'demo' });
    assert.equal(bad.ok, false);
    assert.equal(bad.errorPayload.type, ERROR_TYPES.CONFIG_ERROR);

    const good = validateProviderConfig({
      title: '生产配置',
      threshold: 0.75,
      limit: 25,
      enabled: false,
      mode: 'accurate',
      apiSecret: 'my-super-secret-value',
      dbDir: './data',
      tags: ['tag1', 'tag2'],
      extra: { env: 'local' },
    }, schema, { providerId: 'demo' });
    assert.equal(good.ok, true);
    assert.equal(good.config.limit, 25);

    const redacted = redactConfigSecrets(good.config, schema);
    assert.equal(redacted.apiSecret, SECRET_MASK);
    assert.equal(redacted.title, '生产配置');

    const restored = restoreConfigSecrets({ ...redacted, limit: 30 }, good.config, schema);
    assert.equal(restored.apiSecret, 'my-super-secret-value');
    assert.equal(restored.limit, 30);

    assert.equal(diffRequiresRestart(good.config, restored, schema), false);
    assert.equal(diffRequiresRestart(good.config, { ...restored, dbDir: './data2' }, schema), true);
  }

  // 5. 标准数据结构归一化与删除安全护栏
  {
    const w = normalizeWriteInput({
      content: '记住周末要备份数据库',
      platform: 'qq',
      scope: 'private',
      tags: ['运维', '运维', '重要'],
      importance: 150,
    }, { defaultAgentId: 'agent_a' });
    assert.equal(w.agentId, 'agent_a');
    assert.equal(w.importance, 100);
    assert.deepEqual(w.tags, ['运维', '重要']);

    assert.throws(() => normalizeWriteInput({ content: '   ' }), (err) => err.code === 'MPP_WRITE_EMPTY');
    assert.throws(() => normalizeDeleteFilter({ agentId: 'agent_a' }), (err) => err.code === 'MPP_DELETE_SCOPE_REQUIRED');

    const q = normalizeQueryRequest({ query: '数据库', limit: 999 }, { defaultAgentId: 'agent_a' });
    assert.equal(q.limit, 200);
    assert.equal(q.agentId, 'agent_a');

    const ctxReq = normalizeContextRequest({ maxChars: 50 }, { defaultAgentId: 'agent_a' });
    assert.equal(ctxReq.maxChars, 100);

    const normErr = normalizeMemoryError(new MemoryProviderError({
      code: 'MPP_QUERY_FAILED',
      type: ERROR_TYPES.QUERY_ERROR,
      message: 'Failed with Bearer secret_abc123456789012345',
      hint: '检查索引',
    }));
    assert.equal(normErr.ok, false);
    assert.equal(normErr.error.includes('secret_abc123456789012345'), false);
  }

  // 6. External Interface Layer 契约校验
  {
    const adapter = normalizeChannelAdapter({
      id: 'custom_chat',
      name: 'Custom Chat Adapter',
      version: '0.1.0',
      capabilities: [CHANNEL_CAPABILITIES[0], 'inbound.message', 'outbound.message', 'unknown.cap'],
    });
    assert.equal(adapter.id, 'custom_chat');
    assert.equal(adapter.capabilities.includes('unknown.cap'), false);

    const inbound = normalizeInboundEnvelope({
      channelId: 'qq',
      sessionKey: 'group:10001',
      scope: 'group',
      senderId: '20002',
      senderName: 'Alice',
      text: '你好呀',
    });
    assert.equal(inbound.channelId, 'qq');
    assert.equal(inbound.sessionKey, 'group:10001');
    assert.equal(inbound.scope, 'group');

    const outbound = normalizeOutboundEnvelope({
      channelId: 'qq',
      targetKey: 'group:10001',
      text: '收到啦',
    });
    assert.equal(outbound.targetKey, 'group:10001');
    assert.equal(outbound.text, '收到啦');
  }

  console.log('test-memory-provider-protocol: ALL PASSED');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
