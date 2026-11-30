# 阶段四测试与稳定性验证报告（TEST REPORT）

**项目版本**：`0.1.0`  
**测试环境**：Windows 11 (`win32 x64`) · Node.js `v26.13.1` · 独立临时状态沙箱（`os.tmpdir()` 隔离 `DSH_HOME` 与 `DSH_Z_CONNECTOR_QQBOT_ROOT`，不触碰本机真实 `~/.dsh`）  
**测试准则**：所有自动化测试均运行真实业务代码、真实磁盘原子写入、真实 `stdio` 子进程 IPC 与真实 HTTP/VM 协议夹具，不使用虚构客户端替代核心验证。

---

## 1. 测试总览

| 测试集合 | 执行命令 | 脚本数 | 结果统计 | 状态 |
| --- | --- | --- | --- | --- |
| **MPP v1.0 协议与外部通道单测** | `node scripts/test-memory-provider-protocol.mjs` | 1（6 组断言） | 全部通过 | PASS |
| **MPP v1.0 五类实例一致性与生命周期测试** | `node scripts/test-memory-provider-manager.mjs` | 1（5 套完整引擎） | 全部通过 | PASS |
| **多 Agent / 多会话隔离、并发与异常回滚测试** | `node scripts/test-memory-provider-isolation.mjs` | 1（6 大场景） | 全部通过 | PASS |
| **宿主管理路由与动态 GUI 表单契约测试** | `node plugins/dsh-z-connector/scripts/test-memory-provider-api.mjs` | 1（6 大场景） | 全部通过 | PASS |
| **全仓库离线安全、通信与协议审计套件** | `npm run test:audit` | 155 | 155 / 155 通过 | PASS |
| **插件宿主与设置界面回归测试套件** | `npm --prefix plugins/dsh-z-connector test` | 38 | 38 / 38 通过 | PASS |
| **版本、核心引用、预设补丁与安装清单门禁** | `version.mjs` / `test-core-rev-sync` / `test-agent-preset-patches` / `test-release-manifest` | 4 | 4 / 4 通过 | PASS |
| **本机真实 DSH 宿主挂载与在线联调** | `node scripts/setup-dsh.mjs` + 真实 DSH 会话探针 | — | 需用户授权访问 `~/.dsh` 后执行 | 待授权 |

---

## 2. 分项测试详细记录（遵循任务书第 10 节规范）

### 2.1 单元测试：协议校验、配置解析、版本兼容与外部通道契约

- **测试脚本**：[`scripts/test-memory-provider-protocol.mjs`](../scripts/test-memory-provider-protocol.mjs)
- **测试目的**：验证 `MPP v1.0` 清单校验、路径安全护栏、SemVer 兼容判断、9 类动态 `configSchema` 校验、`********` 敏感字段脱敏还原、统一错误模型（含 Bearer 令牌脱敏）及外部通道标准信封归一化。
- **测试环境**：Node.js `v26.13.1`，独立临时目录 `os.tmpdir()/mpp-proto-test-*`。
- **输入条件**：
  1. 协议版本 `'1.0.0'`、`'1.3.0'`（次版本前向协商）、`'2.0.0'`（主版本不兼容）、`'v1'`（非法格式）；
  2. 含保留 ID `'default'`、缺失 `memory.write` 能力、入口 `../outside.js` 路径穿越、伪造 `builtin: true` 的 Manifest；
  3. 覆盖 `string` / `number` / `integer` / `boolean` / `select` / `secret` / `path` / `list` / `object` 全 9 种类型的配置输入（含越界值与合法值）；
  4. 空内容写入、无范围删除请求、含 `Bearer secret_abc...` 的异常对象。
- **预期结果**：合法配置归一化通过；主版本不兼容返回 `MPP_PROTOCOL_INCOMPATIBLE`；路径穿越返回 `MPP_PERMISSION_DENIED`；无范围删除返回 `MPP_DELETE_SCOPE_REQUIRED`；`secret` 脱敏为 `********` 且回写时精确还原旧值；错误文本中的密钥被自动抹除。
- **实际结果**：6 组核心断言全部符合预期，输出 `test-memory-provider-protocol: ALL PASSED`。
- **是否通过**：**通过（PASS）**

---

### 2.2 协议一致性与生命周期测试（覆盖内置与第三方 ESM / `stdio` 模块）

