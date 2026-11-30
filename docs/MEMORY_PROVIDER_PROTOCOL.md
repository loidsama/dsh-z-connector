# Memory Provider Protocol (MPP) 技术规范

**协议标识：** `dsh-z-memory-provider`  
**协议版本：** `1.0.0`  
**适用范围：** `dsh_z_connector >= 0.1.0` 内置与第三方可插拔记忆模块

---

## 1. 协议总体架构

Memory Provider Protocol（简称 **MPP**）定义了 `dsh_z_connector` 记忆管理层（Memory Management Layer）与具体记忆实现模块（Memory Provider）之间的标准契约。Connector Core 只依赖本协议暴露的生命周期与业务接口，不绑定任何特定数据库、文件布局、向量引擎、知识图谱或记忆衰减算法。

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                             Connector Core                              │
│   DSH 会话桥接 (bridge.js)  │  作息调度 (scheduler.js)  │  桌宠对话      │
└──────────────────────┬──────────────────────────┬───────────────────────┘
                       │ 标准记忆写入 / 上下文召回 │ 管理与配置 API
┌──────────────────────▼──────────────────────────▼───────────────────────┐
│               Memory Management Layer (MemoryProviderManager)           │
│  · 模块发现与 Manifest 校验    · 能力协商与 Schema 配置校验/脱敏         │
│  · 生命周期状态机编排          · 超时控制 / 异常熔断 / 安全切换回滚       │
└──────────────────────┬──────────────────────────┬───────────────────────┘
                       │ Transport: esm           │ Transport: stdio
          ┌────────────▼────────────┐┌────────────▼────────────┐
          │ 进程内 ESM Provider     ││ 独立子进程 Provider     │
          │ (内置默认 / 轻量扩展)   ││ (JSON-RPC 2.0 / 跨语言) │
          └─────────────────────────┘└─────────────────────────┘
