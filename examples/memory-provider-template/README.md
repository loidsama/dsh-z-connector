# Memory Provider 第三方模块开发模板（MPP v1.0）

本目录提供一个完整可运行的 **Memory Provider Protocol (`MPP v1.0`)** 参考实现，用于快速开发第三方记忆模块。

## 目录结构

- `manifest.json`：模块元信息、能力声明、权限声明与动态 GUI 配置参数定义（`configSchema`）。
- `index.js`：标准进程内 ESM 记忆模块实现（含生命周期、幂等写入、查询、乐观锁更新、带备份删除与上下文召回）。
- `stdio-worker.mjs`：通用 `JSON-RPC 2.0 over stdio` 子进程包装器，可将任意符合协议的模块切换为独立子进程模式运行。

## 在 Connector GUI 中安装与调试

1. 打开 DSH 设置 → **DSH-Z-Connector** → **记忆** → **记忆模块管理**。
2. 在「本地安装第三方记忆模块」中选择本文件夹路径，点击 **安装模块**。
3. 新安装的第三方模块默认处于 **未启用** 状态；在模块卡片中点击 **启用**，随后可执行 **健康检查**、**配置参数** 或 **设为当前使用**。

## 切换为独立子进程（stdio）模式

如果记忆引擎使用 Python / Rust / Go 编写，或希望与宿主进程完全隔离，只需在 `manifest.json` 中声明：

```json
{
  "transport": "stdio",
  "entry": "./stdio-worker.mjs",
  "command": {
    "runtime": "node",
    "args": []
  }
}
```

完整协议字段、生命周期状态机与错误码定义参见 [`docs/MEMORY_PROVIDER_PROTOCOL.md`](../../docs/MEMORY_PROVIDER_PROTOCOL.md) 与 [`docs/MEMORY_PROVIDER_DEVELOPMENT.md`](../../docs/MEMORY_PROVIDER_DEVELOPMENT.md)。
