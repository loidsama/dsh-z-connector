# Memory Provider 开发指南（MPP v1.0）

本文档面向希望为 **DSH-Z-Connector** 开发第三方记忆模块（Memory Provider）的开发者，说明如何从零构建、配置、调试与安装符合 [`MPP v1.0`](MEMORY_PROVIDER_PROTOCOL.md) 标准的记忆扩展。

仓库内提供完整可运行的参考模板：[`examples/memory-provider-template/`](../examples/memory-provider-template/)。

---

## 1. 选择运行模式

MPP v1.0 支持两种模块运行与通信机制，业务接口与配置规范完全一致：

| 模式 | `transport` 取值 | 适用场景 | 隔离特性 |
| --- | --- | --- | --- |
| **进程内 ESM 模块** | `"esm"`（默认） | 纯 Node.js 记忆实现（本地 JSON、SQLite、轻量图谱、HTTP 向量库客户端） | 低延迟函数调用，由 `MemoryProviderManager` 提供超时控制与连续失败熔断保护 |
| **独立子进程模式** | `"stdio"` | Python / Go / Rust 外部引擎，或需要独立内存空间的重型索引服务 | 行分隔 `JSON-RPC 2.0 over stdio`，自动剥离宿主敏感环境变量，子进程崩溃不影响宿主且支持自动拉起 |

---

## 2. 最小模块目录结构

每个第三方 Memory Provider 是一个独立文件夹，根目录必须包含 `manifest.json` 与入口脚本：

```text
my-memory-provider/
├── manifest.json       # 必需：模块元信息、能力声明与动态配置定义
├── index.js            # 必需：ESM 入口（或 stdio 子进程脚本）
└── README.md           # 可选：模块说明文档
```

---

## 3. 编写 `manifest.json`

```json
{
  "id": "sqlite-fts-example",
  "name": "SQLite 全文检索记忆模块",
  "version": "0.1.0",
  "protocolVersion": "1.0.0",
  "author": {
    "name": "Your Name"
  },
  "license": "MIT",
  "description": "基于本地文件的全文检索记忆模块示例。",
  "entry": "./index.js",
  "transport": "esm",
  "capabilities": [
    "lifecycle.health",
    "memory.write",
    "memory.query",
    "memory.update",
    "memory.delete",
    "context.recall",
    "session.lifecycle"
  ],
  "permissions": {
    "storage": "local",
    "network": false
  },
  "environment": {
    "node": ">=20.0.0",
    "platforms": ["win32", "darwin", "linux"]
  },
  "configVersion": 1,
  "configSchema": [
    {
      "key": "maxItems",
      "type": "integer",
      "label": "单角色最大记忆条数",
      "description": "超出上限后淘汰未置顶的最早记录。",
      "default": 1000,
      "min": 50,
      "max": 100000,
      "group": "存储参数"
    },
    {
      "key": "remoteApiKey",
      "type": "secret",
      "label": "外部服务密钥（可选）",
      "description": "GUI 中自动按密码框渲染并在接口返回与日志中脱敏为 ********。",
      "default": "",
      "group": "安全凭证"
    }
  ]
}
```

### 关键校验规则

1. **模块 ID**：`^[a-z][a-z0-9_-]{1,47}$`，不得使用 `default`、`all`、`none` 或内置保留标识（`narrative-card`、`local-vector`）。
2. **必需能力**：`capabilities` 至少包含 `lifecycle.health`、`memory.write`、`memory.query`。
3. **路径安全**：`entry` 必须为模块目录内的相对路径，禁止绝对路径、父目录穿越（`..`）与符号链接。
4. **网络与远程权限**：若模块访问外部网络或云端存储，必须在 `permissions` 中声明 `"network": true`（或 `"storage": "remote"`）；用户在 GUI 显式勾选远程授权前，Connector 拒绝初始化该模块。

---

## 4. 实现 ESM 记忆模块接口

入口文件需导出 `createProvider()` 工厂函数（可选导出 `register(hostInfo)` 预检钩子）：

```javascript
import fs from 'node:fs';
import path from 'node:path';

export function createProvider() {
  let dataDir = '';
  let config = {};
  let ready = false;

  return {
    async initialize(ctx) {
      dataDir = ctx.dataDir; // Connector 为当前模块分配的独立数据沙箱目录
      config = ctx.config ?? {};
      fs.mkdirSync(dataDir, { recursive: true });
      ready = true;
      ctx.logger?.info('Provider initialized');
      return { ok: true, status: 'ready' };
    },

    async configure(nextConfig) {
      config = { ...config, ...nextConfig };
      return { ok: true, requiresRestart: false };
    },

    async healthCheck() {
      return {
        ok: ready,
        status: ready ? 'healthy' : 'unhealthy',
        latencyMs: 1,
        checkedAt: new Date().toISOString(),
        details: { maxItems: config.maxItems },
      };
    },

    async write(input) {
      // input 已经过协议层校验与归一化：
      // input.agentId / input.sessionId / input.eventId / input.scope
      // input.content = { title, text, replyText? }
      // 注意：对相同 (agentId, eventId) 的重复写入应返回 status: 'deduplicated'
      return {
        ok: true,
        status: 'created',
        memoryId: input.memoryId,
        eventId: input.eventId,
      };
    },

    async query(req) {
      // 必须严格按 req.agentId 隔离不同角色的数据，
      // 并在指定 req.sessionId 或 req.platform === 'bili' 时遵守会话/跨平台隐私边界
      return {
        ok: true,
        total: 0,
        offset: req.offset,
        limit: req.limit,
        items: [], // [{ record, score, matchType }]
      };
    },

    async getContext(req) {
      // 返回注入对话提示词的精简上下文文本（长度不超过 req.maxChars）
      return {
        ok: true,
        promptBlock: '',
        charCount: 0,
        truncated: false,
        itemCount: 0,
      };
    },

    async close() {
      ready = false;
      return { ok: true };
    },
  };
}
```

