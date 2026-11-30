# 架构与模块说明（ARCHITECTURE）

本文档说明 `dsh_z_connector` 的四层逻辑架构、双进程运行拓扑、目录代码映射、核心通信数据流及本地状态存储结构。

---

## 1. 四层逻辑架构划分

为保证高内聚、低耦合与长期可扩展性，系统在职责上划分为四个清晰层次：

```text
┌───────────────────────────────────────────────────────────────────────────┐
│ 1. External Interface & Native MCP Integration Layer（外部通道与原生MCP层）│
│    · Project Z App (Zapp)：由 Zapp 原生提供 MCP Server；Connector 仅负责  │
│      连接配置、DSH 注册、工具命名空间授权与健康生命周期管理（不重写工具） │
│    · 标准通道契约：src/external-channel-contract.js + lib/platforms.js    │
│    · 已接入载体：OneBot v11 (QQ) / 桌面分身 (Pet HTTP) / B站自主工具链     │
└─────────────────────────────────────┬─────────────────────────────────────┘
                                      │ 标准化会话事件 / 原生 MCP 编排
┌─────────────────────────────────────▼─────────────────────────────────────┐
│ 2. Connector Core（核心通信、会话与安全控制层）                            │
│    · DSH 接入客户端：src/dsh-client.js（动态端口发现、remote.mux 流式事件）│
│    · 会话与路由核心：src/bridge.js + plugins/dsh-z-connector/lib/{index,scheduler}│
│    · 权限与工具护栏：dsh/agent-presets/* + qq-tool-restrict + mcp-*-safe  │
│    · GUI 配置与更新：lib/{client,updates}.js + GitHub Releases 更新流水线  │
└─────────────────────────────────────┬─────────────────────────────────────┘
                                      │ 统一记忆管理与召回请求
┌─────────────────────────────────────▼─────────────────────────────────────┐
│ 3. Memory Management Layer（通用记忆管理层）                               │
│    · 协议与校验内核：src/memory-provider-protocol.js（MPP v1.0）           │
│    · 生命周期管理器：src/memory-provider-manager.js                        │
│    · 子进程 IPC 通道：src/memory-provider-stdio-client.js（JSON-RPC 2.0）  │
│    · 宿主同步与路由：plugins/dsh-z-connector/lib/memory-providers.js              │
│    · 职责：发现、注册、依赖检查、动态配置、健康监控、熔断隔离、安全切换回滚│
└─────────────────────────────────────┬─────────────────────────────────────┘
                                      │ MPP v1.0 标准协议接口
┌─────────────────────────────────────▼─────────────────────────────────────┐
│ 4. Memory Providers（可插拔记忆实现层）                                    │
│    · 默认内置：narrative-card（src/providers/narrative-memory-provider.js）│
│    · 内置可选：local-vector（src/providers/vector-memory-provider.js）     │
│    · 第三方扩展：~/.dsh/dsh-z-connector/memory-providers/<id>/（ESM 或 stdio）    │
└───────────────────────────────────────────────────────────────────────────┘
```

---

## 2. 进程与端口运行拓扑

系统在运行时由 **DSH 宿主内插件** 与 **独立桥接守护进程** 协同工作：

```text
┌──────────────────────────── 用户与外部交互面 ────────────────────────────┐
│  DSH 设置面板 (DSH-Z-Connector GUI)    桥接监控台 (:3100)     桌面分身客户端     │
└──────────────┬─────────────────────────┬───────────────────────┬────────┘
               │ 同源 HTTP + 宿主鉴权     │ 控制台令牌             │ 本地令牌
┌──────────────▼─────────────────────────▼───────────────────────▼────────┐
│ DSH 宿主进程                                                             │
│  └─ plugins/dsh-z-connector                                                    │
│     · 统一 GUI 后端（/dsh-z-connector/api/*，含 /memory-providers）          │
│     · MemoryProviderManager（管理内置及本地第三方 ESM / stdio 记忆模块）  │
│     · B站作息调度器 · 角色与人格分层管理 · Token 预算与账单采集           │
└──────────────┬──────────────────────────────────────────────────────────┘
               │ HTTP 管理控制 + 共享原子状态文件
┌──────────────▼──────────────────────────────────────────────────────────┐
│ 独立桥接进程（node src/bridge.js，单实例文件锁）                          │
│  · OneBot v11 WS/HTTP 通道适配  · DSH RPC 与流式回合收集器                │
│  · 主动搭话（目的机制）调度     · 出站白名单、频率与敏感凭据硬闸门        │
└──────┬─────────────────────────┬───────────────────────────┬────────────┘
       │ OneBot v11              │ MCP (stdio)               │ 可选本地服务
┌──────▼──────────┐   ┌──────────▼──────────────┐   ┌────────▼────────────┐
│ 外部消息客户端   │   │ 3 个受控安全 MCP Server  │   │ TTS / Embedding 引擎│
└─────────────────┘   └─────────────────────────┘   └─────────────────────┘
```

