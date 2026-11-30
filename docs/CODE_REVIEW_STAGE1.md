# 阶段一：现有代码审查与架构评估报告

**项目名称：** `dsh_z_connector`  
**项目版本：** `0.1.0`  
**审查范围：** 仓库全量源码（`src/`、`plugins/dsh-z-connector/`、`dsh/agent-presets/`、`public/`、`scripts/`）及核心工程配置

---

## 1. 工作区状态核查结论

1. **目录与版本状态**：
   - 根目录 [`package.json`](../package.json)、插件 [`plugins/dsh-z-connector/package.json`](../plugins/dsh-z-connector/package.json)、[`README.md`](../README.md) 与 [`release/install-manifest.json`](../release/install-manifest.json) 版本号均一致为 `0.1.0`。
   - `node scripts/test-release-manifest.mjs` 校验通过（510 个发布跟踪文件，0 不符 / 0 缺失）。
   - `node scripts/test-core-rev-sync.mjs` 校验通过（插件对 `src/*.js` 共 48 处相对引用，`memory-card.js` 的 `?rev=` 参数三处严格一致）。
2. **Git 与依赖状态**：
   - 当前目录不包含 `.git` 元数据目录（遵守工作区保护约束，不执行 `git init`）。
   - 第一阶段清理已移除 `node_modules/`，保留完整 `package-lock.json`。
3. **遗留细节发现**：
   - `node scripts/version.mjs check` 通过，但提示缺少 `CHANGELOG.md`（将在文档完善阶段补齐 `0.1.0` 记录）。
   - `node scripts/privacy-scan.mjs` 在默认无本地规则文件时仅报告存量源码注释中的通用盘符示例（如 `snowluma-install.js`、`snowluma-conn.js`、`pet.js`）以及前端表单状态绑定表达式误报，无任何真实密钥或个人路径残留。

---

## 2. 当前架构说明

`dsh_z_connector` 采用**宿主内插件进程 + 独立桥接守护进程**的双进程协同拓扑，运行数据采用双状态目录隔离：

### 2.1 进程拓扑

| 进程 / 组件 | 入口文件 | 运行位置 | 核心职责 |
| --- | --- | --- | --- |
| **DSH 宿主插件（Host Plugin）** | [`plugins/dsh-z-connector/lib/index.js`](../plugins/dsh-z-connector/lib/index.js) | DSH 宿主进程内（Cordis 插件） | 注册 `/dsh-z-connector/api/*` 管理路由、`/dsh-z-connector/ext/*` 扩展路由与 `/dsh-z-connector/pet-api/*` 桌宠路由；托管 14 标签 React GUI（`client.js`）；启停与巡检桥接子进程；运行 B站作息调度器（`scheduler.js`）；单写者维护叙事记忆卡与向量记忆索引；采集 `session/event` Token 账单；管理多角色切换与快照。 |
| **独立桥接进程（Connector Bridge）** | [`src/bridge.js`](../src/bridge.js) | 独立 Node.js 进程（`state/bridge.lock` 单实例锁） | 连接 OneBot v11 网关（WebSocket + HTTP）；连接 DSH Web 网关（RPC + `/api/remote.mux` 事件流）；管理会话映射、唤醒合并、回合熔断、对话收尾与目的机制主动搭话；提供本地管理控制台（默认 `127.0.0.1:3100`）及受控 Agent HTTP 接口。 |
| **受控 MCP 工具服务** | `src/mcp-snowluma-safe.js`<br>`src/mcp-host-server.js`<br>`src/mcp-web-search-safe.js` | 由 DSH MCP Client 按 `stdio` 拉起 | 向受限预设会话提供 39 个白名单校验后的 `qq_*` 动作工具、网关只读探活工具以及带全链路 SSRF 防护的 `web_search` / `web_fetch`。 |
| **预设与执行期工具守卫** | `dsh/agent-presets/{qq-chat,qq-chat-v2}/`<br>`plugins/dsh-z-connector/qq-tool-restrict.mjs` | DSH Profile Bundle Patch | 在工具注册期 `tools.restrict` 隐藏 45+ 个本地执行/文件/子代理工具，并在执行期 `tools.guard` 强制执行工具前缀白名单拦截。 |

### 2.2 双状态目录边界

