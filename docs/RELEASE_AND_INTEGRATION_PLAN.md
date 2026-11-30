# DSH-Z-Connector 架构演进、Zapp MCP 接入与 GitHub Releases 发布设计方案

**适用版本**：`v0.1.0+`  
**文档状态**：架构与发布设计基线（方案确定版）  
**核心范围**：方案 A 完整包发布与 `install.bat` 一键安装、Project Z App（Zapp）原生 MCP Server 接入管理、GitHub Releases 在线更新闭环、DSH 插件市场适配预留。

---

## 一、设计决策总览

| 维度 | 确定方案 | 职责边界与核心原则 |
| --- | --- | --- |
| **1. 安装与分发（方案 A）** | 通过 **GitHub Releases** 发布完整压缩包，内置 `install.bat` 一键安装脚本 | 用户解压后双击（或命令行执行）`install.bat`，自动完成环境预检、`npm install`、默认配置初始化、MCP 服务写入、DSH bundle 注册与链接挂载。 |
| **2. Zapp 接入方式** | **Project Z App 原生提供 MCP Server**；Connector 负责连接配置、DSH 注册与生命周期管理 | **严禁重复造轮子**：Connector 不重复封装或重写 Zapp 已提供的业务工具，仅负责管理连接参数、向 DSH 注入 MCP 客户端配置、控制会话工具白名单前缀及监控连接运行状态。 |
| **3. 版本检查与更新** | 基于 **GitHub Releases** 的版本检查与安全暂存更新 | 支持 `stable`（正式 Release）与 `dev`（Pre-release）双通道检查；下载后校验 `release/install-manifest.json` SHA256，在 DSH 退出后原子覆盖代码并完整保留用户配置与状态数据。 |
| **4. 未来扩展预留** | 预留 **DSH 插件市场（Marketplace）** 单包安装适配能力 | 本阶段不实施大规模单包化重构；通过保持运行时状态目录外置（`~/.dsh/dsh-z-connector`）与声明式 MCP 配置解耦，确保未来扩展单包分发时零数据迁移、零协议破坏。 |

---

## 二、现有仓库架构与脚本一致性审查

结合当前仓库真实源码（`scripts/setup-dsh.mjs`、`scripts/uninstall.mjs`、`plugins/dsh-z-connector/qq-tool-restrict.mjs`、`plugins/dsh-z-connector/lib/updates.js`、`scripts/release-manifest.mjs`、`scripts/apply-update.mjs`），现状核查结论如下：

### 2.1 已经对齐且可直接复用的基础能力

1. **免管理员权限的双层目录挂载（`scripts/setup-dsh.mjs`）**
   - 已实现通过 Windows `junction` 建立 `~/.dsh/plugins/dsh-z-connector` → `<安装目录>/plugins/dsh-z-connector` 及 `~/.dsh/profiles/<profile>/node_modules/dsh-z-connector` 双层链接，修改前自动备份 `package.json` 与 `cordis.patch.yml`，并在 `dsh plugin install` 校验失败时自动回滚。
2. **基于 SHA256 清单的离线/在线校验机制（`scripts/release-manifest.mjs`）**
   - 已支持生成 `release/install-manifest.json`，并在非 Git 目录（即 GitHub Releases ZIP 解压目录）自动切换为版本号比对与 `.installed-manifest.json` 自愈补登记（见 `updates.js` 第 370–405 行）。
3. **跨进程退出后安全覆盖机制（`scripts/apply-update.mjs`）**
   - 已实现独立脱离进程等待 DSH 宿主退出后再通过 `robocopy /E /IS /IT` 覆盖代码目录，避免运行中替换文件导致 Electron/Node 宿主崩溃，且排除了 `config.json`、`bili.config.json`、`state/`、`backups/`、`node_modules/` 等用户数据。
4. **可插拔记忆管理层（`MPP v1.0`）**
   - 已完成 `MemoryProviderManager` 与 GUI 动态表单，Zapp 或其他通道会话可直接复用统一记忆召回与写入接口。

