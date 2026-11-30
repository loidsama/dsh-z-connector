#!/usr/bin/env node
/**
 * dsh_z_connector 一键安装引导助手（由 install.bat 调用，也可通过 CLI 直接运行）。
 *
 * 流程：
 *   1. 环境预检：Node.js 版本 (>=22.13.0) 与本机 DSH 家目录 (~/.dsh)；
 *   2. 安装 NPM 依赖（可通过 --skip-npm 跳过）；
 *   3. 初始化 config.json（若已存在绝不覆盖）；
 *   4. 在非 Git 压缩包安装场景下同步 .installed-manifest.json / .installed-meta.json；
 *   5. 调用 scripts/setup-dsh.mjs 挂载 dsh-z-connector bundle、预设补丁与托管 MCP 服务。
 *
 * 用法：
 *   node scripts/install-wizard.mjs [--profile <name>] [--skip-npm] [--dry-run]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const skipNpm = args.includes('--skip-npm');
const profileIdx = args.indexOf('--profile');
const profileArg = profileIdx >= 0 && args[profileIdx + 1] ? String(args[profileIdx + 1]).trim() : '';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

function parseVersion(ver) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(ver ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

function semverGte(actual, min) {
  const a = parseVersion(actual);
  const b = parseVersion(min);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

function fail(title, detail, hint = '') {
  console.error(`\n[install] 失败：${title}`);
  if (detail) console.error(`  原因：${detail}`);
  if (hint) console.error(`  建议：${hint}`);
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const version = String(pkg.version || '0.1.0');
const minNode = '22.13.0';

console.log('============================================================');
console.log(`  dsh_z_connector v${version} 一键安装向导${dryRun ? '（演练模式 --dry-run）' : ''}`);
console.log('============================================================');
console.log(`  安装目录：${REPO_ROOT}`);
console.log(`  DSH 目录：${DSH_HOME}`);
if (profileArg) console.log(`  指定 Profile：${profileArg}`);

// 1. 环境预检
console.log('\n[1/4] 检查运行环境...');
if (!semverGte(process.versions.node, minNode)) {
  fail(
    `Node.js 版本过低（当前 v${process.versions.node}，需要 >= v${minNode}）`,
    '旧版本 Node 缺少内置网络与模块特性，无法稳定运行 Connector。',
    '请前往 https://nodejs.org/ 安装 Node.js 22 LTS（>=22.13.0）后重新运行 install.bat。',
  );
}
console.log(`  ✓ Node.js v${process.versions.node}`);

if (!fs.existsSync(DSH_HOME)) {
  fail(
    `未检测到 DSH 数据目录：${DSH_HOME}`,
    '尚未安装 DeepSeek Harness，或尚未启动过一次 DSH 初始化 profile。',
    '请先安装并至少启动一次 DeepSeek Harness，确认生成 ~/.dsh 目录后重新运行 install.bat。',
  );
}
console.log(`  ✓ 已找到 DSH 目录`);

// 2. 安装依赖
console.log('\n[2/4] 检查并安装项目依赖...');
if (skipNpm) {
  console.log('  · 已按 --skip-npm 跳过依赖安装');
} else if (dryRun) {
  console.log('  · [dry-run] 将执行：npm install --prefer-offline --no-audit --no-fund');
} else {
  const isWin = process.platform === 'win32';
  const npmCmd = isWin ? (process.env.ComSpec || 'cmd.exe') : 'npm';
  const npmArgs = isWin
    ? ['/d', '/c', 'npm.cmd install --prefer-offline --no-audit --no-fund']
    : ['install', '--prefer-offline', '--no-audit', '--no-fund'];
  const r = spawnSync(npmCmd, npmArgs, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: false,
  });
  if (r.error || r.status !== 0) {
    fail(
      '依赖安装失败',
      r.error ? r.error.message : `npm install 退出码 ${r.status}`,
      '检查网络连接或 npm 镜像源后重试；如已手工装好依赖，可加 --skip-npm 继续挂载。',
    );
  }
  console.log('  ✓ NPM 依赖已就绪');
}

// 3. 初始化本地配置与发布清单凭据
console.log('\n[3/4] 初始化本地配置与版本校验凭据...');
const cfgPath = path.join(REPO_ROOT, 'config.json');
const examplePath = path.join(REPO_ROOT, 'config.example.json');
if (fs.existsSync(cfgPath)) {
  console.log('  ✓ 检测到已有 config.json，完整保留原配置');
} else if (fs.existsSync(examplePath)) {
  if (dryRun) {
    console.log('  · [dry-run] 将从 config.example.json 复制初始化 config.json');
  } else {
    fs.copyFileSync(examplePath, cfgPath);
    console.log('  ✓ 已从 config.example.json 初始化 config.json');
  }
}

const hasGit = fs.existsSync(path.join(REPO_ROOT, '.git'));
const releaseManifest = path.join(REPO_ROOT, 'release', 'install-manifest.json');
if (!hasGit && fs.existsSync(releaseManifest)) {
  if (dryRun) {
    console.log('  · [dry-run] 将写入 .installed-manifest.json 与 .installed-meta.json');
  } else {
    fs.copyFileSync(releaseManifest, path.join(REPO_ROOT, '.installed-manifest.json'));
    fs.writeFileSync(
      path.join(REPO_ROOT, '.installed-meta.json'),
      `${JSON.stringify({ version, installedAt: new Date().toISOString(), source: 'release-zip' }, null, 2)}\n`,
      'utf8',
    );
    console.log(`  ✓ 已登记发布包安装清单（v${version}），支持后续在线更新校验`);
  }
} else {
  console.log(hasGit ? '  · Git 源码工作区模式：跳过压缩包安装凭据写入' : '  · 未检测到 release/install-manifest.json，跳过清单登记');
}

// 4. 注册挂载到 DSH
console.log('\n[4/4] 注册 DSH 插件与受控 MCP 服务...');
const setupScript = path.join(REPO_ROOT, 'scripts', 'setup-dsh.mjs');
const setupArgs = [setupScript, ...(profileArg ? [profileArg] : [])];
if (dryRun) {
  console.log(`  · [dry-run] 将执行：node ${setupArgs.map((s) => path.relative(REPO_ROOT, s) || s).join(' ')}`);
} else {
  const r = spawnSync(process.execPath, setupArgs, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (r.error || r.status !== 0) {
    fail(
      'DSH 注册挂载失败',
      r.error ? r.error.message : `setup-dsh.mjs 退出码 ${r.status}`,
      '如已有残留配置冲突，请先按上方日志处理，或确认 DSH 已完全关闭后重试。',
    );
  }
}

console.log('\n============================================================');
console.log('  安装完成！后续步骤：');
console.log('  1. 完全退出并重新启动 DeepSeek Harness（DSH）；');
console.log('  2. 在 DSH 中打开「设置 → DSH-Z-Connector」；');
console.log('  3. 在「记忆 → 记忆模块管理」中管理/切换 MPP v1.0 记忆模块，按需配置各通道。');
console.log('============================================================\n');
