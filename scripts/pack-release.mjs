#!/usr/bin/env node
/**
 * 构建干净的 GitHub Releases 分发压缩包（方案 A）：
 *   输出 dist/dsh-z-connector-v<version>.zip，并校验包内 release/install-manifest.json 完整性。
 *
 * 用法：
 *   node scripts/pack-release.mjs
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const EXCLUDE_DIRS = new Set([
  'node_modules', '.git', 'state', '_backups', 'backups', 'audio', 'dist', 'logs',
  'staging', 'tmp-update', '.npm-cache',
]);
const EXCLUDE_FILES = new Set([
  'config.json', 'bili.config.json', 'updates-pending.json',
  '.installed-manifest.json', '.installed-meta.json', 'obs-diag.json',
]);

function shouldSkipFile(name) {
  if (EXCLUDE_FILES.has(name)) return true;
  if (/\.log$/i.test(name)) return true;
  if (/\.bak(?:-.*)?$/i.test(name)) return true;
  return false;
}

function copyTree(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (EXCLUDE_DIRS.has(entry.name)) continue;
      copyTree(path.join(srcDir, entry.name), path.join(dstDir, entry.name));
    } else if (entry.isFile()) {
      if (shouldSkipFile(entry.name)) continue;
      fs.copyFileSync(path.join(srcDir, entry.name), path.join(dstDir, entry.name));
    }
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const version = String(pkg.version || '0.1.0');
const distDir = path.join(REPO_ROOT, 'dist');
const zipName = `dsh-z-connector-v${version}.zip`;
const zipPath = path.join(distDir, zipName);

const manifestPath = path.join(REPO_ROOT, 'release', 'install-manifest.json');
if (!fs.existsSync(manifestPath)) {
  console.error('[pack-release] 缺少 release/install-manifest.json，请先运行 node scripts/release-manifest.mjs');
  process.exit(1);
}

const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-z-release-'));
const stagePkgDir = path.join(stageRoot, 'dsh-z-connector');

try {
  console.log(`[pack-release] 正在收集 v${version} 发布文件...`);
  copyTree(REPO_ROOT, stagePkgDir);

  // 用 release-manifest.mjs --verify 对暂存包做逐文件 SHA256 验收
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'release-manifest.mjs'), '--verify', stagePkgDir], {
    stdio: 'inherit',
  });

  fs.mkdirSync(distDir, { recursive: true });
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });

  if (process.platform === 'win32') {
    const psScript = `Compress-Archive -Path '${stagePkgDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -CompressionLevel Optimal`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { stdio: 'inherit' });
  } else {
    execFileSync('zip', ['-r', '-q', zipPath, 'dsh-z-connector'], { cwd: stageRoot, stdio: 'inherit' });
  }

  const stat = fs.statSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
  console.log(`\n[pack-release] ✅ 发布包已生成：${zipPath}`);
  console.log(`  大小   ：${(stat.size / (1024 * 1024)).toFixed(2)} MB`);
  console.log(`  SHA256 ：${sha256}`);
} finally {
  fs.rmSync(stageRoot, { recursive: true, force: true });
}