### 2.2 审查发现的不一致点与待补齐缺口（后续小步实施项）

| 编号 | 模块 / 文件 | 现状问题 | 调整设计目标 |
| --- | --- | --- | --- |
| **G1** | 根目录缺少 `install.bat` / `uninstall.bat` | 目前需用户手动打开终端依次执行 `npm install`、`copy config.example.json config.json`、`node scripts/setup-dsh.mjs`，对普通桌面用户门槛高。 | 新增纯 ASCII + `CRLF` 编码的 `install.bat`（及配套 `uninstall.bat`），一键串联环境检测、依赖安装、配置初始化、安装凭据落盘与 DSH 注册。 |
| **G2** | `setup-dsh.mjs` 与 `index.js` 的 MCP 注册写死 3 个内置服务 | `MANAGED_MCP_IDS` 仅硬编码 `mcp-snowluma`、`mcp-snowluma-host`、`mcp-web-search-safe`，没有读取外部应用（如 Zapp）的原生 MCP Server 配置，注释标记仍叫 `qq-bridge MCP`。 | 演进为统一的 **Connector 托管 MCP 注册表**（兼容清理旧 `qq-bridge MCP` 区块），支持按配置动态注入/移除 `mcp-zapp`（支持 `stdio` 与 `sse`/`http` 传输）。 |
| **G3** | `qq-tool-restrict.mjs` 白名单前缀固定 | `SAFE_PREFIXES` 固定为 3 个内置前缀。若受控会话需要调用 Zapp 原生 MCP 工具（`mcp__zapp__*`），会被守卫拦截；反之若在公共群聊无条件放行又可能越权。 | 按**会话场景与配置**动态派生允许的外部 MCP 前缀：Zapp 专属会话或显式授权场景放行 `mcp__<zappServerName>__*`，同时继续严禁 DSH 全局 `read_mcp_resource` 跨服务越权。 |
| **G4** | `updates.js` 默认仓库为空且混合分支提交比对 | `store.js` 中 `updates.repo` 默认为空串；且在无本地 SHA 时会先读远端 `main` 分支 `package.json`，可能与正式 GitHub Release 不同步。 | 绑定项目正式 GitHub `<owner>/<repo>`；`stable` 通道以 **GitHub Releases 最新正式 Tag** 为唯一权威版本源，更新后若检测到 `package.json` 依赖或预设变更则自动提示或触发同步。 |
| **G5** | 发布打包脚本与排除目录边界 | `release-manifest.mjs` 当前排除了 `roles/` 与 `examples/`，而 `apply-update.mjs` 的 `exDirs` 未排除 `roles/`（若用户直接改了默认人设文件可能被覆盖）。 | 新增标准打包脚本 `scripts/pack-release.mjs` 生成 Release 资产包；在 `apply-update.mjs` 中保护用户已有 `roles/` 自定义文件，仅提供示例模板。 |
| **G6** | `privacy-scan.mjs` 存量注释误报 | 存量代码中 10 处 `D:\...` 示例路径注释与表单属性名触发默认扫描告警。 | 将注释中的盘符示例改为通用相对/占位路径，使发布前门禁 `npm run privacy-scan:strict` 零误报通过。 |

---

## 三、架构分层与职责划分（更新后）