```

---

## 2. 模块通信与运行方式评估决策

针对 Provider 的运行与通信方式，对三种候选方案进行工程对比：

| 评估维度 | 方案 A：进程内 ESM 模块加载 (`esm`) | 方案 B：标准化子进程 IPC (`stdio` JSON-RPC 2.0) | 方案 C：独立常驻微服务 / 网络守护进程 |
| --- | --- | --- | --- |
| **开发难度** | 低（直接导出 JS 对象/工厂函数） | 中（读写标准输入输出行分隔 JSON-RPC） | 高（端口分配、鉴权、服务发现、守护重启） |
| **性能开销** | 极低（微秒级内存函数调用） | 低（毫秒级本地管道序列化） | 中~高（HTTP/gRPC 栈与序列化开销） |
| **安全边界** | 共享宿主进程内存，依赖代码信任与接口沙箱 | 独立地址空间，进程级隔离，受控环境变量 | 独立进程，但本地开放端口增加攻击面 |
| **故障恢复** | 需依靠 Promise 超时与异常捕获隔离同步/异步抛错 | 子进程崩溃不影响宿主，支持退出码检测与受控重启 | 易产生僵尸进程与端口冲突 |
| **跨平台与跨语言** | 仅限 Node.js ESM | 支持任意语言（Node.js / Python / Rust / Go） | 支持任意语言，但部署配置复杂 |
| **第三方接入成本** | 最低（单目录 `manifest.json` + `index.js`） | 低（任意脚本读写 `stdin/stdout`） | 高（需打包独立服务与生命周期脚本） |

**架构决策**：
采用 **「进程内 ESM 为主 + 标准 `stdio` JSON-RPC 2.0 子进程为辅」的双传输层统一抽象**：
1. 内置默认模块（`narrative-card`、`local-vector`）及轻量级 Node.js 扩展采用 `transport: "esm"`，保证零额外部署复杂度与最低唤醒延迟。
2. 需要独立依赖环境、原生扩展（如 Python 科学计算栈、独立二进制存储）或强故障隔离的第三方模块采用 `transport: "stdio"`，由管理器按需拉起并通过行分隔 JSON-RPC 2.0 通信。
3. 两种运行方式共享完全一致的 `manifest.json`、生命周期状态机、配置 Schema 与业务数据结构。

---

## 3. Provider Manifest 规范

每个 Provider 必须在模块根目录提供 `manifest.json`（进程内模块亦可通过模块导出提供同构 `manifest` 对象，但本地安装目录以 `manifest.json` 为准以便静态安全检查，**未启用前绝不执行模块代码**）。

### 3.1 Manifest 完整结构示例

```json
{
  "id": "example-memory",
  "name": "示例记忆模块",
  "version": "0.1.0",
  "protocolVersion": "1.0.0",
  "author": {
    "name": "Example Maintainer",
    "url": "https://example.com"
  },
  "license": "MIT",
  "description": "基于本地结构化存储的通用记忆模块示例",
  "transport": "esm",
  "entry": "index.js",
  "capabilities": [
    "memory.write",
    "memory.query",
    "memory.update",
    "memory.delete",
    "context.recall",
    "session.lifecycle",
    "lifecycle.health",
    "memory.longTerm"
  ],
  "extensions": [],
  "environment": {
    "node": ">=22.13.0",
    "platforms": ["win32", "linux", "darwin"]
  },
  "dependencies": [],
  "permissions": {
    "storage": "local",
    "network": false
  },
  "configVersion": 1,
  "configSchema": [
    {
      "key": "maxRecords",
      "label": "最大记录条数",
      "type": "integer",
      "description": "单个 Agent 保留的最大活跃记忆条数",
      "default": 500,
      "required": false,
      "min": 50,
      "max": 50000,
      "sensitive": false,
      "requiresRestart": false,
      "group": "存储参数"
    }
  ]
}
```

### 3.2 Manifest 字段校验规则

| 字段 | 类型 | 必填 | 校验约束 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 匹配 `^[a-z][a-z0-9_-]{1,47}$`；禁止保留词（`__proto__`, `constructor`, `prototype`, `all`, `none`）。 |
| `name` | `string` | 是 | 1~80 字符，去除首尾空白。 |
| `version` | `string` | 是 | 合法 SemVer（如 `0.1.0`、`1.2.0-beta.1`）。 |
| `protocolVersion` | `string` | 是 | 目标协议 SemVer（当前为 `1.0.0`）。主版本号必须与宿主支持的协议主版本一致。 |
| `author` | `string \| object` | 是 | 字符串（1~120 字符）或 `{ name, email?, url? }`。 |
| `description` | `string` | 是 | 1~500 字符。 |
| `license` | `string` | 否 | SPDX 许可证标识，缺省 `"UNLICENSED"`。 |
| `transport` | `"esm" \| "stdio"` | 否 | 缺省 `"esm"`。 |
| `entry` | `string` | 是 | 模块目录内的相对路径，解析后必须严格位于模块目录内部，禁止 `..` 路径穿越或绝对路径。 |
| `command` | `object` | 条件 | `transport === "stdio"` 时可选：`{ runtime: "node" \| "python", args?: string[] }`；仅允许受控运行时，禁止注入任意 Shell 命令串。 |
| `capabilities` | `string[]` | 是 | 必须包含全部必需能力（见第 6 节）。 |
| `environment` | `object` | 否 | `{ node?: string, platforms?: ("win32"\|"linux"\|"darwin")[] }`，加载前自动核对当前 `process.versions.node` 与 `process.platform`。 |
| `dependencies` | `object[]` | 否 | `[{ name, kind: "npm"\|"service"\|"file"\|"binary", required: boolean, target?: string, description?: string }]`。 |
| `permissions` | `object` | 否 | `{ storage: "local"\|"remote", network?: boolean, endpoints?: string[] }`；声明 `remote` 或 `network: true` 时必须经用户显式授权。 |
| `configVersion` | `integer` | 否 | 正整数，缺省 `1`，用于配置升级迁移。 |
| `configSchema` | `ConfigField[]` | 否 | 动态配置字段声明数组，缺省 `[]`（见第 7 节）。 |

---

## 4. 生命周期规范

### 4.1 状态机划分

严格区分模块的**发现、注册、实例化、初始化与运行态**，避免状态混用：

```text
[discovered] ──register()──► [registered] ──instantiate──► [instantiated]
                                                                 │
       ┌──────────────────────────◄──────────────────────────────┘
       ▼
  initialize() ──成功──► [ready] ◄──healthCheck()──► [degraded]
       │                    │                            │
     失败                   └──────────► close() ◄───────┘
       ▼                                    │
    [error] ───────────close()──────────────▼
                                         [closed]