- `<仓库根>/config.json` 与 `<仓库根>/state/`：归属桥接进程，存放 QQ 连接与策略配置、会话映射 `sessions.json`、二代状态 `social-v2.json`、黑话词库、表情库、控制台令牌与桥接日志。
- `~/.dsh/dsh-z-connector/`（可通过 `DSH_HOME` 覆盖）：归属宿主插件，存放合体层配置 `config.json`、B站配置与凭据 `bili.config.json` / `bili/`、多角色包 `characters/<id>/`、桌宠状态 `pet/`、每日 Token 账单与备份 `backups/`。

---

## 3. 现有功能清单（基于真实源码核实）

| 能力域 | 实现状态 | 对应源码模块 | 实际运行机制说明 |
| --- | --- | --- | --- |
| **1. DSH 原生接入与通信** | 已实现 | `src/dsh-client.js`, `src/dsh-port.js` | 动态发现 DSH Web 端口（`discoverDshBaseUrl` / `state/dsh-port.json`）；支持本地 `.credentials.yaml` HMAC 浏览器会话 Cookie 离线铸造与 Launch Token 换票双路径；封装斜杠一元 RPC（`session/create`, `session/prompt`, `session/cancel`, `session/projections` 等）。 |
| **2. Agent 消息收发** | 已实现 | `src/bridge.js`, `src/outbox.js`, `src/md-to-plain.js` | 入站解析文本、引用回复、合并转发（`forward.js`）、图片多模态与表情语义；出站经过白名单校验、敏感路径/令牌正则硬拦截（`sensitive.js`）、断线队列补发（`outbox.js`）。 |
| **3. 消息路由与会话管理** | 已实现 | `src/bridge.js`, `src/session-map.js`, `src/session-rollover.js`, `src/allowlist.js` | 支持 `chat`、`closed-agent`、`reserved`、`reserved2`（`simulation`）四模式；按 `group:<id>` / `private:<id>` 隔离 DSH 会话；权限或模式变更自动退役旧会话并轮换 `agentToken`；支持长上下文自动滚动交接。 |
| **4. 流式消息与事件处理** | 已实现 | `src/dsh-client.js` | 基于 WebSocket `/api/remote.mux` 订阅 `session/follow` 增量帧与 `$events` 远程事件流，断线自动失效旧凭据并重放 `_desiredFollows`；旧宿主 404 时自动降级 `/api/events` 游标轮询。 |
| **5. Agent 主动消息处理** | 已实现 | `src/purpose-engine.js`, `src/greeting-schedule.js`, `plugins/dsh-z-connector/lib/pet-purpose.js`, `scheduler.js` | 包含基于驱力与近期记忆提炼的「目的机制」（支持 QQ 私聊与桌面分身双载体互斥切换、安静时段、空闲检测、每日配额）、早安定时问候及 B站作息窗口唤醒。 |
| **6. 工具调用与用户审批** | 已实现 | `plugins/dsh-z-connector/qq-tool-restrict.mjs`, `src/dsh-client.js`, `src/question-answers.js`, `src/owner-audit.js` | 群聊预设物理剥离本地工具；DSH 触发 `question/requested` 或 `approval/requested` 时经 `$events` 捕获，支持 `[仅主人]` 权限帧校验、单选/多选回执编码（`$events/result`）、超时回收与特权审计落盘。 |
| **7. 插件加载与生命周期** | 已实现 | `plugins/dsh-z-connector/lib/index.js`, `lib/extensions.js`, `lib/platforms.js`, `scripts/setup-dsh.mjs` | 宿主侧通过 `ctx.effect` 统一回收定时器、事件监听与子服务；内置 `ExtensionHost`（默认禁用第三方扩展，支持独立路由与事件总线）与 `PlatformRegistry`。 |
| **8. 现有记忆功能** | 已实现（待解耦协议化） | `src/memory-card.js`, `src/vector-memory.js`, `plugins/dsh-z-connector/lib/{memory-card,vector-memory,memory}.js` | 具备叙事衰减记忆卡 + 全量 JSONL 档案、独立向量语义记忆、会话内轻量工作记忆及跨平台脱敏同步四套机制，但尚未抽象为通用可插拔协议。 |
| **9. 图形化配置界面** | 已实现 | `plugins/dsh-z-connector/lib/client.js`, `public/console.html` | DSH 内置 14 标签设置窗口（支持深浅色主题自适应、配置版本戳防并发覆盖、脱敏保存）与独立浏览器桥接控制台。 |
| **10. 监控、日志与异常恢复** | 已实现 | `src/turn-guard.js`, `src/gate-events.js`, `plugins/dsh-z-connector/lib/doctor.js`, `lib/compat.js` | 日志定长轮转、单回合步数/重复错误/预算熔断、L0~L3 闸门事件中心、2 分钟桥接端口漂移自愈、插件冲突扫描与备份恢复。 |