- **测试脚本**：[`scripts/test-memory-provider-manager.mjs`](../scripts/test-memory-provider-manager.mjs)
- **测试目的**：验证不同底层存储与不同进程通信模型的 Memory Provider 均能无差别通过同一套 `MPP v1.0` 标准协议测试，且重启后数据持久不丢失、卸载后代码安全归档且数据保留。
- **测试环境**：Node.js `v26.13.1`，真实文件系统沙箱 `os.tmpdir()/mpp-manager-test-*` + 真实 `node` 子进程管道通信。
- **输入条件**：依次对以下 5 个 Provider 实例运行完整协议测试套件，并模拟重启与卸载：
  1. 默认内置 `narrative-card`（JSON 衰减卡 + JSONL 全量归档）；
  2. 内置 `local-vector`（无外部 Embedding 服务时的离线词法降级模式）；
  3. `local-vector-det`（挂载确定性 8 维余弦向量嵌入器 + 远程权限授权验证）；
  4. 从 `examples/memory-provider-template` 本地安装的第三方 ESM 模块 `json-kv-example`；
  5. 配置 `transport: "stdio"` 的独立子进程模块 `json-kv-stdio`（经由 `stdio-worker.mjs` JSON-RPC 2.0 通信）。
- **预期结果**：
  - 新安装的第三方模块默认 `enabled: false`，未启用直接切换返回 `MPP_UNTRUSTED_PROVIDER` 并自动回滚；
  - 声明网络权限的第三方模块未勾选 `remoteAuthorized` 前返回 `MPP_REMOTE_NOT_AUTHORIZED`；
  - 全部 5 类模块均通过 `initialize → healthCheck → startSession → write → 重复 eventId 幂等去重 → query → update(v1→v2) → expectedVersion 冲突拦截(MPP_VERSION_CONFLICT) → getContext(长度受控) → exportData → delete(dryRun + 真实删除备份) → endSession`；
  - `closeAll()` 后新建管理器实例重启，此前写入并修改的记忆仍可精确检索；切回默认 `narrative-card` 后原有记忆完好无损；
  - `uninstallProvider('json-kv-example')` 将模块代码归档至 `backups/uninstalled-provider-*`，且保留 `memory-providers-data/json-kv-example` 数据目录。
- **实际结果**：5 类实例及安装/持久化/归档卸载流程全部验证通过，输出 `test-memory-provider-manager: ALL PASSED`。
- **是否通过**：**通过（PASS）**

---

### 2.3 隔离性、并发压力、超时熔断与失败自动回滚测试

- **测试脚本**：[`scripts/test-memory-provider-isolation.mjs`](../scripts/test-memory-provider-isolation.mjs)
- **测试目的**：验证多角色（`agentId`）物理隔离、群聊/私聊/跨平台隐私边界、高并发写入一致性、模块故障熔断隔离、切换失败自动回滚以及 `stdio` 子进程崩溃自愈能力。
- **测试环境**：Node.js `v26.13.1`，设置 `callTimeoutMs: 400`、`failureThreshold: 2`、`circuitCooldownMs: 1500`。
- **输入条件**：
  1. 分别以 `agent_alpha` 与 `agent_beta` 写入私密记忆并交叉检索；
  2. 在同一角色下分别写入 `private:1001`、`group:50001`、`group:50002` 并请求不同会话及 `bili` 平台的 `getContext`；
  3. 使用 `Promise.all` 并发发起 25 条 `write` 请求；
  4. 向当前正常工作的 `json-kv-example` 发起切换到健康状态为 `unhealthy` 的 `flaky-provider`；
  5. 对 `flaky-provider` 注入 1200ms 挂起延迟与运行时抛错，随后恢复健康并执行 `checkHealth`；
  6. 强制 `kill()` 正在运行的 `stdio-crash-test` 子进程，随后再次调用 `manager.write()`。
- **预期结果**：
  - `agent_beta` 检索不到 `agent_alpha` 的任何记录；群 `50001` 上下文不含群 `50002` 与主人私聊内容；B站上下文不含任何 QQ 私聊或群聊记录；
  - 25 条并发写入全部成功落盘，查询总数精确为 25，JSON 文件无损坏；
  - 切换到不健康模块返回 `ok: false, rolledBack: true`，活动指针保持 `json-kv-example` 且原数据正常可读；
  - 超时调用在 400ms 处返回 `MPP_TIMEOUT`，连续 2 次失败后状态转为 `degraded` 并立即短路返回 `MPP_CIRCUIT_OPEN`，宿主进程零崩溃；`checkHealth` 通过后恢复为 `ready`；
  - 子进程被杀后模块状态自动变为 `degraded`，下一次 `write()` 自动重新拉起子进程并成功写入，状态恢复 `ready`。
- **实际结果**：6 大隔离与容错场景全部通过，输出 `test-memory-provider-isolation: ALL PASSED`。
- **是否通过**：**通过（PASS）**