```mermaid
flowchart TD
    subgraph ExtApps["外部客户端与原生能力提供方"]
        Zapp["Project Z App (Zapp)<br/>原生提供 Zapp MCP Server"]
        OneBot["OneBot v11 客户端<br/>(可选 QQ 通道)"]
        Pet["桌面分身客户端<br/>(可选 Pet 通道)"]
    end

    subgraph Connector["DSH-Z-Connector（本仓库发布包）"]
        GUI["统一配置与监控 GUI<br/>(plugins/dsh-z-connector/lib/client.js)"]
        Host["Connector 插件宿主与路由层<br/>(plugins/dsh-z-connector/lib/index.js)"]
        MCPMgr["外部 MCP 连接与生命周期管理器<br/>(配置校验 / DSH 注册 / 健康探活 / 权限前缀)"]
        Core["会话路由、流式/主动消息与安全护栏<br/>(src/dsh-client.js + src/bridge.js + qq-tool-restrict)"]
        MemMgr["Memory Management Layer<br/>(MemoryProviderManager · MPP v1.0)"]
        MemProv["可插拔 Memory Providers<br/>(narrative-card / local-vector / 第三方模块)"]
        Updater["GitHub Releases 更新器与一键安装器<br/>(install.bat / setup-dsh.mjs / updates.js)"]
    end

    subgraph DSH["DeepSeek Harness (DSH 宿主平台)"]
        DSHCore["DSH SessionController & WebServer"]
        DSHMcp["@deepseek-ai/dsh-mcp-client<br/>(按 cordis.patch.yml 挂载)"]
    end

    Zapp <-->|"原生工具协议 (stdio / HTTP / SSE)"| DSHMcp
    MCPMgr -->|"写入连接配置 & 托管生命周期"| DSHMcp
    MCPMgr <-->|"健康探测 & 状态同步"| Zapp
    OneBot <--> Core
    Pet <--> Host
    GUI <--> Host
    Host <--> MCPMgr
    Host <--> Core
    Host <--> MemMgr
    Host <--> Updater
    MemMgr <--> MemProv
    Core <--> DSHCore
```

### 核心边界原则

1. **Connector 不重复实现 Zapp 工具**：凡是 Project Z App 自身 MCP Server 已提供的业务查询、动作执行、状态读写工具，一律由 DSH 的 `@deepseek-ai/dsh-mcp-client` 直连 Zapp MCP Server 暴露给 Agent；Connector 不做二次工具包装层。
2. **Connector 专注基础设施能力**：
   - **连接与注册编排**：替用户完成 Zapp MCP Server 的地址/命令配置、鉴权凭据脱敏存储、向 DSH `cordis.patch.yml` 的幂等写入与卸载清理；
   - **会话与消息编排**：管理 DSH 会话创建、流式响应推送、Agent 主动消息触发（目的引擎/定时任务）与跨会话隔离；
   - **安全与审批控制**：控制哪些预设/会话允许调用哪些 MCP 命名空间（`mcp__zapp__*`、`mcp__snowluma__*` 等），管理敏感工具调用审批与 Token 预算；
   - **统一记忆底座**：通过 `MPP v1.0` 为各会话提供统一的上下文召回与记忆持久化服务。

---

## 四、Zapp（Project Z App）原生 MCP 接入详细设计

### 4.1 配置模型设计（存储在 `~/.dsh/dsh-z-connector/config.json`）

在合体层配置 `unified` 中新增通用外部 MCP 客户端托管节点 `externalMcp`（其中内置 `zapp` 标准配置槽位，同时支持未来扩展其他原生 MCP 服务）：

```json
{
  "externalMcp": {
    "zapp": {
      "enabled": false,
      "serverName": "zapp",
      "transport": "http",
      "url": "http://127.0.0.1:17890/mcp",
      "command": "",
      "args": [],
      "headers": {},
      "authToken": "",
      "toolCallTimeoutMs": 120000,
      "autoReconnect": true,
      "exposeToPresets": ["default", "zapp"],
      "allowInQqChat": false
    }
  }
}
```

- **双传输兼容**：
  - 当 Project Z App 作为独立桌面客户端常驻运行时，优先推荐本地回环 **`http`（Streamable HTTP）或 `sse`** 连接（Zapp 与 DSH 启停互不锁死，支持热探活）；
  - 当 Project Z App 提供 CLI / 子进程模式入口时，同样支持 **`stdio`** 模式（校验可执行文件路径存在且不使用 `shell: true`）。