> **提示**：如果模块未声明 `context.recall` 能力或未实现 `getContext()`，`MemoryProviderManager` 会自动调用模块的 `query()` 接口并按 `maxChars` 预算合成标准上下文块。

---

## 5. 实现独立子进程（`stdio`）模块

当 `"transport": "stdio"` 时，Connector 会启动受控运行时（`node` 或 `python`），通过标准输入（`stdin`）发送单行 JSON-RPC 2.0 请求，并从标准输出（`stdout`）读取单行 JSON-RPC 2.0 响应；`stderr` 仅用于输出诊断日志。

### 请求与响应格式

请求（宿主 → 子进程 `stdin`）：

```json
{"jsonrpc":"2.0","id":1,"method":"write","params":{"memoryId":"mem_01","eventId":"evt_01","agentId":"default","sessionId":"private:1001","scope":"private","content":{"title":"偏好","text":"喜欢喝无糖美式"}}}
```

成功响应（子进程 `stdout` → 宿主）：

```json
{"jsonrpc":"2.0","id":1,"result":{"ok":true,"status":"created","memoryId":"mem_01","eventId":"evt_01"}}
```

结构化错误响应：

```json
{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"Storage locked","data":{"code":"MPP_STORAGE_FAILED","type":"STORAGE_ERROR","retryable":true,"hint":"检查数据库文件锁"}}}
```

可直接参考或复用 [`examples/memory-provider-template/stdio-worker.mjs`](../examples/memory-provider-template/stdio-worker.mjs)。

---

## 6. 动态 GUI 配置表单规范（`configSchema`）

Connector 设置界面无需为特定模块编写前端代码，而是直接解析 `manifest.json` 中的 `configSchema` 动态渲染配置弹窗。支持的 9 种字段类型：

| `type` | 界面渲染控件 | 支持的校验属性 |
| --- | --- | --- |
| `string` | 单行文本框（`maxLength > 300` 自动切换多行文本域） | `required`、`minLength`、`maxLength`、`pattern`、`default` |
| `number` | 浮点数输入框 | `min`、`max`、`step`、`default` |
| `integer` | 整数输入框 | `min`、`max`、`default` |
| `boolean` | 开关复选框 | `default` |
| `select` | 下拉选择框 | `options: [{ value, label }]`、`default` |
| `secret` | 密码输入框（自动 `********` 脱敏与回写还原） | `required`、`minLength`、`maxLength` |
| `path` | 路径输入框 + 原生系统文件/文件夹「浏览…」按钮 | `pathKind: "dir" \| "file"`、`requiresRestart` |
| `list` | 逗号分隔标签列表编辑器 | `default` |
| `object` | 带实时语法校验的 JSON 对象编辑框 | `default`（体积上限 64KB） |

若某个字段声明了 `"requiresRestart": true`，用户在 GUI 修改该字段并保存后，`MemoryProviderManager` 会自动关闭并重新初始化该模块使新路径或连接参数立即生效。

---

## 7. 默认内置模块说明

系统开箱提供两个严格实现 `MPP v1.0` 协议的内置模块：

1. **`narrative-card`（默认激活）**：代码位于 [`src/providers/narrative-memory-provider.js`](../src/providers/narrative-memory-provider.js)。采用本地 JSON 活跃衰减记忆卡 + Append-only JSONL 全量归档双层结构，无需额外外部服务即可持久保存与按会话召回记忆。
2. **`local-vector`**：代码位于 [`src/providers/vector-memory-provider.js`](../src/providers/vector-memory-provider.js)。支持本地或云端 Embedding 模型的 Float32 语义向量检索；当 Embedding 服务离线时自动平滑回退至词法与重要度检索，保证写入不丢失、查询不中断。

---

## 8. 本地安装、测试与排错

1. **运行协议一致性单测**：可参照 [`scripts/test-memory-provider-manager.mjs`](../scripts/test-memory-provider-manager.mjs) 中的 `runConformanceSuite` 函数，对自定义模块执行注册、初始化、幂等写入、查询、乐观锁更新、安全删除、上下文裁剪与重启持久化全套验证。
2. **GUI 安装与切换**：
   - 打开 **DSH-Z-Connector 设置 → 记忆 → 记忆模块管理**；
   - 在「本地安装第三方记忆模块」选择模块目录并点击 **安装模块**；
   - 新安装的第三方模块默认处于 **未启用** 状态，点击 **启用模块** → **健康检查** → **设为当前使用** 完成切换。
3. **诊断排错**：点击模块卡片上的 **日志与诊断** 按钮，可查看最近 50 条脱敏运行日志、健康检查耗时以及结构化错误码与修复建议（`hint`）。
