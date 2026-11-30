/**
 * Stage 4 宿主 HTTP 接口与动态 GUI 契约集成测试：
 *   1. 验证 `/dsh-z-connector/api/memory-providers` GET/POST 全动作与结构化错误响应；
 *   2. 验证 secret 字段在 HTTP 返回中始终为 `********`，且回传 `********` 时保留原密钥；
 *   3. 验证切换第三方模块时自动同步 `unified.memoryProviders.active`，并摄取 `memory-inbox.jsonl`
 *      生成跨进程提示词缓存文件（供 bridge.js / scheduler.js / pet-chat.js 无缝读取）；
 *   4. 验证 `client.js` 动态表单组件（`MemoryProviderSchemaForm`）与管理面板（`MemoryProvidersPanel`）接线完整。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-z-connector-mpp-api-'));
const dshHome = path.join(tempRoot, 'dsh');
const qqbotRoot = path.join(tempRoot, 'qqbot');
fs.mkdirSync(path.join(dshHome, 'dsh-z-connector', 'memory'), { recursive: true });
fs.mkdirSync(path.join(qqbotRoot, 'state'), { recursive: true });
fs.mkdirSync(path.join(qqbotRoot, 'src'), { recursive: true });
fs.writeFileSync(path.join(qqbotRoot, 'config.json'), '{"ownerQQ":10001}\n');
fs.writeFileSync(path.join(qqbotRoot, 'src', 'bridge.js'), '// fixture\n');
fs.writeFileSync(path.join(dshHome, 'dsh-z-connector', 'config.json'), `${JSON.stringify({
  version: 1,
  memory: { mode: 'narrative' },
  memoryProviders: { active: 'narrative-card' },
}, null, 2)}\n`);

process.env.DSH_HOME = dshHome;
process.env.DSH_Z_CONNECTOR_QQBOT_ROOT = qqbotRoot;
process.env.DSH_Z_CONNECTOR_DISABLE_MEMORY_TIMER = '1';

const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
const templateDir = path.join(repoRoot, 'examples', 'memory-provider-template');

// 写入模拟 QQ 私聊、QQ 群聊（仅 groupId）、桌宠 Pet 以及 B站公开记录，供自定义模块摄取与隔离测试
fs.writeFileSync(path.join(dshHome, 'dsh-z-connector', 'memory', 'memory-inbox.jsonl'), [
  JSON.stringify({
    at: Date.now() - 5000,
    platform: 'qq',
    kind: 'private',
    conversationKey: 'private:10001',
    sender: '主人',
    isOwner: true,
    private: true,
    direct: true,
    text: '下周二上午十点提醒我看架构评审文档。',
  }),
  JSON.stringify({
    at: Date.now() - 4000,
    platform: 'qq',
    kind: 'group',
    groupId: '90001',
    sender: '群友丙',
    isOwner: false,
    private: false,
    direct: true,
    text: '群90001专属消息：今晚一起开黑打游戏。',
  }),
  JSON.stringify({
    at: Date.now() - 3000,
    platform: 'pet',
    kind: 'private',
    conversationKey: 'pet:owner',
    sender: '主人',
    isOwner: true,
    private: true,
    direct: true,
    text: '桌宠专属约定：每天下午三点提醒喝水。',
  }),
].join('\n') + '\n');
fs.writeFileSync(path.join(qqbotRoot, 'state', 'bili-memory.json'), `${JSON.stringify({
  entries: [
    { bvid: 'BV1xx411c7mD', summary: '看完了分布式存储一致性协议讲解', at: new Date().toISOString() },
  ],
}, null, 2)}\n`);

const {
  createMemoryProviderHostService,
  CUSTOM_PROMPT_QQ_FILE,
  CUSTOM_PROMPT_BILI_FILE,
  CUSTOM_PROMPT_PET_FILE,
  CUSTOM_PROMPT_QQ_GROUPS_FILE,
} = await import('../lib/memory-providers.js');
const { readUnified } = await import('../lib/store.js');

function callHttp(service, method, bodyObj = null) {
  return new Promise((resolve) => {
    const raw = bodyObj !== null ? JSON.stringify(bodyObj) : '';
    const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : []);
    req.method = method;
    req.url = '/dsh-z-connector/api/memory-providers';
    req.headers = { 'content-type': 'application/json' };
    let statusCode = 200;
    const chunks = [];
    const res = {
      set statusCode(v) { statusCode = v; },
      get statusCode() { return statusCode; },
      writeHead(code) { statusCode = code; },
      setHeader() {},
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: statusCode, data: text ? JSON.parse(text) : {} });
      },
    };
    service.handleHttp(req, res);
  });
}

try {
  const service = createMemoryProviderHostService({
    stateDir: path.join(dshHome, 'dsh-z-connector'),
    backupDir: path.join(dshHome, 'dsh-z-connector', 'backups'),
    qqbotRoot,
  });

  // 1. GET 列表：默认包含 narrative-card 与 local-vector
  const listRes = await callHttp(service, 'GET');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.ok, true);
  assert.equal(listRes.data.activeProviderId, 'narrative-card');
  const ids = listRes.data.providers.map((p) => p.id);
  assert.ok(ids.includes('narrative-card'));
  assert.ok(ids.includes('local-vector'));

  // 2. POST install 安装模板模块 -> 启用 -> 配置 secret 字段并验证脱敏与保留
  const instRes = await callHttp(service, 'POST', { action: 'install', sourceDir: templateDir });
  assert.equal(instRes.data.ok, true);
  assert.equal(instRes.data.enabled, false);

  const toggleRes = await callHttp(service, 'POST', { action: 'toggle', providerId: 'json-kv-example', enabled: true });
  assert.equal(toggleRes.data.ok, true);

  const cfgRes = await callHttp(service, 'POST', {
    action: 'configure',
    providerId: 'json-kv-example',
    config: {
      maxRecords: 300,
      accessPassphrase: 'super-secret-passphrase-123',
      customPrefix: '【自定义模块召回】',
    },
  });
  assert.equal(cfgRes.data.ok, true);
  assert.equal(cfgRes.data.config.accessPassphrase, '********', 'HTTP 响应必须对 secret 字段脱敏');

  // 再次提交 ********，原密码不得被覆盖成字面量星号
  const cfgKeepSecret = await callHttp(service, 'POST', {
    action: 'configure',
    providerId: 'json-kv-example',
    config: {
      maxRecords: 320,
      accessPassphrase: '********',
    },
  });
  assert.equal(cfgKeepSecret.data.ok, true);
  assert.equal(service.manager.registry.get('json-kv-example').config.accessPassphrase, 'super-secret-passphrase-123');

  // 3. POST switch 切换到第三方模块，验证 unified 配置同步与 inbox 自动摄取落盘
  const swRes = await callHttp(service, 'POST', { action: 'switch', providerId: 'json-kv-example' });
  assert.equal(swRes.data.ok, true);
  assert.equal(readUnified().config.memoryProviders.active, 'json-kv-example');

  const memDir = path.join(dshHome, 'dsh-z-connector', 'memory');
  const qqPrompt = fs.readFileSync(path.join(memDir, CUSTOM_PROMPT_QQ_FILE), 'utf8');
  const biliPrompt = fs.readFileSync(path.join(memDir, CUSTOM_PROMPT_BILI_FILE), 'utf8');
  const petPrompt = fs.readFileSync(path.join(memDir, CUSTOM_PROMPT_PET_FILE), 'utf8');
  const groupMap = JSON.parse(fs.readFileSync(path.join(memDir, CUSTOM_PROMPT_QQ_GROUPS_FILE), 'utf8'));

  assert.ok(qqPrompt.includes('【自定义模块召回】'), `QQ 提示词应使用自定义前缀：${qqPrompt}`);
  assert.ok(qqPrompt.includes('架构评审文档'));
  assert.equal(qqPrompt.includes('群90001专属消息'), false, 'QQ 全局私密提示词不得混入群聊记忆');
  assert.ok(biliPrompt.includes('分布式存储一致性协议'));
  assert.equal(biliPrompt.includes('架构评审文档'), false, 'B站公开提示词不得混入 QQ 私聊内容');
  assert.ok(petPrompt.includes('桌宠专属约定'), `桌宠提示词应包含 Pet 记忆：${petPrompt}`);
  assert.equal(petPrompt.includes('群90001专属消息'), false, '桌宠提示词不得混入 QQ 群聊记忆');
  assert.ok(String(groupMap.blocks['private:10001'] || '').includes('架构评审文档'));
  assert.ok(String(groupMap.blocks['group:90001'] || '').includes('群90001专属消息'), '仅带 groupId 的群事件也必须生成按会话隔离块');

  // 3.5. 内置模块嵌套配置键（injectMaxChars.qq / bili）与 local-vector 配置双向投影校验
  const cfgNarrative = await callHttp(service, 'POST', {
    action: 'configure',
    providerId: 'narrative-card',
    config: { injectMaxChars: { qq: 3100, bili: 1500 }, maxRecords: 800 },
  });
  assert.equal(cfgNarrative.data.ok, true);
  assert.equal(cfgNarrative.data.config.injectMaxChars.qq, 3100);
  assert.equal(cfgNarrative.data.config.injectMaxChars.bili, 1500);
  assert.equal(readUnified().config.memoryCard.injectMaxChars.qq, 3100, '嵌套配置键必须投影回 unified.memoryCard.injectMaxChars.qq');
  assert.equal(readUnified().config.memoryCard.injectMaxChars.bili, 1500, '嵌套配置键必须投影回 unified.memoryCard.injectMaxChars.bili');

  const cfgVector = await callHttp(service, 'POST', {
    action: 'configure',
    providerId: 'local-vector',
    config: { serviceUrl: 'http://127.0.0.1:18765', topK: 6, injectMaxChars: 900 },
  });
  assert.equal(cfgVector.data.ok, true);
  assert.equal(readUnified().config.vectorMemory.serviceUrl, 'http://127.0.0.1:18765');
  assert.equal(readUnified().config.vectorMemory.topK, 6);

  // 3.6. 切换角色联动重载：验证 reloadForCharacterSwitch() 能切换到新角色记忆目录并生成新快照
  let activeChar = 'char_a';
  const charBMem = path.join(dshHome, 'dsh-z-connector', 'characters', 'char_b', 'memory');
  fs.mkdirSync(charBMem, { recursive: true });
  fs.writeFileSync(path.join(charBMem, 'memory-inbox.jsonl'), JSON.stringify({
    at: Date.now() - 1000,
    platform: 'qq',
    kind: 'private',
    conversationKey: 'private:20002',
    sender: '主人',
    isOwner: true,
    private: true,
    direct: true,
    text: '角色B专属记忆：喜欢抹茶拿铁。',
  }) + '\n');
  const charService = createMemoryProviderHostService({
    stateDir: path.join(dshHome, 'dsh-z-connector'),
    backupDir: path.join(dshHome, 'dsh-z-connector', 'backups'),
    qqbotRoot,
    getAgentId: () => activeChar,
    getMemoryPaths: () => ({
      dir: activeChar === 'char_b' ? charBMem : memDir,
      inbox: path.join(activeChar === 'char_b' ? charBMem : memDir, 'memory-inbox.jsonl'),
    }),
  });
  activeChar = 'char_b';
  const reloadRes = await charService.reloadForCharacterSwitch();
  assert.equal(reloadRes.ok, true);
  const charBQqPrompt = fs.readFileSync(path.join(charBMem, CUSTOM_PROMPT_QQ_FILE), 'utf8');
  assert.ok(charBQqPrompt.includes('抹茶拿铁'), '切换角色后必须立即为新角色刷新自定义记忆快照');
  await charService.closeAll();

  // 4. 切换到 local-vector 时 unified.memory.mode 自动同步为 vector，切回 narrative-card 恢复 narrative
  const swVec = await callHttp(service, 'POST', { action: 'switch', providerId: 'local-vector' });
  assert.equal(swVec.data.ok, true);
  assert.equal(readUnified().config.memory.mode, 'vector');

  const swDef = await callHttp(service, 'POST', { action: 'switch', providerId: 'narrative-card' });
  assert.equal(swDef.data.ok, true);
  assert.equal(readUnified().config.memory.mode, 'narrative');

  // 5. 非法动作必须返回结构化 ok:false / code / error / hint
  const badAct = await callHttp(service, 'POST', { action: 'non-existent-action' });
  assert.equal(badAct.status, 400);
  assert.equal(badAct.data.ok, false);
  assert.equal(badAct.data.code, 'MPP_UNKNOWN_ACTION');
  assert.ok(badAct.data.hint);

  // 6. GUI 客户端契约检查：MemoryProviderSchemaForm 与 MemoryProvidersPanel 完整覆盖协议字段类型、嵌套键与调试动作
  const clientSource = fs.readFileSync(path.join(repoRoot, 'plugins', 'dsh-z-connector', 'lib', 'client.js'), 'utf8');
  assert.ok(clientSource.includes('function MemoryProviderSchemaForm'), 'client.js 缺少动态配置表单组件');
  assert.ok(clientSource.includes('function MemoryProvidersPanel'), 'client.js 缺少记忆模块管理面板组件');
  assert.ok(clientSource.includes('getPath(config, pathKeys(f.key))'), '动态表单必须支持点号嵌套配置键读取');
  assert.ok(clientSource.includes('setPath(next, k, v)'), '动态表单必须支持点号嵌套配置键写入');
  assert.ok(clientSource.includes('立即同步记忆'), '记忆模块管理面板缺少立即同步按钮');
  assert.ok(clientSource.includes('检索 / 召回测试'), '记忆模块管理面板缺少检索/召回测试入口');
  assert.ok(clientSource.includes('导出当前记忆 JSON'), '记忆模块管理面板缺少导出记忆 JSON 入口');
  assert.ok(clientSource.includes('["providers", "记忆模块管理"]'), '记忆标签页缺少记忆模块管理子面板入口');
  assert.ok(clientSource.includes('"/memory-providers"'), 'client.js 未调用 /memory-providers 接口');
  for (const fieldType of ['boolean', 'number', 'integer', 'select', 'secret', 'path', 'list', 'object']) {
    assert.ok(clientSource.includes(`"${fieldType}"`), `动态表单缺少对协议字段类型 ${fieldType} 的渲染支持`);
  }

  await service.closeAll();
  console.log('test-memory-provider-api: ALL PASSED');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