---

## 4. 核心模块调用关系

```text
[外部交互通道]
  ├─ OneBot WS/HTTP ──► src/bridge.js (handleIncoming)
  │                       ├─ allowlist / deny.users / fish-guard / token-guard
  │                       ├─ appendMemoryInboxEvent() ──► memory-inbox.jsonl
  │                       ├─ 读取人设层 + 记忆注入块 (narrative prompt 或 vector recall)
  │                       └─ NodeApiClient.callUnary('session/prompt') ──► [DSH 宿主]
  │                                                                          ├─ remote.mux 事件流 (turn/end, $events 审批)
  │                                                                          └─ stdio MCP ──► mcp-snowluma-safe.js ──► bridge :3100 ──► OneBot 出站
  ├─ B站作息定时器 ───► plugins/dsh-z-connector/lib/scheduler.js
  │                       ├─ 拼装人设 + 自我锚点 + 对齐简报 + B站记忆块
  │                       └─ ctx.sessionController.prompt() ──► tools/bili.mjs ──► bili-memory.json
  └─ 桌面分身客户端 ──► /dsh-z-connector/pet-api/* (pet-api.js -> pet-chat.js)
                          ├─ 读取人设 + 记忆注入块 + 目的状态
                          ├─ 调用宿主 ctx.llm 生成回复 + voice-tts.js 合成语音
                          └─ appendMemoryInboxEvent() ──► memory-inbox.jsonl
```

---

## 5. 现有记忆模块深度分析

当前仓库内实际上并存**四套职责不同但紧耦合于业务代码**的记忆机制：

1. **叙事记忆卡 + 全量档案（`src/memory-card.js` + `plugins/dsh-z-connector/lib/memory-card.js`）**
   - **优点**：纯本地 JSON + Append-only JSONL，无原生编译依赖；具备人类式清晰度阶梯衰减（`vivid -> clear -> fuzzy -> trace -> forgotten`）、初次相遇与 30 天「最初」锚点保护、情绪/约定重要度打分、群互通圈与主人私聊隔离、80/90/100% 容量告警以及 10GB 级全量永久归档。
   - **局限**：接口围绕内部卡结构定制，缺少通用协议层面的标准化 `query` / `update` / `delete` / `getContext` 封装。
2. **向量语义记忆（`src/vector-memory.js` + `plugins/dsh-z-connector/lib/vector-memory.js`）**
   - **优点**：按 `modelSpace` 隔离二进制 Float32 索引，混合余弦相似度（0.65）、词法重合（0.15）、重要度（0.10）与时间新近度（0.10），支持本地 Ollama 运行时包与云端 OpenAI 兼容 Embedding。
   - **局限**：仅实现了摄取追加与只读检索，未提供标准单条更新/删除协议接口，且配置项硬编码在 `MemoryTab` 与 `store.js` 中。
3. **会话轻量工作记忆（`src/bridge.js` `/api/socialV2/memory*` + `qq_memory_*`）**
   - 面向单个 QQ 会话短期上下文（`activeTopic`、`pendingThought`、`memberImpression`），存储在 `state/social-v2.json`。属于会话级工作台（Scratchpad），应保留原有 MCP 工具语义不变。
4. **跨平台公开近况脱敏同步（`plugins/dsh-z-connector/lib/memory.js` + `src/bili-memory.js`）**
   - 负责 `QQ ⇄ B站` 公开摘要搬运与多重 PII/凭据脱敏审计，属于跨平台隐私桥接服务，与底层存储 Provider 正交，应独立保留。

---

## 6. 当前架构存在的问题

1. **记忆层二元硬编码（核心痛点）**：
   - `store.js`、`bridge.js`、`scheduler.js` 与 `client.js` 均硬编码 `memory.mode === 'vector' ? ... : 'narrative'`。第三方开发者无法在不改动核心源码的情况下接入自定义记忆模块（如 SQLite FTS、知识图谱、外部记忆服务或自定义衰减算法）。