---

### 2.4 管理 HTTP 接口与动态 GUI 契约集成测试

- **测试脚本**：[`plugins/dsh-z-connector/scripts/test-memory-provider-api.mjs`](../plugins/dsh-z-connector/scripts/test-memory-provider-api.mjs)、[`plugins/dsh-z-connector/scripts/test-client-contract.mjs`](../plugins/dsh-z-connector/scripts/test-client-contract.mjs)、[`plugins/dsh-z-connector/scripts/test-ui-contrast.mjs`](../plugins/dsh-z-connector/scripts/test-ui-contrast.mjs)、[`scripts/test-theme-tokens.mjs`](../scripts/test-theme-tokens.mjs)
- **测试目的**：验证 `/dsh-z-connector/api/memory-providers` 完整 HTTP 动作、跨进程 `memory-inbox.jsonl` 自动增量摄取与提示词生成、合体配置 `memory.mode` 双向同步，以及前端 `MemoryProviderSchemaForm` 动态表单渲染契约与深浅色主题对比度合规性。
- **测试环境**：Node.js `v26.13.1`，独立模拟 `DSH_HOME` 与 `DSH_Z_CONNECTOR_QQBOT_ROOT`。
- **输入条件**：依次发送 `GET /memory-providers`、`POST { action: 'install' }`、`toggle`、`configure`（含 `secret` 字段与二次提交 `********`）、`switch`（切至第三方模块、切至 `local-vector`、切回 `narrative-card`）及非法动作请求；扫描 `client.js` 组件结构与 CSS 主题变量。
- **预期结果**：HTTP 响应中的 `secret` 始终为 `********` 且二次保存不丢失真实口令；激活第三方模块后自动读取 `memory-inbox.jsonl` 与 `bili-memory.json` 生成按平台隔离的提示词文件（B站提示词不含 QQ 私聊内容）；动态表单完整覆盖协议定义的各字段类型；界面对比度满足可读性门禁。
- **实际结果**：全部接口断言、动态表单契约与对比度门禁均通过。
- **是否通过**：**通过（PASS）**

---

### 2.5 Connector 核心回归与发布门禁测试

- **测试脚本**：`npm run test:audit`（155 个脚本）+ `npm --prefix plugins/dsh-z-connector test`（38 个脚本）+ 静态发布门禁
- **测试目的**：确认本次架构完善与 Memory Provider 协议引入未破坏任何既有核心功能（DSH 会话桥接、流式事件、主动搭话、工具权限硬隔离、语音/表情/B站调度、Token 额度账本、角色快照与更新机制）。
- **测试环境**：Node.js `v26.13.1`，本地回环模拟网关与临时文件系统。
- **修复的存量洁净环境问题**：
  1. `start.bat` 在仓库清理阶段换行符被转为 LF，已恢复为标准 ASCII + CRLF，通过 `test-audit-setup-guards.mjs`；
  2. `scripts/test-stickers.mjs` 原先硬编码读取未入库的 `config.json`，已补充在无用户 `config.json` 时自动回退读取 `config.example.json`，确保全新克隆仓库直接通过测试；
  3. `scripts/apply-update.mjs` 中 `robocopy` 原先缺少 `/IS /IT` 参数，当新旧版本文件字节数相同且落在同一时间戳粒度内时会跳过覆盖，已补充 `/IS /IT` 修复该偶发更新漏写问题。
- **实际结果**：
  - `plugins/dsh-z-connector` 测试集：**38 / 38 全部通过**；
  - `test:audit` 全量审计测试集：**155 / 155 全部通过**；
  - `version.mjs check`、`test-core-rev-sync.mjs`、`test-agent-preset-patches.mjs`、`test-release-manifest.mjs`：**全部通过**。
- **是否通过**：**通过（PASS）**

---

## 3. 待用户授权执行的真实主机联调项

依据 [`AGENTS.md`](../AGENTS.md) 第 2.3 条与 [`项目要求.md`](../项目要求.md) 约定，以下涉及访问或修改用户本机 `~/.dsh` 目录及连接运行中 DSH 桌面端的操作**尚未自动执行**，待用户授权后可立即运行：

1. **挂载插件与预设到本机 DSH Profile**：`node scripts/setup-dsh.mjs`（会自动备份原配置并在 `~/.dsh` 当前 profile 中注册 `dsh-z-connector` bundle 与 MCP 工具）。
2. **真实 DSH Web 网关连接与会话创建/退役联调**：探测本机运行中的 DSH 动态端口，验证真实 `session/create`、`remote.mux` 流式推送与设置窗口 GUI 实时交互。