- **密钥红线**：`authToken` 与 `headers.Authorization` 纳入 `store.js` 的 `SECRET_PATHS`，GUI 读取一律脱敏为 `********`，严禁写入 `plugin.log`。

### 4.2 DSH 注册机制设计

`scripts/setup-dsh.mjs` 与宿主「同步 DSH 注册」接口共享同一份声明式生成逻辑：

1. 在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 中维护受控托管区块：
   - 保留Connector自身所需的受限安全 MCP（如未启用 QQ 平台时可按需启停，避免无用子进程空转）；
   - 当 `externalMcp.zapp.enabled === true` 时，自动生成 `id: mcp-zapp` 的 `@deepseek-ai/dsh-mcp-client` 条目（含 `serverName: 'zapp'`、对应 `transport`、端点/命令及 `toolCallTimeoutMs`）；
   - 当用户关闭 Zapp 接入或执行卸载时，精准按 `id: mcp-zapp` 从 `cordis.patch.yml` 移除，绝不误伤用户在 DSH 中自行配置的其他第三方 MCP Server。

### 4.3 生命周期与运行监控设计

1. **启动与探活（Health Probe）**：
   - `http`/`sse` 模式：Connector 宿主按配置周期（及在 GUI 打开概览页时）探测 Zapp MCP 本机端点可达性，区分「Zapp 未启动」「端口监听正常」「鉴权失败（401/403）」「协议不匹配」四类明确状态与修复提示（`hint`）。
   - `stdio` 模式：校验入口二进制/脚本是否存在及 DSH 侧 MCP 客户端挂载状态。
2. **权限隔离与预设作用域**：
   - 默认情况下，公开社交群聊预设（`qq-chat` / `qq-chat-v2`）中 `allowInQqChat = false`，防止群友通过诱导话术间接操作用户在 Zapp 中的私人工具；
   - 仅当用户在 GUI 中显式勾选授权，或在主人私聊 / Zapp 专属会话中，才向工具守卫放行 `mcp__zapp__*` 命名空间。
3. **GUI 配置界面**：
   - 在 DSH-Z-Connector 设置窗口提供清晰的 **Zapp 连接卡片**：包含启用开关、传输方式切换（本地 HTTP/SSE 地址 或 本地可执行文件「浏览…」选择）、访问令牌密码框、「测试连接」按钮、「同步到 DSH（需重启 DSH 生效）」按钮及实时连接状态指示灯。

---

## 五、方案 A 安装设计（GitHub Releases + `install.bat`）

### 5.1 发布压缩包标准目录结构

发布的 `dsh-z-connector-vX.Y.Z.zip` 解压后保持单一清晰根目录，不含任何开发缓存、个人配置或测试临时文件：

```text
dsh-z-connector/
├── install.bat                 # [新增] Windows 双击一键安装与 DSH 注册向导（纯 ASCII + CRLF）
├── uninstall.bat               # [新增] Windows 一键从 DSH 卸载挂载向导（默认保留用户数据）
├── start.bat                   # 独立桥接守护启动器（纯 ASCII + CRLF）
├── restart.bat                 # 桥接重启脚本
├── config.example.json         # 基础配置模板
├── package.json                # 项目元信息与依赖声明
├── package-lock.json           # 锁定依赖版本与官方源哈希
├── .npmrc                      # legacy-peer-deps=true 确保不同 npm 版本平滑安装
├── LICENSE / README.md / CHANGELOG.md / RULES.md
├── src/                        # 核心客户端、桥接、MPP v1.0 记忆管理层与内置 Provider
├── plugins/dsh-z-connector/           # DSH 插件宿主、GUI 面板与预设补丁
├── dsh/agent-presets/          # Agent 预设权威源文件
├── scripts/                    # setup-dsh.mjs / apply-update.mjs / uninstall.mjs / 自检脚本
├── examples/                   # Memory Provider 第三方开发模板等示例
├── roles/                      # 默认示例人格卡模板
└── release/
    └── install-manifest.json   # 发布包全部受控文件的精确 SHA256 清单
```

