# dsh_z_connector 插件（plugins/dsh-z-connector）

本目录是挂载到 DeepSeek Harness（DSH）中的宿主插件与 Web 设置面板，与根目录 `src/bridge.js` 桥接进程配合工作。

## 主要模块

- `lib/index.js`：插件入口、生命周期管理、`/dsh-z-connector/api/*` 设置路由与桥接守护。
- `lib/client.js`：DSH 设置页 14 个功能标签（概览 / 角色 / 目的 / QQ / 语音 / 桌宠 / B站 / Token 额度 / 观看历史 / 记忆 / 对齐 / 扩展 / 全部参数 / 诊断）。
- `lib/store.js`：配置归一化、密钥脱敏与还原。
- `lib/scheduler.js` & `tools/`：B站生物钟调度器与互动 CLI 工具链。
- `lib/memory-card.js`、`lib/characters.js`、`lib/align.js`：记忆卡维护、多角色切换快照与跨平台身份对齐。
- `lib/pet.js`、`lib/pet-chat.js`、`lib/pet-purpose.js`、`lib/pet-api.js`：桌面分身管理与本地令牌对话接口。
- `presets/` & `qq-tool-restrict.mjs`：QQ 仿真预设补丁与工具执行期权限守卫。

## 安装与测试

在项目根目录执行：

```powershell
npm install
node scripts/setup-dsh.mjs
```

运行插件单测：

```powershell
cd plugins/dsh-z-connector
npm test
```

更多架构细节见根目录 [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)。
