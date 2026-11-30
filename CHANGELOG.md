# Changelog

All notable changes to `dsh_z_connector` will be documented in this file.

## [0.1.0] - 2026-11-28

### Added
- **Memory Provider Protocol (`MPP v1.0`)**: 标准化的可插拔记忆模块协议（`src/memory-provider-protocol.js`），统一模块描述清单（`manifest.json`）、SemVer 兼容协商、环境与依赖预检、9 类动态配置 Schema、标准记忆数据结构与结构化错误模型。
- **Memory Management Layer (`MemoryProviderManager`)**: 通用记忆模块管理层（`src/memory-provider-manager.js`、`plugins/dsh-z-connector/lib/memory-providers.js`），支持内置与本地第三方模块发现、生命周期状态机、超时熔断保护（`degraded`）、密钥脱敏持久化、事务式原子切换（失败自动回滚）以及归档卸载（保留用户记忆数据）。
- **跨进程子进程隔离支持（`transport: "stdio"`）**: 基于行分隔 JSON-RPC 2.0 的独立子进程通信客户端（`src/memory-provider-stdio-client.js`）与通用适配器模板（`examples/memory-provider-template/`），隔离环境变量敏感令牌并支持子进程异常退出自愈。
- **默认与内置 Provider 协议化适配**: 将本地叙事衰减卡 + 全量归档模块（`narrative-card`）与本地语义向量模块（`local-vector`，含离线词法回退）完整适配至 `MPP v1.0` 标准接口。
- **动态 GUI 记忆模块管理面板**: 在设置窗口「记忆 → 记忆模块管理」中支持模块状态与日志诊断查看、根据 `configSchema` 自动渲染配置表单、一键健康检查与切换、以及本地第三方模块安装与归档卸载。
- **External Interface Layer 标准通信契约**: 新增 `src/external-channel-contract.js` 并与 `PlatformRegistry` 对接，将核心会话/记忆逻辑与外部客户端通道协议解耦。
- **协议与隔离性自动化测试套件**: 新增 `test-memory-provider-protocol`、`test-memory-provider-manager`、`test-memory-provider-isolation` 与 `test-memory-provider-api` 测试脚本。