```

- `discovered`：在扫描目录中读取并校验通过 `manifest.json`，**未加载任何代码**。
- `registered`：纳入管理器注册表，完成协议版本与运行环境预检。
- `instantiated`：模块代码已加载（或子进程已启动），实例对象已创建，但尚未挂载数据目录与业务资源。
- `ready`：`initialize()` 成功完成，可正常处理读写、检索与会话调用。
- `degraded`：运行期连续超时或 `healthCheck()` 返回 `degraded`/`unhealthy`，熔断器打开或降级运行，不阻塞 Connector 主链路。
- `error`：初始化或配置应用失败，记录结构化 `lastError`。
- `closed`：`close()` 执行完毕，文件句柄、定时器或子进程已释放；可重新 `initialize()`。

### 4.2 生命周期接口定义

所有接口均为异步（返回 `Promise`）：

1. **`register(hostInfo)`**（可选静态钩子）
   - 输入：`{ connectorVersion: string, protocolVersion: string, platform: string }`
   - 输出：`{ ok: boolean }`
2. **`initialize(initContext)`**（必需）
   - 输入：
     ```js
     {
       providerId: string,
       protocolVersion: '1.0.0',
       dataDir: string,          // Provider 专属隔离数据目录
       characterDir: string,     // 当前角色记忆目录（若启用角色隔离）
       agentId: string,          // 当前默认 Agent / 角色 ID
       config: Record<string, any>,
       runtime: { nodeVersion: string, platform: string },
       logger: { info(msg, meta?), warn(msg, meta?), error(msg, meta?) } // 自动脱敏日志器
     }
     ```
   - 输出：`{ ok: boolean, status?: 'ready' | 'degraded', metadata?: Record<string, any> }`
3. **`configure(nextConfig, context)`**（可选；声明配置参数时推荐实现）
   - 输入：`nextConfig`（已通过 Schema 校验与默认值填充）、`{ previousConfig, requiresRestart: boolean }`
   - 输出：`{ ok: boolean, applied: boolean, requiresRestart?: boolean }`
   - 若字段标记 `requiresRestart: true` 且模块不支持热更新，管理器自动执行平滑重启（`close -> initialize`）。
4. **`healthCheck()`**（必需）
   - 输出：
     ```js
     {
       ok: boolean,
       status: 'healthy' | 'degraded' | 'unhealthy',
       latencyMs: number,
       checkedAt: string, // ISO-8601
       details?: { records?: number, storageBytes?: number, message?: string, [key: string]: any }
     }
     ```
5. **`startSession(sessionContext)`**（可选，对应 `session.lifecycle`）
   - 输入：`{ agentId: string, sessionId: string, platform: string, scope: string, metadata?: object, startedAt: string }`
   - 输出：`{ ok: boolean, sessionId: string, contextBlock?: string }`
6. **`endSession(sessionContext)`**（可选，对应 `session.lifecycle`）
   - 输入：`{ agentId: string, sessionId: string, platform: string, reason?: string, summary?: string, endedAt: string }`
   - 输出：`{ ok: boolean, sessionId: string, persisted?: boolean }`
7. **`close(reason)`**（必需）
   - 输入：`{ reason?: 'switch' | 'shutdown' | 'disable' | 'reload' | 'uninstall' }`
   - 输出：`{ ok: boolean, closedAt: string }`

---

## 5. 记忆业务接口与标准数据结构

### 5.1 核心标准数据结构

#### (1) 写入事件 / 记忆输入 `MemoryWriteInput`

```js
{
  eventId: string,              // 可选；缺省按 agentId+sessionId+timestamp+content 生成确定性幂等键
  memoryId: string,             // 可选；指定固定记忆 ID 时使用
  agentId: string,              // 必填（缺省归一为 'default'），用于多 Agent 物理/逻辑隔离
  sessionId: string,            // 会话标识，如 'group:123456'、'private:10001'、'pet'、'bili-whale'
  timestamp: string,            // ISO-8601 UTC 时间戳（支持传入毫秒数并统一归一为 ISO-8601）
  eventType: 'dialogue' | 'self_reply' | 'observation' | 'fact' | 'episode' | 'manual' | 'system',
  scope: 'private' | 'group' | 'qq' | 'bili' | 'pet' | 'shared' | 'agent' | 'global',
  content: {
    title?: string,             // 记忆标题（<= 120 字）
    text: string,               // 记忆/消息正文（必填，UTF-16 良构且经基础秘密脱敏）
    replyText?: string          // 可选：关联的 Agent 回复文本
  },
  provenance: {
    platform: string,           // 'qq' | 'bili' | 'pet' | 'manual' | 'external'
    channel?: string,           // 如群名或通道标识
    senderId?: string,
    senderName?: string,
    isOwner?: boolean,
    isSelf?: boolean,
    sourceId?: string           // 上游原始消息/视频/动态 ID
  },
  relations?: {
    conversationKey?: string,
    groupId?: string,
    replyToEventId?: string,
    mergedFrom?: string[]
  },
  importance?: number,          // 1 ~ 100，缺省由 Provider 评估或取 50
  tags?: string[],              // 标签列表（最多 20 个）
  pinned?: boolean,             // 是否置顶保护
  metadata?: Record<string, any>// 扩展元数据（纯 JSON 对象，剔除原型污染键，序列化 <= 16KB）
}
```

#### (2) 标准记忆记录 `MemoryRecord`

```js
{
  memoryId: string,
  eventId: string,
  agentId: string,
  sessionId: string,
  scope: string,
  eventType: string,
  createdAt: string,            // ISO-8601
  updatedAt: string,            // ISO-8601
  lastAccessedAt?: string,      // ISO-8601
  version: number,              // 单调递增版本号，初始为 1
  status: 'active' | 'archived' | 'decayed' | 'deleted',
  clarity?: 'vivid' | 'clear' | 'fuzzy' | 'trace',
  importance: number,           // 1 ~ 100
  pinned: boolean,
  tags: string[],
  content: {
    title: string,
    text: string,
    replyText?: string
  },
  provenance: {
    platform: string,
    channel?: string,
    senderId?: string,
    senderName?: string,
    isOwner?: boolean,
    isSelf?: boolean,
    sourceId?: string
  },
  relations: {
    conversationKey?: string,
    groupId?: string,
    replyToEventId?: string,
    mergedFrom?: string[]
  },
  metadata: Record<string, any>
}
```

#### (3) 检索请求 `MemoryQueryRequest` 与检索结果 `MemoryQueryResult`

```js
// 请求
{
  query?: string,               // 查询关键词或自然语言句子（空串表示按条件列举）
  agentId: string,              // 强制按 Agent 隔离（除非显式跨 Agent 导出）
  sessionId?: string,           // 限定特定会话
  scopes?: string[],            // 允许的作用域集合，如 ['qq', 'shared']
  platform?: string,            // 调用方平台上下文（如 'qq' | 'bili' | 'pet'），用于自动执行跨平台隐私过滤
  speaker?: string,
  tags?: string[],
  pinnedOnly?: boolean,
  minImportance?: number,
  minScore?: number,            // 0 ~ 1 相关性阈值
  since?: string,               // ISO-8601 起始时间
  until?: string,               // ISO-8601 结束时间
  includeArchived?: boolean,    // 是否包含全量归档/历史层
  limit?: number,               // 1 ~ 200，缺省 20
  offset?: number,              // >= 0，缺省 0
  sortBy?: 'relevance' | 'time' | 'importance'
}