- **DSH Web 动态端口**：每次启动可能变化，统一通过 `discoverDshBaseUrl()` 与 `state/dsh-port.json` 自动探测，严禁硬编码端口。
- **外部应用原生 MCP 编排边界（如 Zapp）**：当接入原生自带 MCP Server 的外部客户端（Project Z App）时，Connector 负责管理其连接端点/启动参数、凭据脱敏、向 DSH `cordis.patch.yml` 注册 `@deepseek-ai/dsh-mcp-client` 实例、按预设控制工具白名单前缀及运行态健康监测，不重复实现外部应用已提供的 MCP 工具。
- **跨进程共享记忆契约**：插件宿主作为唯一写入协调者，将当前活动 Memory Provider（含内置与第三方模块）生成的按会话/按平台召回块原子落盘至当前角色的 `memory/` 目录，桥接进程、B站调度器与桌宠按文件 `mtime` 缓存只读消费，避免跨进程写锁竞争。
- **分发与升级拓扑（方案 A + 未来市场预留）**：当前通过 GitHub Releases 发布完整压缩包并由 `install.bat` / `setup-dsh.mjs` 自动完成依赖安装、双层 `junction` 挂载与托管 MCP 注册，由 `updates.js` + `apply-update.mjs` 提供基于 `release/install-manifest.json` 校验的在线升级；所有用户配置与记忆数据均外置在 `~/.dsh/dsh-z-connector/`，为后续版本扩展 DSH 插件市场单包安装预留无损迁移边界（详见 [`docs/RELEASE_AND_INTEGRATION_PLAN.md`](RELEASE_AND_INTEGRATION_PLAN.md)）。

---

## 3. 目录与模块映射

| 逻辑分层 | 仓库路径 | 核心职责说明 |
| --- | --- | --- |
| **GUI 表现层** | `plugins/dsh-z-connector/lib/client.js`<br>`public/console.html` | DSH 设置窗口（含基于 `configSchema` 自动渲染的 `MemoryProviderSchemaForm` 与 `MemoryProvidersPanel`）及独立桥接监控台。 |
| **插件宿主层** | `plugins/dsh-z-connector/lib/{index,store,paths,http-guard}.js` | Cordis 插件入口、三方配置原子读写与备份、回环/同源安全护栏、桥接进程守护与自愈。 |
| **记忆管理层** | `src/memory-provider-protocol.js`<br>`src/memory-provider-manager.js`<br>`src/memory-provider-stdio-client.js`<br>`plugins/dsh-z-connector/lib/memory-providers.js` | `MPP v1.0` 协议校验、模块发现与注册、生命周期状态机、超时熔断、子进程 JSON-RPC 2.0 通信、事务式切换与自动回滚。 |
| **内置记忆模块** | `src/providers/{narrative,vector}-memory-provider.js`<br>`src/{memory-card,vector-memory}.js` | 默认叙事衰减/全量归档模块（`narrative-card`）与语义向量检索模块（`local-vector`）的标准协议实现及底层存储内核。 |
| **外部接口契约** | `src/external-channel-contract.js`<br>`plugins/dsh-z-connector/lib/{platforms,extensions}.js` | 标准化入站/出站通道信封、通道能力枚举与第三方平台/扩展注册表。 |
| **通信核心与安全工具** | `src/{dsh-client,bridge}.js`<br>`src/mcp-{snowluma-safe,host-server,web-search-safe}.js`<br>`dsh/agent-presets/` | DSH 会话控制、流式事件跟随、工具审批与限制守卫、SSRF 安全联网搜索。 |
| **示例与测试** | `examples/memory-provider-template/`<br>`scripts/`、`plugins/dsh-z-connector/scripts/` | 第三方记忆模块完整模板（ESM + `stdio`）、安装挂载脚本与 190+ 离线自动化回归测试。 |

> **跨目录引用约束**：`plugins/dsh-z-connector/lib/*.js` 通过 `../../../src/*.js` 相对路径引用核心模块；其中 `src/memory-card.js` 使用统一 `?rev=20261025-pet-memory2` 参数避免多实例状态分裂，由 `scripts/test-core-rev-sync.mjs` 强制校验。

---

## 4. 运行时本地数据目录（均不入库）

| 路径 | 归属组件 | 存储内容 |
| --- | --- | --- |
| `<项目根>/config.json` | 独立桥接进程 | 通道连接参数、管理员标识与白名单配置（写前自动备份）。 |
| `<项目根>/state/` | 独立桥接进程 | 会话映射（`sessions.json`）、二代会话水位（`social-v2.json`）、控制台令牌、表情/黑话缓存与运行日志。 |
| `~/.dsh/dsh-z-connector/config.json` | 插件宿主 | 跨模块统一配置（当前活动 Memory Provider、人格模式、平台启动开关、隐私策略）。 |
| `~/.dsh/dsh-z-connector/memory-providers/` | 记忆管理层 | 用户本地安装的第三方 Memory Provider 模块包目录（含 `.dsh-memory-provider.json` 安装标记）。 |
| `~/.dsh/dsh-z-connector/memory-providers-data/<id>/` | 各记忆模块 | 分配给对应 Memory Provider 的独立本地持久化沙箱目录（按 `agentId` 物理隔离，卸载模块时默认保留）。 |
| `~/.dsh/dsh-z-connector/characters/<id>/` | 角色系统 | 角色专属分层人格卡、记忆注入快照、主动搭话状态与历史存档快照。 |
| `~/.dsh/dsh-z-connector/backups/` | 全局备份 | 配置文件历史版本、记忆删除前快照及卸载/升级归档的第三方模块备份。 |