### 5.2 `install.bat` 一键安装执行流程

`install.bat` 严格遵守纯英文/ASCII 编写（或 `chcp 65001` 后调用 Node 中文交互助手 `scripts/install-wizard.mjs` 输出清晰中文提示，彻底根绝 Windows `cmd.exe` 代码页乱码问题）：

1. **阶段 1：运行环境预检**
   - 检查 `node` 是否存在且版本 `>= 22.13.0`（若未找到本机独立 Node，尝试调用 `src/node-path.js` 检测系统中已安装的 Node，缺失时给出明确下载指引并暂停窗口 `pause`）。
   - 检查本机 `~/.dsh` 目录是否存在（确认用户已安装并至少启动过一次 DSH；若未检测到，提示先启动一次 DSH 初始化 profile）。
2. **阶段 2：安装 NPM 依赖**
   - 执行 `npm.cmd install --prefer-offline --no-audit --no-fund`，自动完成依赖下载与 `postinstall` 补丁校验。
3. **阶段 3：初始化本地配置与安装凭据**
   - 若 `config.json` 不存在，自动从 `config.example.json` 复制生成（若已存在则原样保留，绝不覆盖用户配置）。
   - 若存在 `release/install-manifest.json` 且无 `.git` 目录，自动写入 `.installed-manifest.json` 与 `.installed-meta.json`（记录当前安装版本 `0.1.0`），使后续在线更新具备完整归属证据。
4. **阶段 4：执行 DSH 注册与 MCP 挂载**
   - 调用 `node scripts/setup-dsh.mjs`：自动识别当前活动的 DSH profile（如 `desktop` 或 `web`），备份原 profile 配置，创建 `dsh-z-connector` 双层 `junction`，写入托管 MCP 服务配置，并调用 `dsh plugin install` 验证完整性（异常自动回滚）。
5. **阶段 5：安装结果摘要与下一步提示**
   - 打印清晰的安装成功清单（挂载的 profile 名称、配置文件路径、如何打开「DSH → 设置 → DSH-Z-Connector」配置 Zapp / 记忆模块 / 通道），并保持窗口等待用户按键关闭。

---

## 六、GitHub Releases 版本检查与更新机制设计

### 6.1 发版流水线规范（Release Workflow）

每次发布新版本 `vX.Y.Z` 时遵循固定原子步骤（可由本地脚本 `scripts/pack-release.mjs` 或 GitHub Actions 自动执行）：

1. `node scripts/version.mjs bump <X.Y.Z>` 同步更新根 `package.json`、`plugins/dsh-z-connector/package.json` 与 `README.md` 版本表，并在 `CHANGELOG.md` 补充变更说明。
2. 运行全量门禁：`npm run test:audit`、`npm --prefix plugins/dsh-z-connector test`、`npm run privacy-scan:strict`。
3. 运行 `node scripts/release-manifest.mjs` 生成与当前发布字节完全一致的 `release/install-manifest.json`。
4. 构建干净的发布归档 `dsh-z-connector-vX.Y.Z.zip`，打 Git Tag `vX.Y.Z` 并推送到 GitHub Releases。

### 6.2 客户端检查与安全更新闭环

1. **版本检查（`updates.js`）**
   - **稳定通道（`stable`，默认）**：优先通过 `github.com/<owner>/<repo>/releases/latest` 302 重定向获取最新正式 Release Tag（零 GitHub API 配额消耗），限流或不可达时回退 GitHub Releases API；按 SemVer 与本地 `package.json` 比较。
   - **测试通道（`dev`，可选）**：仅匹配标记为 `prerelease: true` 的 `vX.Y.Z-dev.N` 构建，不打扰正式通道用户。
2. **下载与离线完整性校验**
   - 下载 Release 压缩包至 `~/.dsh/dsh-z-connector/staging/`，解压后读取新包内的 `release/install-manifest.json` 逐文件计算 SHA256；任何文件缺失或哈希不符立即中止并清理暂存目录。
   - 对比本地 `.installed-manifest.json` 检查用户是否手工修改过代码文件；若有本地修改默认拦截并列出文件名，仅在用户确认「先备份再覆盖」后继续。
