# DSH-Z-Connector — 面向 DeepSeek Harness 的多通道 Agent 通信与可插拔记忆基础设施

> 一句话：**它不只是“把大模型接进聊天软件”的桥接器，而是为 DeepSeek Harness（DSH）Agent 提供统一身份、可插拔标准记忆层（`MPP v1.0`）、自主作息与主动搭话、多平台执行能力（QQ / B站 / 桌宠 / 语音）以及严格工具安全护栏的完整本地基础设施。**

| 项目 | 说明 |
| --- | --- |
| 仓库地址 | [loidsama/dsh-z-connector](https://github.com/loidsama/dsh-z-connector) |
| 版本 | `0.1.0` |
| 运行平台 | Windows 10/11 + Node.js `>= 22.13.0` |
| 宿主环境 | DeepSeek Harness（DSH `0.2.1-rc.2` 或更新；自动发现动态端口） |
| 核心记忆架构 | **Memory Provider Protocol（`MPP v1.0`）** —— 内置叙事/向量双引擎 + 第三方 ESM / `stdio` 子进程热插拔 |
| 安装与更新 | GitHub Releases 完整包 + `install.bat` 一键安装（内置 SHA256 清单校验与退出后安全更新） |
| 未来扩展预留 | Project Z App（Zapp）原生 MCP Server 托管接入边界 + DSH 插件市场单包演进解耦 |
| 许可证 | MIT（详见 [LICENSE](LICENSE)；OneBot 协议端等第三方专有运行时不随本仓库分发） |

> 🔒 **零真实数据入库**：仓库内全部角色卡均为脱敏示例（`roles/`），记忆示例为空壳模板（`examples/`），所有群号、账号、UID 与令牌均为占位符，所有运行时配置与记忆数据仅保存在你自己的本机目录中。

---

## 目录

- [一、这是什么 & 核心特色](#一这是什么--核心特色)
- [二、安装指南（新用户从这里开始）](#二安装指南新用户从这里开始)
- [三、日常使用手册](#三日常使用手册)
- [四、全量能力总览（11 大子系统）](#四全量能力总览11-大子系统)
- [五、可插拔记忆架构（MPP v1.0 详解）](#五可插拔记忆架构mpp-v10-详解)
- [六、系统架构与运行拓扑](#六系统架构与运行拓扑)
- [七、安全与隐私硬边界](#七安全与隐私硬边界)
- [八、文档导航](#八文档导航)
- [九、常见问题（FAQ）](#九常见问题faq)
- [十、开发、测试与发版](#十开发测试与发版)
- [十一、许可与合规](#十一许可与合规)

---

## 一、这是什么 & 核心特色

`DSH-Z-Connector` 是一个运行在你自己电脑上的**双进程协同系统**：

- **DSH 宿主内插件（`plugins/dsh-z-connector`）**：提供 14 标签图形化设置面板、统一记忆管理层（`MemoryProviderManager`）、B站作息生物钟、多角色人格与快照系统、Token 预算账单与桌面分身接口。
- **独立桥接守护进程（`src/bridge.js`）**：负责 OneBot v11（QQ）收发与会话路由、DSH `remote.mux` 流式回合收集、主动搭话调度、独立浏览器控制台（`:3100`）以及出站白名单/凭据硬闸门。

合起来，它让你的 DSH Agent 具备以下完整能力：

1. **标准化的可插拔记忆底座（`MPP v1.0`）**：
   - 将记忆能力从业务通道彻底解耦为通用管理层，开箱内置**叙事衰减卡 + JSONL 全量归档（`narrative-card`）**与**本地/云端语义向量检索（`local-vector`）**两套引擎；
   - 支持任意第三方开发者按 `MPP v1.0` 协议使用数据库、向量库、知识图谱或外部子进程（ESM / `stdio` JSON-RPC 2.0）接入自定义记忆模块，GUI 按 `configSchema` 自动渲染配置表单，支持健康检查、熔断隔离、事务式原子切换（失败自动回滚）与在线检索/召回测试。
2. **在 QQ 里像真实群友一样交互**：
   - 支持四套运行模式（默认二代仿真 `reserved2`）：自主判断看消息、分条发言、引用回复、发表情包、识图/动图、发语音、拍一拍、展开合并转发、上线补历史、学习群聊黑话、防刷屏鱼群守卫、判断对话自然收尾并潜水。
3. **在 B站 拥有独立作息与行为账本**：
   - 扫码登录后在设定时间窗口内自主看视频、打分、收藏、评论、回帖、发动态、私信与直播间监听；内置 34 个可控工具命令与每日额度闸门，并支持按规则脱敏分享到 QQ。
4. **多角色整包切换 & 跨平台身份对齐**：
   - 每个角色独立封装分层人格卡、记忆空间、B站账本与历史快照，支持一键整包切换与回档；支持管理员双身份投影与 QQ ⇄ B站群友称呼对齐，且在 B站公开场景对真实号码做确定性硬拦截。
5. **主动找你聊天（目的机制）& 桌面分身联动**：
   - 从近期记忆中提炼「想聊/想分享的事」，在非安静时段通过 QQ 或独立桌面分身主动搭话；桌面分身支持文字/语音对话、回复气泡与专注模式。
6. **面向未来客户端的原生 MCP 接入预留**：
   - 通过标准外部通道契约（`src/external-channel-contract.js`）与发布演进架构，预留了对原生提供 MCP Server 的外部应用（如 Project Z App / Zapp）的声明式注册、权限命名空间隔离与健康监控能力，不重复造轮子。

---

## 二、安装指南（新用户从这里开始）

### 2.1 环境要求

| 组件 | 版本 / 说明 | 是否必需 |
| --- | --- | --- |
| Windows | Windows 10 / 11（ACL 收紧与 `.bat` 启动器面向 Windows） | ✅ 必需 |
| Node.js | **`>= 22.13.0`**（运行 `node -v` 确认） | ✅ 必需 |
| DeepSeek Harness（DSH） | **`0.2.1-rc.2` 或更新**，至少启动过一次并初始化 `~/.dsh` | ✅ 必需 |
| SnowLuma2（OneBot v11 运行时） | 第三方 QQ 协议端，**请自行前往其官方 Releases 下载**并扫码登录 | ✅ 仅 QQ 通道需要 |
| 本地/云端 Embedding 运行时 | 启用 `local-vector` 语义检索或本地模型时需要 | ⭕ 可选 |
| 本地/云端语音包 & 桌面分身 | 启用 AI 现场语音合成或桌面分身时需要 | ⭕ 可选 |

> ⚠️ **合规边界**：`DSH-Z-Connector` 不下载、不打包、不代登录任何第三方专有协议客户端（如 SnowLuma2），仅提供本机安装路径检测、启动拉起与连接状态诊断。

### 2.2 方式一：GitHub Releases 完整包一键安装（推荐普通用户）

1. 前往 [GitHub Releases](https://github.com/loidsama/dsh-z-connector/releases) 下载最新 `dsh-z-connector-vX.Y.Z.zip` 并解压到本地固定目录；
2. 双击（或在终端运行）根目录的 **`install.bat`**（自动完成 Node/DSH 预检、`npm install`、`config.json` 初始化、安装清单校验登记与 `setup-dsh.mjs` 注册挂载）；
3. 完全退出并重新启动 DSH → 打开 **设置 → DSH-Z-Connector** 即可开始配置与一键启动。

> 需要从 DSH 卸载挂载时，运行根目录的 **`uninstall.bat`**（默认保留 `~/.dsh/dsh-z-connector/` 中的全部配置、角色与记忆数据，绝不误删）。

### 2.3 方式二：Git 源码克隆安装（推荐开发者）

```powershell
# 1. 克隆仓库到本地固定目录
git clone --depth 1 https://github.com/loidsama/dsh-z-connector.git
cd dsh-z-connector

# 2. 安装项目依赖（postinstall 会自动修补 @snowluma/sdk 的 ESM 兼容问题）
npm install

# 3. 复制配置模板并按需填写 4 处基础配置（见 2.5）
copy config.example.json config.json

# 4. 将插件 bundle、两套安全预设与三个受控 MCP Server 挂载到本机 DSH profile（幂等，可重复跑）
node scripts/setup-dsh.mjs

# 5. 完全重启 DSH → 打开「设置 → DSH-Z-Connector」→ 在「概览」点「一键启动 DSH-Z-Connector」
#    （也可命令行执行 npm start 或双击 start.bat 启动独立桥接进程）
```

> 指定非默认 DSH profile：`node scripts/setup-dsh.mjs <profile名>`（留空则自动探测当前 profile）。

### 2.4 方式三：直接让 DSH 帮你安装

把下面这句话发给 DSH：

> 帮我安装 https://github.com/loidsama/dsh-z-connector ，严格按 README 的顺序先在仓库根目录执行 `npm install`，再运行 `node scripts/setup-dsh.mjs`。

**两个关键注意事项**：
- **必须先在仓库根目录 `npm install`，再挂载 bundle**：插件通过相对路径引用根目录 `src/*.js` 与根 `node_modules`，跳过根依赖安装会导致激活报缺包；
- **挂载完成后必须完全重启 DSH（或刷新页面）**：DSH 客户端模块图在启动时加载，重启后设置侧边栏才会出现 **DSH-Z-Connector**。

### 2.5 最小配置（`config.json` 只需填 4 处）

打开根目录的 `config.json`（其余数百项均有安全默认值，装好后建议全部在 GUI 设置页中修改，保存自动备份）：

| 配置键 | 填写说明 | 不填会怎样 |
| --- | --- | --- |
| `snowluma.wsUrl` / `httpUrl` / `accessToken` | OneBot v11 WS、HTTP 地址与令牌（**注意 WS 与 HTTP 令牌可能不同**） | 桥接连不上 QQ，总览显示未连接 |
| `ownerQQ` | 管理员（你自己）的 QQ 号 | 群内管理命令与 `closed-agent` 管理员边界不生效 |
| `allow.private` / `allow.groups` | 允许交互的私聊 QQ 号与群号数组 | **默认白名单为空 = 拒绝所有人**（fail-closed） |
| `consoleToken` | 桥接监控台访问令牌；留空首次启动自动生成到 `state/console-token` | 访问 `:3100` 控制台需要令牌鉴权 |

最小可用示例（将占位符替换为你的真实值）：

```json
{
  "snowluma": {
    "wsUrl": "ws://127.0.0.1:3001",
    "httpUrl": "http://127.0.0.1:3000",
    "accessToken": "<OneBot accessToken>"
  },
  "ownerQQ": 1000000001,
  "allow": {
    "private": [1000000001],
    "groups": [100000004]
  },
  "consoleToken": ""
}
```

### 2.6 首次验证与常见排错

```powershell
npm run test:audit                              # 全仓库离线安全、协议与功能回归测试
npm --prefix plugins/dsh-z-connector test       # 插件宿主路由、配置与动态 GUI 契约测试
node scripts/check-onebot-status.mjs            # 只读检查 OneBot v11 连通性
node scripts/verify-dsh-020-adaptation.mjs      # 核对本机 DSH 版本适配情况
```

| 常见症状 | 常见原因 | 解决方法 |
| --- | --- | --- |
| 设置页找不到 **DSH-Z-Connector** | bundle 未挂载 / DSH 未完全重启 | 重跑 `node scripts/setup-dsh.mjs` 并完全重启 DSH |
| 桥接启动了但收不到 QQ 消息 | SnowLuma 未扫码登录 / WS 端口或令牌不匹配 | 在设置页「概览」查看诊断提示，核对 `snowluma.*` 配置 |
| 群里 `@` 她没有回应 | 群号未加入 `allow.groups` / 处于静默或暂停态 | 检查「QQ → 访问与安全」确认白名单与运行模式 |
| Agent 只回纯文本不调用工具 | MCP Server 未挂载 / 工具开关关闭 | 重跑 `setup-dsh.mjs` 重启 DSH，并检查工具开关 |
| 浏览器控制台 `:3100` 返回 `401` | 未携带访问令牌 | 使用 `http://127.0.0.1:3100/?token=<consoleToken>` 访问 |
| `npm install` 后报 `@snowluma/sdk` ESM 错 | `postinstall` 未执行 | 手动运行 `node scripts/patch-snowluma-sdk.mjs` |

---

## 三、日常使用手册

### 3.1 图形化设置面板（DSH → 设置 → DSH-Z-Connector）

统一设置窗口包含 **14 个功能标签页**：
`概览` · `角色` · `目的` · `QQ` · `语音` · `桌宠` · `B站` · `Token 额度` · `观看历史` · `记忆` · `对齐` · `扩展` · `全部参数` · `诊断`

### 3.2 QQ 四种运行模式

在设置页或浏览器控制台顶部可随时切换；权限变更会自动退役旧会话并重建，杜绝高权限会话残留：

| 模式 | 允许范围 | Agent Preset | 典型用途 |
| --- | --- | --- | --- |
| `reserved2`（**默认**） | 白名单群 + 白名单私聊 | `qq-chat-v2` | **二代仿真群友**：文本不自动转发，AI 自主调用工具看消息、发言、等待、设唤醒与潜水 |
| `chat` | 白名单群 + 白名单私聊 | `qq-chat` | 日常安全聊天，工具面受安全守卫物理隔离 |
| `reserved` | 白名单群 + 白名单私聊 | `qq-chat` | 一代仿真群友：观望/活跃/试探/退场状态机 |
| `closed-agent` | **仅限管理员私聊** | DSH 默认 preset | 你在 QQ 私聊中远程操控 DSH（含完整本地工具，群友不可触达） |

### 3.3 记忆管理与第三方模块热切换

打开 **设置 → DSH-Z-Connector → 记忆**：
- **叙事记忆**：查看活跃衰减记忆卡清晰度分布、置顶/合并/指定初次相遇事件、搜索全量归档 JSONL、管理 QQ ⇄ B站双向脱敏同步；
- **向量记忆**：管理本地/云端 Embedding 服务与多模型空间索引、语义搜索历史记忆库；
- **记忆模块管理（`MPP v1.0`）**：查看所有内置与第三方模块健康状态、日志与调用统计；根据模块 `configSchema` 动态填写配置参数（支持密码掩码与目录浏览）；一键安装/启用/停用/归档卸载第三方模块；执行**事务式安全切换**（目标健康检查失败自动回滚）；支持**立即同步记忆**、**在线检索/召回测试**与**导出当前记忆 JSON**。

### 3.4 主动搭话、语音、桌宠与 B站（均可按需开启）

- **主动搭话（目的）**：在「目的」页配置载体（QQ 私聊或桌面分身）、节奏与安静时段，支持零副作用「预览」后再启用；内置安静时段、每日上限、主人在聊、专注模式与 Token 额度五道硬闸门。
- **语音合成（可选）**：支持语音库文件发送及本地（`:8765`）/云端（`:8767`）TTS 合成；**AI 发语音默认关闭**，需在设置中显式开启，且语音工具仅允许发送受控语音库文件。
- **桌面分身（可选）**：在「桌宠」页配置独立桌面客户端安装目录与 Electron 路径；通过 `~/.dsh/dsh-z-connector/pet/host.json`（回环地址 + 一次性令牌）通信，支持文本/语音对话、气泡回复与专注模式。
- **B站自主冲浪（可选）**：在「B站」页扫码登录、设定作息时间窗与偏好权重；每轮唤醒自动在额度内看视频、评论、发动态，并按隐私红线决定是否脱敏分享到 QQ。

### 3.5 浏览器监控台 & 在线检查更新

- **独立浏览器控制台**：`http://127.0.0.1:3100/?token=<consoleToken>`（仅监听本机回环），提供运行总览、会话与审批、令牌花费、黑话词库、提示词编辑与调试运维。
- **在线版本检查与安全更新**：在「概览 → 更新」中支持检查 [loidsama/dsh-z-connector](https://github.com/loidsama/dsh-z-connector) 的 GitHub Releases（`stable` 正式版 / `dev` 预发布双通道），下载后按 `release/install-manifest.json` 逐文件校验 SHA256，并在 DSH 退出后由独立更新助手安全覆盖代码，严格保留 `config.json`、`roles/`、`state/` 与 `~/.dsh/dsh-z-connector/` 中的全部用户数据。

---

## 四、全量能力总览（11 大子系统）

| 子系统 | 核心能力明细 | 深入文档 |
| --- | --- | --- |
| **可插拔记忆层（`MPP v1.0`）** | 通用 `MemoryProviderManager`、ESM & `stdio` JSON-RPC 2.0 双模式、9 类动态 `configSchema`、环境/依赖预检、超时熔断、事务式原子切换与回滚、多 Agent/多会话/跨平台（QQ/B站/Pet）隔离、GUI 检索/召回测试与导出 | [MEMORY_PROVIDER_PROTOCOL.md](docs/MEMORY_PROVIDER_PROTOCOL.md)<br>[MEMORY_PROVIDER_DEVELOPMENT.md](docs/MEMORY_PROVIDER_DEVELOPMENT.md) |
| **内置双记忆引擎** | `narrative-card`（衰减记忆卡 + Append-only 全量归档 JSONL + 80/90/100% 容量告警 + 合并事件）与 `local-vector`（Float32 向量索引 + 本地/云端 Embedding + 离线词法回退）；QQ ⇄ B站双向脱敏同步 | [ARCHITECTURE.md](docs/ARCHITECTURE.md)<br>[RULES.md](RULES.md) |
| **QQ 桥接与仿真** | OneBot v11 WS/HTTP 适配、四种运行模式、分条/引用/表情包/图片识图/语音/拍一拍/合并转发展开、上线补历史、黑话学习与人工审核、对话收尾与会话滚动交接、鱼群防刷屏 | [RULES.md](RULES.md)<br>[CODE_REVIEW_STAGE1.md](docs/CODE_REVIEW_STAGE1.md) |
| **受控 MCP 工具与安全守卫** | 39 个 `qq_*` 安全工具、3 个受控本地 MCP Server（`snowluma` / `snowluma-host` / SSRF 加固 `web-search-safe`）、两代 agent preset 与 fail-closed 执行期白名单守卫 | [RULES.md](RULES.md)<br>[GUI_AND_SECURITY.md](docs/GUI_AND_SECURITY.md) |
| **B站自主工具链** | 扫码登录、作息生物钟、偏好权重、看视频/打分/收藏/评论/回帖/发动态/分享到 QQ/私信与直播间监听、34 个可控 CLI 工具命令与出站身份硬拦截 | [ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| **多角色人格与身份对齐** | 角色包（人格卡 + 记忆 + B站账本）整包隔离切换、自动/手动快照与一键回档、分层人格注入、管理员双身份同步、QQ ⇄ B站群友称呼对齐 | [RULES.md](RULES.md) |
| **主动搭话（目的机制）** | 基于近期记忆与情绪生成目标意图、QQ/桌宠双载体互斥回落、五道安全/打扰硬闸门与零副作用预览 | [ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| **语音三链路（可选）** | 语音库白名单文件发送、本地/云端 TTS 实时合成、语音包离线导入与健康体检、响度/时长/频率限制 | [RULES.md](RULES.md) |
| **桌面分身接口（可选）** | 回环 HTTP + 一次性令牌发现协议、文字/语音对话、气泡事件流、专注模式与独立安全卸载闸门 | [ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| **Token 额度与账单** | QQ/B站/其他/总额四维每日预算（支持 Token 与金额双单位）、80% 首次弹窗提醒、100% 硬停、按会话花费看板与一键省钱预设 | [GUI_AND_SECURITY.md](docs/GUI_AND_SECURITY.md) |
| **外部通道与未来扩展** | 标准入站/出站通道契约（`external-channel-contract.js`）、平台与扩展插件宿主、Project Z App（Zapp）原生 MCP 托管接入预留 | [RELEASE_AND_INTEGRATION_PLAN.md](docs/RELEASE_AND_INTEGRATION_PLAN.md) |

---

## 五、可插拔记忆架构（`MPP v1.0` 详解）

相比传统硬编码记忆实现，`DSH-Z-Connector` 将记忆系统抽离为严格分层的 **Memory Management Layer** 与 **Memory Providers**：

- **零侵入替换**：任何第三方记忆引擎（SQLite、PostgreSQL、Qdrant、Neo4j、Mem0 适配器或自定义远程服务）只需提供一个 `manifest.json` 和遵循 `MPP v1.0` 的入口文件即可放入 `~/.dsh/dsh-z-connector/memory-providers/<id>/` 或在 GUI 中一键导入。
- **双运行隔离模式**：
  - `transport: "esm"`：轻量高吞吐的进程内 ESM 模块；
  - `transport: "stdio"`：通过行分隔 JSON-RPC 2.0 运行独立子进程（支持 Node.js / Python），自动剥离宿主敏感环境变量，子进程崩溃绝不拖垮 DSH，且支持自动拉起自愈。
- **开箱可跑的第三方开发模板**：仓库自带完整可安装运行的参考实现 [examples/memory-provider-template/](examples/memory-provider-template/)（同时包含 ESM 入口与 `stdio-worker.mjs` 适配器），10 分钟即可基于模板扩展出你自己的记忆模块。

---

## 六、系统架构与运行拓扑

```text
┌───────────────────────────── 用户交互界面 ─────────────────────────────┐
│  DSH 设置面板 (14 标签)       桥接监控台 (:3100)       桌面分身客户端   │
└──────────────┬────────────────────────┬────────────────────────┬───────┘
               │ 同源 HTTP + 宿主鉴权    │ 回环控制台令牌          │ 本地令牌
┌──────────────▼────────────────────────▼────────────────────────▼───────┐
│ DSH 宿主进程 · plugins/dsh-z-connector                                 │
│  · 统一 GUI 后端 (/dsh-z-connector/api/*，含 /memory-providers)         │
│  · MemoryProviderManager（MPP v1.0 发现/配置/健康/熔断/原子切换）       │
│  · B站生物钟调度 · 多角色快照 · 身份对齐 · Token 预算与账单             │
└──────────────┬─────────────────────────────────────────────────────────┘
               │ HTTP 管理控制 + 原子状态文件（按角色/会话隔离）
┌──────────────▼─────────────────────────────────────────────────────────┐
│ 独立桥接守护进程（node src/bridge.js，单实例文件锁）                     │
│  · OneBot v11 WS/HTTP 通道 · DSH RPC & remote.mux 流式回合收集         │
│  · 主动搭话调度 · 黑话学习 · 白名单/频率/凭据出站硬闸门                 │
└──────┬─────────────────────────┬───────────────────────────┬───────────┘
       │ OneBot v11              │ MCP (stdio)               │ 可选本地服务
┌──────▼──────────┐   ┌──────────▼──────────────┐   ┌────────▼───────────┐
│ SnowLuma2 等     │   │ 3 个受控安全 MCP Server │   │ TTS / Embedding    │
│ 外部消息协议端   │   │ (+ 未来 Zapp 原生 MCP)  │   │ 引擎 (:8765/:8767) │
└─────────────────┘   └─────────────────────────┘   └────────────────────┘
```

- **两套本地状态目录（均不入库）**：
  - 独立桥接运行数据：`<仓库根>/config.json` 与 `<仓库根>/state/`；
  - 宿主插件与记忆数据：`~/.dsh/dsh-z-connector/`（含 `config.json`、`bili.config.json`、`characters/<id>/`、`memory-providers/`、`memory-providers-data/<id>/`、`backups/`）。
- **动态端口发现**：DSH Web 网关端口每次启动可能变化，系统统一通过 `discoverDshBaseUrl()` 与 `state/dsh-port.json` 自动探测，绝不硬编码端口。

---

## 七、安全与隐私硬边界

- **群聊/仿真会话物理无本地工具**：`qq-chat` / `qq-chat-v2` 预设在注册期 `restrict` 隐藏全部 shell、文件系统、子代理与全局 `read_mcp_resource` 工具，执行期再由 fail-closed 白名单守卫兜底。
- **发送强制白名单 + 敏感凭据硬拦截**：所有出站动作必须命中 `allow.groups` / `allow.private`，回复命中本机路径或密钥特征整条阻断；B站出站额外经过确定性身份硬闸，严禁泄露 QQ 号、群号与对齐表隐私。
- **跨平台/多会话记忆严格隔离**：QQ 群聊之间互不串话，私聊不泄入群聊，B站公开上下文绝不混入 QQ 私事，桌宠与各平台按 `scope` 物理/逻辑隔离。
- **只接受本机回环 + 密钥脱敏**：所有 HTTP 控制接口仅限回环 Host，写操作校验同源 `Origin` 与 `application/json`；凭据字段对外一律掩码为 `********` 且不落日志；`state/` 目录启动时自动收紧 Windows ACL。
- **严禁不可逆硬删除**：配置修改、记忆删除、角色切换与第三方模块卸载均先自动备份或归档到 `backups/`，用户数据默认完整保留。

---

## 八、文档导航

| 文档 | 内容说明 |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 四层逻辑架构、双进程拓扑、目录映射与本地状态存储规范 |
| [docs/MEMORY_PROVIDER_PROTOCOL.md](docs/MEMORY_PROVIDER_PROTOCOL.md) | **Memory Provider Protocol（`MPP v1.0`）完整协议规范** |
| [docs/MEMORY_PROVIDER_DEVELOPMENT.md](docs/MEMORY_PROVIDER_DEVELOPMENT.md) | 第三方记忆模块开发指南（ESM 与 `stdio` 子进程模式） |
| [examples/memory-provider-template/](examples/memory-provider-template/) | 可直接安装运行的第三方 Memory Provider 参考模板 |
| [docs/RELEASE_AND_INTEGRATION_PLAN.md](docs/RELEASE_AND_INTEGRATION_PLAN.md) | GitHub Releases 发布方案、`install.bat` 安装、Zapp 原生 MCP 接入与未来插件市场预留 |
| [docs/GUI_AND_SECURITY.md](docs/GUI_AND_SECURITY.md) | GUI 动态表单配置手册、安全模型与错误恢复指引 |
| [RULES.md](RULES.md) | QQ 四种运行模式、提示词三层边界、工具权限分层与管理员手册 |
| [docs/CODE_REVIEW_STAGE1.md](docs/CODE_REVIEW_STAGE1.md) | 全仓模块机制与架构边界审查基线 |
| [docs/TESTING.md](docs/TESTING.md) & [docs/TEST_REPORT.md](docs/TEST_REPORT.md) | 自动化测试套件结构、复现命令与实测验证报告 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更记录 |

---

## 九、常见问题（FAQ）

| 问题 | 回答 |
| --- | --- |
| **可以不装 QQ（SnowLuma）吗？** | 可以。如果你只用 B站、记忆系统或桌宠，在设置页关闭 QQ 启动开关即可，无需安装 SnowLuma。 |
| **可以不装语音包、桌宠或本地向量模型吗？** | 全部可选。不装时默认叙事记忆卡与文本交互开箱即用；`local-vector` 在 Embedding 服务离线时也会自动平滑降级为词法检索。 |
| **如何接入我自己写的数据库/向量库记忆模块？** | 参考 [examples/memory-provider-template/](examples/memory-provider-template/) 与 [开发指南](docs/MEMORY_PROVIDER_DEVELOPMENT.md) 实现 `MPP v1.0` 接口，然后在 **设置 → DSH-Z-Connector → 记忆 → 记忆模块管理** 中选择目录安装并启用即可。 |
| **切换记忆模块或切换角色会丢原有记忆吗？** | 不会。每个记忆模块和每个角色都有独立的数据沙箱，切换前会做健康校验并在失败时自动回滚，绝不删除任何历史记忆。 |
| **Agent 会自己在群里乱发消息吗？** | 默认不会。主动搭话需显式开启「目的」并受安静时段与每日额度约束；二代模式下只有主动调用发送工具才会发消息，且必须命中白名单。 |
| **数据会上传到哪里？** | 只有拼入对话提示词的文本会发送给你在 DSH 中配置的模型 API；所有本地配置、记忆卡、全量归档与日志均只留在你的本机。 |

---

## 十、开发、测试与发版

```powershell
npm run test:audit                              # 全仓库离线安全、协议与回归测试套件
npm --prefix plugins/dsh-z-connector test       # 插件宿主、路由、记忆 API 与 GUI 契约测试
node scripts/test-memory-provider-protocol.mjs  # MPP v1.0 协议与 Schema 校验单测
node scripts/test-memory-provider-manager.mjs   # 5 类 Provider 协议一致性专项验证
node scripts/test-memory-provider-isolation.mjs # 多 Agent/会话隔离、并发、熔断与子进程恢复验证
node scripts/test-agent-preset-patches.mjs      # Agent 预设补丁与安全守卫契约检查
node scripts/test-core-rev-sync.mjs             # 跨目录核心模块引用一致性检查
node scripts/version.mjs check                  # 版本号与变更日志一致性检查
node scripts/privacy-scan.mjs --strict          # 发布前隐私与敏感信息严格扫描（需 0 命中）
node scripts/pack-release.mjs                   # 校验清单并构建 dist/dsh-z-connector-vX.Y.Z.zip
```

> 修改 `dsh/agent-presets/` 后，必须运行 `node scripts/build-agent-preset-patches.mjs` 重新同步插件预设补丁。

---

## 十一、许可与合规

- 本项目以 **MIT License** 开源（见 [LICENSE](LICENSE)）。
- 第三方专有组件（如 SnowLuma2 等 OneBot 协议端）不随本仓库分发，请自行遵守其许可协议及各平台服务条款；本项目不提供任何绕过平台登录、验证码或风控的能力。
