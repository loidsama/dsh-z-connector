# 测试说明与复现指南（TESTING）

本文档说明 **DSH-Z-Connector** 的测试分层、复现命令、环境要求与安全隔离原则。完整的实测记录账本见 [`docs/TEST_REPORT.md`](TEST_REPORT.md)。

---

## 1. 测试设计原则

1. **不依赖虚构外部客户端**：所有测试直接运行真实业务模块、真实文件系统原子读写、真实 `stdio` 子进程 IPC 以及真实 `vm` 桥接沙箱环境。
2. **严格保护用户本机数据**：离线测试全部使用 `os.tmpdir()` 下的独立临时目录与随机回环端口，通过 `DSH_HOME` / `DSH_Z_CONNECTOR_QQBOT_ROOT` / `DSH_Z_CONNECTOR_DISABLE_MEMORY_TIMER` 环境变量与本机真实 `~/.dsh` 及生产 `config.json` 完全隔离。
3. **真实主机联调前置授权**：涉及读取/写入本机真实 `~/.dsh` 或连接正在运行的 DSH Web 网关的联调操作，必须先获得用户明确授权。

---

## 2. 快速运行命令

在项目根目录下执行：

```powershell
# 1. 运行 Memory Provider Protocol (MPP v1.0) 全套专项测试
node scripts/test-memory-provider-protocol.mjs
node scripts/test-memory-provider-manager.mjs
node scripts/test-memory-provider-isolation.mjs
node plugins/dsh-z-connector/scripts/test-memory-provider-api.mjs

# 2. 运行全仓库离线安全与功能审计套件（155 个测试脚本）
npm run test:audit

# 3. 运行插件宿主与 GUI 契约测试套件（38 个测试脚本）
npm --prefix plugins/dsh-z-connector test

# 4. 运行版本、核心引用同步、安装清单与隐私扫描门禁
node scripts/version.mjs check
node scripts/test-core-rev-sync.mjs
node scripts/test-agent-preset-patches.mjs
node scripts/test-release-manifest.mjs
node scripts/privacy-scan.mjs
```

---

## 3. 核心测试套件分类说明

| 测试维度 | 代表脚本 | 验证内容 |
| --- | --- | --- |
| **MPP v1.0 协议与配置校验** | `scripts/test-memory-provider-protocol.mjs` | Manifest 校验、路径穿越拦截、SemVer 版本兼容协商、9 种 `configSchema` 类型校验、`********` 密钥脱敏与还原、外部通道契约校验。 |
| **多模块协议一致性与生命周期** | `scripts/test-memory-provider-manager.mjs` | 对 `narrative-card`、`local-vector`（含确定性嵌入与离线词法降级）、第三方 ESM 模块及第三方 `stdio` 子进程模块统一验证 `initialize → configure → healthCheck → startSession → write(幂等) → query → update(乐观锁) → getContext → delete(dryRun/备份) → close`、重启持久化、本地安装与归档卸载。 |
| **多租户隔离、并发与异常回滚** | `scripts/test-memory-provider-isolation.mjs` | 多 `agentId` 物理隔离、多会话（群 A / 群 B / 私聊 / B站公开）隐私隔离、25 并发写入一致性、超时控制、连续失败熔断（`MPP_CIRCUIT_OPEN`）、目标模块不健康时 `switchProvider` 自动回滚、以及 `stdio` 子进程崩溃自动重拉起。 |
| **管理 API 与动态 GUI 契约** | `plugins/dsh-z-connector/scripts/test-memory-provider-api.mjs`<br>`plugins/dsh-z-connector/scripts/test-client-contract.mjs` | `/dsh-z-connector/api/memory-providers` 全动作 HTTP 测试、第三方模块自动摄取 `memory-inbox.jsonl` 与跨进程提示词同步、`MemoryProviderSchemaForm` 与 `MemoryProvidersPanel` 前端契约及主题对比度检查。 |
| **Connector 核心通信与安全护栏** | `scripts/test-audit-bridge.mjs`<br>`scripts/test-audit-protocol.mjs`<br>`scripts/test-audit-security*.mjs`<br>`scripts/test-preset-local-tools.mjs` | DSH 会话创建/退役/重连、流式事件处理、工具调用权限守卫、出站白名单与敏感信息拦截、Token 额度与防爆破闸门。 |