3. **退出后应用与依赖同步（`apply-update.mjs`）**
   - DSH 退出后由后台更新助手通过 `robocopy /E /IS /IT` 覆盖代码文件，严格排除用户数据目录（`config.json`、`bili.config.json`、`state/`、`backups/`、`roles/`、`~/.dsh/dsh-z-connector/`）。
   - **依赖与预设自检**：比较新旧 `package-lock.json` 与 `dsh/agent-presets/` 哈希；若新版新增了 npm 依赖或更新了预设补丁，更新助手自动补跑一次 `npm.cmd install --prefer-offline` 与 `node scripts/setup-dsh.mjs`（失败写入结构化日志并在下次打开 GUI 时给出「一键完成更新收尾」按钮）。

---

## 七、未来扩展预留：DSH 插件市场（Marketplace）适配设计

> **范围说明**：本节仅作架构预留与边界约定，**本阶段不编码实现**，避免过早引入复杂的构建打包链路。

为使未来 `v0.2+` 版本能够在不破坏现有用户数据的前提下平滑支持 DSH 插件市场单包安装，当前架构保持以下三项解耦约束：

1. **状态与代码彻底分离（已满足）**
   - 插件所有配置、角色档案、记忆模块安装目录（`memory-providers/`）及记忆持久化沙箱（`memory-providers-data/`）全部存放在 `~/.dsh/dsh-z-connector/` 下，不写入仓库代码目录。未来用户从方案 A 迁移到插件市场版时，原有记忆与配置 100% 原地继承。
2. **核心引擎无根路径硬编码（保持约束）**
   - `src/memory-provider-*.js`、`src/external-channel-contract.js`、`src/memory-card.js`、`src/vector-memory.js` 等核心模块均通过入参接收目录路径与配置，不硬编码 `process.cwd()`。未来只需新增打包构建脚本（在 `prepack` 阶段将 `src/` 内聚复制到 `plugins/dsh-z-connector/vendor/` 并重写导入路径）即可生成独立自包含的 Marketplace npm 包。
3. **声明式 MCP 注册逻辑复用（在 G2 中同步落实）**
   - 将 `setup-dsh.mjs` 中的 MCP 配置生成逻辑抽为纯数据/函数模块，既可供当前 `install.bat` 离线调用，也可供未来插件市场版在首次加载时由宿主引导注册。

---

## 八、分步实施路线图（待确认后进入编码阶段）

在确认本方案无误后，下一阶段可按以下低风险、小颗粒度步骤依次落地（无需推翻任何现有模块）：

1. **Step 1 — Zapp 原生 MCP 连接与注册管理**：扩展 `store.js` 的 `externalMcp.zapp` 配置项与脱敏规则，升级 `setup-dsh.mjs` 托管 MCP 生成器与 `qq-tool-restrict.mjs` 命名空间授权策略，并在 GUI 增加 Zapp 连接配置与探活卡片。
2. **Step 2 — 方案 A 一键安装与卸载脚本**：编写 `install.bat`、`uninstall.bat` 及配套 Node 安装引导助手，补齐 `.installed-manifest.json` 初始落盘。
3. **Step 3 — GitHub Releases 更新链路与发版打包完善**：收敛 `updates.js` 正式 Release 版本检查逻辑、完善 `apply-update.mjs` 用户 `roles/` 保护与依赖同步、新增 `scripts/pack-release.mjs` 打包脚本，并清理 `privacy-scan.mjs` 的 10 处存量注释误报。
4. **Step 4 — 本机真实 DSH 端到端挂载与发布演练**：备份本机 `~/.dsh` 后实测 `install.bat` 安装、Zapp MCP 注册探活、GUI 操作与模拟 Release 升级回滚。
