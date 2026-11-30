# AGENTS.md — 工作区开发规范

本文件定义在 `dsh_z_connector` 仓库内进行二次开发、调试与测试的基本准则。

## 1. 开工必读

1. 先读根目录 [`项目要求.md`](项目要求.md) —— 了解独立项目约束、本地 DSH 测试权限约定及当前开发需求。
2. 阅读 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 与 [`RULES.md`](RULES.md) —— 确认模块分层、双状态目录与安全边界。
3. 以实际代码与配置文件为准，不凭猜测修改跨进程契约。

## 2. 核心准则

1. **独立项目边界**：本项目为独立二次开发项目，禁止在代码、UI、配置或文档中引入对原上游仓库、原作者路径或外部个人网盘的引用。
2. **功能完整性**：删改或重构前先用全局搜索确认调用方（注意 `plugins/dsh-z-connector/` 对 `src/*.js` 有直接相对引用），避免造成既有功能缺失。
3. **DSH 联调规范**：
   - 本地已安装 DSH；需要调用本地 DSH、修改 `~/.dsh` 配置或启动桥接/探针脚本前，先向用户说明目的并申请调用权限。
   - DSH Web 网关端口会动态变化，统一通过 `discoverDshBaseUrl()` 或 `state/dsh-port.json` 获取，禁止硬编码端口。
4. **数据与密钥红线**：
   - 严禁对用户配置、会话或状态目录做不可逆硬删除；覆盖或清理前先备份。
   - `config.json`、`state/`、`~/.dsh` 中的令牌、Cookie、API Key 严禁写入代码库、日志或明文输出。
5. **错误可见与可测试**：
   - 接口失败返回需包含结构化 `ok: false`、`code`、`error` 与可执行 `hint`，前端不得静默吞错。
   - 修改预设文件（`dsh/agent-presets/`）后必须运行 `node scripts/build-agent-preset-patches.mjs` 同步插件补丁。
   - 代码改动完成后运行 `npm run test:audit`（涉及插件时同步运行 `plugins/dsh-z-connector` 测试）验证通过。
