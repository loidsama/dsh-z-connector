# dsh_z_connector

面向 **DeepSeek Harness（DSH）** 的独立开源 Agent 通信与扩展基础设施，提供原生 DSH 会话桥接、消息路由、流式与主动消息处理、工具调用权限隔离、图形化配置管理以及遵循 **Memory Provider Protocol（`MPP v1.0`）** 的可插拔记忆服务。

| 项目 | 说明 |
| --- | --- |
| 版本 | `0.1.0` |
| 运行平台 | Windows 10/11 + Node.js `>= 22.13.0` |
| 宿主环境 | DeepSeek Harness（自动发现动态端口） |
| 安装与更新 | GitHub Releases 完整包 + `install.bat` 一键挂载（内置 Release 版本检查与更新；预留未来插件市场适配） |
| 记忆协议 | Memory Provider Protocol `v1.0.0`（支持 ESM 进程内与 `stdio` 子进程模式） |
| 外部接入模式 | 原生 MCP 托管注册与生命周期管理（如 Project Z App / Zapp）+ 标准通道契约（OneBot v11 / B站 / 桌面分身） |
| 许可证 | MIT（详见 [LICENSE](LICENSE)） |

---

## 一、核心架构与能力概览

1. **Connector Core（DSH 接入、路由与工具审批）**
   - 自动发现本地 DSH Web 动态网关端口，支持 `remote.mux` 实时流式回合跟踪与 `/api/events` 自动降级恢复。
   - 将外部会话映射为独立受控 DSH 会话，支持 `chat`、`closed-agent`、`reserved`、`reserved2` 运行模式，内置对话收尾判定、未读水位确认与会话滚动交接。
   - 通过预设守卫（`qq-tool-restrict.mjs`）物理阻断群聊/仿真会话的宿主机命令与本地文件读写能力，仅开放经过白名单、参数审计与审批护栏的受控 MCP 工具（含语音工具 `qq_list_voices` / `qq_send_voice`，AI 发语音默认关闭）。
2. **Memory Management Layer 与可插拔 Memory Provider（`MPP v1.0`）**
   - 统一的 `MemoryProviderManager` 负责记忆模块发现、注册、环境与依赖预检、生命周期控制、超时熔断保护（`degraded`）以及**事务式安全切换**（目标模块健康检查失败时自动回滚原模块，绝不破坏已有数据）。
   - 开箱内置两套标准 `MPP v1.0` 模块：**`narrative-card`**（默认激活，衰减记忆卡 + JSONL 全量归档）与 **`local-vector`**（Float32 语义向量检索 + 离线词法回退）。
   - 任何第三方开发者均可按 [`MPP v1.0` 协议规范](docs/MEMORY_PROVIDER_PROTOCOL.md) 使用数据库、向量库、知识图谱或外部子进程实现自定义记忆模块并即插即用。
3. **图形化配置、原生 MCP 托管与在线更新（GUI）**
   - 在 DSH 设置面板（**设置 → SurfCore**）中提供统一可视化管理：支持查看模块健康与日志诊断、根据模块 `configSchema` **动态生成配置表单**、一键切换活动记忆模块、以及从本地目录安装或归档卸载第三方记忆模块。
   - **外部原生 MCP 接入管理（Zapp）**：针对原生提供 MCP Server 的外部应用（Project Z App），由 Connector 统一负责连接参数管理、DSH 注册、预设工具白名单授权与健康探活，避免重复实现应用自身已提供的工具。
   - **GitHub Releases 检查与安全更新**：支持从 GitHub Releases 检查版本并在退出 DSH 后经 SHA256 清单校验安全升级，完整保留本地配置与记忆数据。
4. **主动消息调度、多角色人格与安全护栏**
   - 每个角色独立封装分层人格卡、记忆空间与快照；内置主动搭话（目的引擎）、作息生物钟调度、跨平台脱敏同步、出站敏感信息拦截与每日 Token 预算闸门。

---

## 二、快速安装与启动

### 方式一：GitHub Releases 完整包安装（目标发布形态）

从 GitHub Releases 下载最新完整压缩包解压到本地固定目录，运行一键安装脚本 `install.bat`（自动完成依赖安装、配置初始化、MCP 服务配置与 DSH 注册，详见 [发布与集成方案](docs/RELEASE_AND_INTEGRATION_PLAN.md)），随后完全重启 DSH 即可在 **设置 → SurfCore** 中完成配置与后续版本升级。

### 方式二：源码目录手动挂载

```powershell
# 1. 安装项目依赖
npm install

# 2. 复制并按需填写基础配置（OneBot 地址/令牌、管理员账号、白名单）
copy config.example.json config.json

# 3. 将预设与插件挂载到本地 DSH profile（运行前请确认已备份或准备好本地 DSH 环境）
node scripts/setup-dsh.mjs

# 4. 启动独立桥接进程（也可在重启 DSH 后通过设置面板一键启动）
npm start
```

常用测试与校验命令：

```powershell
npm run test:audit                              # 全仓库离线安全、协议与功能回归测试（155 项）
npm --prefix plugins/surfcore test              # 插件宿主路由与动态 GUI 契约测试（38 项）
node scripts/test-memory-provider-manager.mjs   # MPP v1.0 多模块协议一致性专项测试
node scripts/version.mjs check                  # 版本号与变更日志一致性检查
node scripts/privacy-scan.mjs                   # 敏感信息与隐私边界离线扫描
```

---

## 三、文档导航

- **架构、发布与集成方案**
  - [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) —— 逻辑四层架构、进程拓扑、数据流与目录职责说明
  - [docs/RELEASE_AND_INTEGRATION_PLAN.md](docs/RELEASE_AND_INTEGRATION_PLAN.md) —— GitHub Releases 发布、`install.bat` 安装、Zapp 原生 MCP 接入与未来插件市场预留方案
  - [docs/CODE_REVIEW_STAGE1.md](docs/CODE_REVIEW_STAGE1.md) —— 现有代码运行机制、模块边界与架构审查报告
  - [RULES.md](RULES.md) —— 运行模式、工具权限分层与安全硬边界说明
- **Memory Provider 协议与扩展开发**
  - [docs/MEMORY_PROVIDER_PROTOCOL.md](docs/MEMORY_PROVIDER_PROTOCOL.md) —— Memory Provider Protocol（`MPP v1.0`）完整协议规范
  - [docs/MEMORY_PROVIDER_DEVELOPMENT.md](docs/MEMORY_PROVIDER_DEVELOPMENT.md) —— 第三方记忆模块开发指南（含 ESM 与 `stdio` 模式）
  - [examples/memory-provider-template/](examples/memory-provider-template/) —— 可直接安装运行的第三方 Memory Provider 参考模板
- **配置操作、安全与测试验证**
  - [docs/GUI_AND_SECURITY.md](docs/GUI_AND_SECURITY.md) —— GUI 配置操作说明、动态表单机制与本地安全边界
  - [docs/TESTING.md](docs/TESTING.md) —— 自动化测试套件结构与本地复现指南
  - [docs/TEST_REPORT.md](docs/TEST_REPORT.md) —— 阶段四完整测试环境、用例与实测结果报告
  - [CHANGELOG.md](CHANGELOG.md) —— 版本变更记录
  - [项目要求.md](项目要求.md) —— 独立项目开发约束与本地 DSH 联调规范