2. **缺少统一的 Memory Provider 协议与生命周期管理**：
   - 现有记忆模块没有统一的 Manifest 描述、能力声明（Capabilities）、生命周期钩子（`register` / `initialize` / `configure` / `healthCheck` / `startSession` / `endSession` / `close`）与标准化错误码体系。
3. **桌宠通道记忆读取不一致**：
   - `plugins/dsh-z-connector/lib/pet-chat.js` 的 `memoryBlock()` 仅硬编码读取 `memoryCardPromptBlock('qq')`，当用户切换至向量记忆或第三方 Provider 时，桌宠对话无法获得对应 Provider 的上下文召回。
4. **缺少基于配置 Schema 的动态 GUI 渲染与安全切换机制**：
   - 第三方记忆模块没有标准配置参数声明机制；切换记忆实现时缺乏前置健康检查、配置完整性校验与失败自动回滚保护。
5. **外部通信接口与核心路由缺少显式契约层**：
   - `plugins/dsh-z-connector/lib/platforms.js` 仅提供平台状态与简报元数据注册，`src/` 核心层缺少标准化的外部通道适配契约（External Interface Layer），不利于后续扩展新的外部客户端适配器。

---

## 7. 需要调整的部分与兼容性风险控制

### 7.1 架构完善清单

1. **建立标准 Memory Provider Protocol（`src/memory-provider-protocol.js`）**：定义协议版本、Manifest 校验、能力声明、动态配置 Schema、统一数据结构与结构化异常规范。
2. **实现 Memory Management Layer（`src/memory-provider-manager.js` + `plugins/dsh-z-connector/lib/memory-providers.js`）**：支持内置与第三方本地模块发现、注册、生命周期状态机、进程内 ESM 与独立子进程 `stdio` JSON-RPC 双运行模式、超时与熔断隔离、安全切换回滚及本地安装/归档卸载。
3. **适配默认内置 Provider 与向量内置 Provider（`src/providers/`）**：
   - 将现有叙事记忆卡引擎封装为默认内置 Provider（`narrative-card`），开箱即用、零外部服务依赖；
   - 将现有向量记忆引擎封装为标准内置 Provider（`local-vector`），用两套真实异构实现验证协议通用性。
4. **实现 Memory Provider 动态管理 GUI（`plugins/dsh-z-connector/lib/client.js` + `/dsh-z-connector/api/memory-providers`）**：支持模块列表、能力与状态展示、健康检查、日志与错误诊断、基于 `configSchema` 自动生成配置表单、安全切换及本地模块安装/停用/卸载。
5. **提炼外部通信通道标准契约（`src/external-channel-contract.js`）**：将外部客户端适配协议与 DSH 会话核心逻辑解耦，不引入任何虚构或 Mock 客户端。

### 7.2 兼容性风险与规避措施

| 风险点 | 影响范围 | 规避措施 |
| --- | --- | --- |
| **宿主插件加载命名空间** | DSH Profile `cordis.patch.yml` 与 `/dsh-z-connector/*` 路由 | 严格保留 `plugins/dsh-z-connector` 包名与路由前缀，新增 `/dsh-z-connector/api/memory-providers` 子路由。 |
| **核心模块缓存破坏契约** | `scripts/test-core-rev-sync.mjs` | 插件引用 `src/memory-card.js` 保持统一的 `?rev=20261025-pet-memory2`，其余 `src/*.js` 引用不混用多套 `rev`。 |
| **既有静态接线回归测试** | `test-memory-card-wiring.mjs`、`test-vector-memory-wiring.mjs`、`test-client-contract.mjs` | 保留 `unified.memory.mode`（`narrative` / `vector`）与既有记忆面板完整可用，通过 `unified.memoryProviders` 双向同步并扩展第三方 Provider 路由与提示词快照桥接。 |
| **用户存量数据安全** | `~/.dsh/dsh-z-connector/characters/<id>/memory/` 与 `config.json` | 零破坏性迁移；默认 Provider 直接复用现有记忆目录结构；卸载或重置模块一律采用移入 `backups/` 归档策略，绝不执行不可逆硬删除。 |