// 响应
{
  ok: true,
  providerId: string,
  total: number,
  offset: number,
  limit: number,
  tookMs: number,
  items: Array<{
    record: MemoryRecord,
    score: number,              // 归一化相关性得分 [0, 1]
    matchType: 'exact' | 'lexical' | 'vector' | 'hybrid' | 'filter',
    highlights?: string[]
  }>
}
```

### 5.2 记忆业务接口规范

1. **记忆写入：`write(input)`**（必需，`memory.write`）
   - 幂等性要求：相同 `agentId` 下重复传入同一 `eventId`（或完全一致的确定性事件指纹）时，不得重复插入脏记录，应返回 `{ ok: true, memoryId, status: 'deduplicated', record }`。
   - 返回：`{ ok: true, memoryId: string, status: 'created' | 'deduplicated' | 'merged' | 'skipped', record?: MemoryRecord }`。
2. **记忆检索：`query(request)`**（必需，`memory.query`）
   - 必须遵守 `agentId` 与 `scopes` / `platform` 隔离边界（例如 `platform === 'bili'` 时默认绝不返回 `scope === 'qq'` 或 `scope === 'private'` 的记忆）。
3. **记忆更新：`update(memoryId, patch, options)`**（可选，`memory.update`）
   - `options`：`{ agentId: string, expectedVersion?: number }`（支持乐观并发控制，版本不匹配返回 `MPP_VERSION_CONFLICT`）。
   - `patch`：允许修改 `content`、`importance`、`pinned`、`clarity`、`status`、`tags`、`metadata`。
   - 返回：`{ ok: true, memoryId: string, version: number, record: MemoryRecord }`。
4. **记忆删除：`delete(filter)`**（可选，`memory.delete`）
   - `filter`：`{ agentId: string, memoryId?: string, ids?: string[], sessionId?: string, scope?: string, before?: string, confirmAll?: boolean }`。
   - 安全约束：若未指定 `memoryId` / `ids` / `sessionId` / `scope` / `before` 且 `confirmAll !== true`，必须拒绝整库清空（返回 `MPP_DELETE_SCOPE_REQUIRED`）。
   - 返回：`{ ok: true, deletedCount: number, deletedIds: string[], scopeSummary: string, backupPath?: string }`。
5. **上下文召回：`getContext(request)`**（推荐，`context.recall`）
   - 输入：`{ agentId: string, sessionId?: string, conversationKey?: string, platform: 'qq' | 'bili' | 'pet' | string, query?: string, maxChars: number, runtimeSharing?: object }`。
   - 输出：`{ ok: true, providerId: string, promptBlock: string, charCount: number, truncated: boolean, itemCount: number }`。
   - 兜底机制：若 Provider 未声明 `context.recall`，管理器自动通过 `query({ agentId, sessionId, platform, query, limit: 8 })` 组装受 `maxChars` 严格裁剪的标准上下文块。
6. **批量写入与数据导出**（可选，`memory.batch` / `memory.export`）：
   - `writeBatch(inputs)` -> `{ ok: true, created: number, deduplicated: number, failed: number }`
   - `exportData({ agentId, scope? })` -> `{ ok: true, exportedAt: string, count: number, records: MemoryRecord[] }`

---

## 6. 能力声明机制

能力分为三级，管理器在每次调用前自动对照已激活 Provider 的能力集合：

| 级别 | 能力标识 | 接口映射 | 说明 |
| --- | --- | --- | --- |
| **必需能力（Required）** | `lifecycle.health` | `healthCheck()` | 运行状态与延迟探活 |
| **必需能力（Required）** | `memory.write` | `write()` | 接收对话事件与持久化写入 |
| **必需能力（Required）** | `memory.query` | `query()` | 按作用域与查询条件检索记忆 |
| **可选标准能力（Optional）** | `memory.update` | `update()` | 修改已有记忆正文、置顶或元数据 |
| **可选标准能力（Optional）** | `memory.delete` | `delete()` | 按 ID 或限定作用域删除记忆 |
| **可选标准能力（Optional）** | `context.recall` | `getContext()` | 生成面向模型提示词预算的上下文注入块 |
| **可选标准能力（Optional）** | `session.lifecycle` | `startSession()` / `endSession()` | 会话开启与收尾钩子 |
| **可选标准能力（Optional）** | `memory.longTerm` | — | 声明具备跨会话长期持久化与归档能力 |
| **可选标准能力（Optional）** | `search.structured` | `query()` 高级过滤 | 支持标签、时间窗、发言人、重要度精确过滤 |
| **可选标准能力（Optional）** | `search.vector` | `query()` 向量排序 | 支持基于语义向量的相似度检索 |
| **可选标准能力（Optional）** | `memory.batch` | `writeBatch()` | 高吞吐批量导入/写入 |
| **可选标准能力（Optional）** | `memory.export` | `exportData()` | 导出标准结构化记忆副本 |
| **扩展能力（Extension）** | `ext.<vendor>.<name>` | `invokeExtension(action, payload)` | 如 `ext.narrative.decay`、`ext.vector.rebuildIndex`，通过统一扩展调用入口安全暴露 |

若上层请求了当前 Provider 未声明的可选能力，管理器立即返回结构化错误 `MPP_CAPABILITY_UNSUPPORTED`，不抛出未捕获异常。

---

## 7. 动态配置协议（Config Schema 规范）

每个配置项通过纯数据 JSON 描述，GUI 据此自动生成受控表单，**严禁 Provider 注入 HTML、CSS 或可执行前端脚本**。

### 7.1 支持的字段类型与 GUI 映射

| `type` | 值类型 | 动态生成的 GUI 控件 | 支持的校验属性 |
| --- | --- | --- | --- |
| `string` | `string` | 单行文本输入框（`wide: true` 时多行/宽框） | `required`, `minLength`, `maxLength`, `pattern`, `placeholder` |
| `number` | `number` | 数值输入框（支持小数） | `required`, `min`, `max`, `step` |
| `integer` | `number` | 整数输入框（自动取整校验） | `required`, `min`, `max`, `step` |
| `boolean` | `boolean` | 开关控件（Switch） | `default` |
| `select` | `string` | 下拉选择框（Select） | `options: [{ value, label }]`（值必须命中枚举） |
| `secret` | `string` | 密码输入框（后端读取一律脱敏为 `********`，保存 `********` 自动保留原密钥） | `required`, `minLength`, `maxLength`, `sensitive: true` |
| `path` | `string` | 路径输入框 + 本机原生「浏览…」按钮 | `pathKind: 'file' \| 'dir'`, `mustExist` |
| `list` | `string[]` | 逗号分隔标签列表编辑器（`ListInput`） | `maxItems`, `itemMaxLength` |
| `object` | `object` | 受控 JSON 语法校验编辑器（`JsonCell`） | `maxBytes`（拒绝原型污染键） |

---

## 8. 错误处理规范

所有管理接口与 Provider 调用失败均返回统一的 `MemoryErrorPayload`：

```json
{
  "ok": false,
  "code": "MPP_INIT_FAILED",
  "type": "INIT_ERROR",
  "error": "初始化记忆模块失败：索引文件不可读",
  "phase": "initialize",
  "retryable": false,
  "hint": "检查模块数据目录读写权限，或在模块管理页执行健康检查与恢复备份",
  "providerId": "local-vector",
  "diagnostics": {
    "at": "2026-11-28T13:30:00.000Z"
  }
}
```

### 8.1 标准错误分类表

| `type`（错误类型） | 典型 `code` | `phase` | 默认 `retryable` | 触发场景与隔离策略 |
| --- | --- | --- | --- | --- |
| `CONFIG_ERROR` | `MPP_CONFIG_INVALID`<br>`MPP_CONFIG_MISSING_REQUIRED` | `configure` | `false` | 字段类型不符、越界、必填项缺失或正则不匹配；拒绝落盘并定位具体字段。 |
| `INIT_ERROR` | `MPP_INIT_FAILED`<br>`MPP_DEPENDENCY_MISSING` | `initialize` | `false` | 缺少运行时依赖、存储目录不可写或初始化抛错；模块进入 `error` 态，切换流程自动回滚。 |
| `RUNTIME_ERROR` | `MPP_RUNTIME_ERROR`<br>`MPP_TIMEOUT` | `runtime` | `true` | 调用超时（默认 15s）或未预期异常；计入熔断统计，连续失败进入 `degraded` 态。 |
| `QUERY_ERROR` | `MPP_QUERY_FAILED` | `query` | `true` | 检索服务暂不可达或索引缺失；唤醒链路安全降级为空上下文块，不中断聊天回复。 |
| `STORAGE_ERROR` | `MPP_STORAGE_FAILED`<br>`MPP_DELETE_SCOPE_REQUIRED`<br>`MPP_VERSION_CONFLICT` | `write` / `update` / `delete` | `false` / `true` | 磁盘写入失败、乐观锁冲突或缺少删除范围限制。 |
| `PERMISSION_ERROR` | `MPP_PERMISSION_DENIED`<br>`MPP_UNTRUSTED_PROVIDER`<br>`MPP_REMOTE_NOT_AUTHORIZED` | `register` / `initialize` | `false` | 第三方模块未经用户启用、路径越界或未授权远程网络传输。 |
| `PROTOCOL_INCOMPATIBLE` | `MPP_MANIFEST_INVALID`<br>`MPP_PROTOCOL_INCOMPATIBLE`<br>`MPP_CAPABILITY_UNSUPPORTED` | `register` / `invoke` | `false` | Manifest 缺失必填项、协议主版本不兼容或调用了未声明的能力。 |
| `PROVIDER_UNAVAILABLE` | `MPP_PROVIDER_NOT_FOUND`<br>`MPP_PROVIDER_CLOSED`<br>`MPP_CIRCUIT_OPEN` | `dispatch` | `true` | 目标模块不存在、已关闭或处于熔断冷却期。 |

---

## 9. 协议版本兼容与配置迁移规范

1. **协议版本协商**：遵循 SemVer 2.0。当前宿主协议版本为 `1.0.0`，接受 `protocolVersion` 主版本为 `1`（`1.x.x`）的所有模块；主版本不匹配时在注册期直接标记 `MPP_PROTOCOL_INCOMPATIBLE` 并禁止启用。
2. **新增能力向前兼容**：未来 `1.1+` 协议新增接口一律作为可选能力加入，旧版 `1.0` Provider 无需改动即可继续运行。
3. **配置平滑迁移**：
   - Provider 可选实现 `migrateConfig(oldConfig, fromVersion, toVersion)`，当持久化的 `configVersion < manifest.configVersion` 时，管理器先备份旧配置再调用迁移函数并校验新 Schema。
   - **存量系统兼容**：合体层保留 `unified.memory.mode`（`narrative` / `vector`）与 `unified.memoryCard`、`unified.vectorMemory` 原位不变，新增 `unified.memoryProviders`；当激活内置 `narrative-card` 或 `local-vector` 时双向同步配置，确保老配置与既有自动化测试零破坏兼容。

---

## 10. 安全与权限设计

1. **本地优先与远程显式授权**：默认只允许 `permissions.storage = "local"`；声明 `remote` 或 `network: true` 的第三方模块，必须在配置中显式开启授权开关（`allowRemoteStorage: true`）方可初始化。
2. **默认禁用第三方代码**：本地安装或放入 `~/.dsh/dsh-z-connector/memory-providers/` 的第三方模块一律默认 `enabled: false`；未启用前只解析静态 JSON `manifest.json`，绝不 `import()` 或启动子进程。
3. **目录与路径边界**：每个第三方模块仅分配独立数据沙箱目录 `~/.dsh/dsh-z-connector/memory-providers-data/<providerId>/`（按 `agentId` 子目录隔离）；安装与卸载严格执行安装标记文件（`.dsh-memory-provider.json`）核验，卸载一律采用移入 `backups/uninstalled-provider-*` 归档，不硬删用户记忆数据。
4. **密钥全链路脱敏**：所有 `type: "secret"` 或 `sensitive: true` 的配置字段在 API 读取、错误诊断与日志输出中强制掩码为 `********`。

---

## 11. 安全模块切换流程（原子回滚）

当用户在 GUI 请求从 `Provider A` 切换到 `Provider B` 时，管理器严格按事务步骤执行：

1. **静态与权限预检**：确认 `Provider B` 已注册、协议兼容、运行环境与必需依赖满足、若为第三方模块已获用户启用授权。
2. **配置完整性校验**：对照 `Provider B` 的 `configSchema` 校验当前配置（特别是 `required: true` 字段与远程授权开关）。
3. **预热初始化与探活**：在不中断 `Provider A` 的前提下实例化并执行 `B.initialize()` 与 `B.healthCheck()`，要求返回 `ok: true` 且 `status !== 'unhealthy'`。
4. **原子指针切换**：更新活动 Provider 指针并持久化配置，刷新当前角色上下文缓存。
5. **优雅关闭旧模块**：等待 `Provider A` 在途读写排空后执行 `A.close({ reason: 'switch' })`（**绝不删除或改动 A 的历史数据**）。
6. **异常回滚**：若步骤 1~3 任一环节失败，清理 `Provider B` 的半初始化句柄，保持 `Provider A` 继续处于活动可用状态，并向 GUI 返回结构化失败原因与修复提示。

---

## 12. 协议测试方案

为确保协议与实现工程可靠，建立四层自动化验证：

1. **协议契约一致性测试（`scripts/test-memory-provider-protocol.mjs`）**：
   - Manifest 合法/非法字段、路径穿越拦截、协议主次版本兼容判定、能力集校验、Config Schema 全类型校验、秘密字段脱敏与还原、统一错误对象归一化。
2. **内置与子进程 Provider 一致性测试（`scripts/test-memory-provider-manager.mjs`）**：
   - 使用同一套协议一致性测试套件（Contract Suite）同时验证默认模块 `narrative-card`、内置模块 `local-vector` 以及 `stdio` JSON-RPC 子进程 Provider：注册、发现、初始化、`write`（含重复事件幂等）、`query`、`update`（含版本递增与冲突）、`delete`（含无范围拦截与按范围删除）、`startSession`/`endSession`、`getContext`、磁盘持久化重启恢复、安装与归档卸载。
3. **多维隔离与故障稳定性测试（`scripts/test-memory-provider-isolation.mjs`）**：
   - 多 Agent（`agentId`）物理隔离、多会话（`sessionId` / `group` vs `private`）与跨平台（`qq` vs `bili`）隐私隔离、并发读写串行安全、Provider 抛错/超时熔断降级、子进程异常退出隔离、目标模块初始化失败时的自动回滚恢复。
4. **宿主 API 与动态 GUI 契约测试（`plugins/dsh-z-connector/scripts/test-memory-provider-api.mjs`）**：
   - 验证 `/dsh-z-connector/api/memory-providers` 全部管理动作（列表、详情、配置保存与脱敏、健康检查、初始化/关闭、安全切换、安装/卸载）及 `client.js` 动态配置渲染契约。
