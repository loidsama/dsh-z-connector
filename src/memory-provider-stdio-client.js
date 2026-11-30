/**
 * Memory Provider 子进程 IPC 客户端（transport: "stdio"，行分隔 JSON-RPC 2.0）。
 *
 * 设计目的：
 *   允许第三方开发者用 Node.js、Python 或其它语言实现独立进程的 Memory Provider，
 *   提供内存/崩溃级故障隔离：子进程挂起、崩溃或异常退出绝不会导致 Connector 宿主崩溃。
 *
 * 安全边界：
 *   1. 仅允许受控运行时（当前本机的真 node 可执行文件或 python），不使用 shell: true；
 *   2. 传入子进程的环境变量会剔除宿主敏感令牌（DSH_LAUNCH_TOKEN、DEEPSEEK_API_KEY 等）；
 *   3. 每次 RPC 调用均带硬超时，stderr 仅做脱敏截断采集。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { findNodeExe } from './node-path.js';
import {
  ERROR_TYPES,
  MemoryProviderError,
  scrubSecretsInText,
} from './memory-provider-protocol.js';

const HOST_SECRET_ENV_RE = /^(DSH_LAUNCH_TOKEN|DEEPSEEK_API_KEY|OPENAI_API_KEY|SNOWLUMA_TOKEN|GITHUB_TOKEN|.*_SECRET|.*_PASSWORD|.*_TOKEN)$/i;

function buildIsolatedEnv(baseEnv = process.env) {
  const clean = {};
  for (const [key, val] of Object.entries(baseEnv)) {
    if (val === undefined) continue;
    if (HOST_SECRET_ENV_RE.test(key)) continue;
    clean[key] = String(val);
  }
  clean.ELECTRON_RUN_AS_NODE = '1';
  clean.PYTHONIOENCODING = 'utf-8';
  return clean;
}

function resolveRuntimeExecutable(runtime) {
  if (runtime === 'python') {
    return process.platform === 'win32' ? 'python' : 'python3';
  }
  try {
    return findNodeExe() || process.execPath;
  } catch {
    return process.execPath;
  }
}

export class StdioMemoryProviderClient {
  constructor({ manifest, defaultTimeoutMs = 15_000, onLog = () => {}, onUnexpectedExit = () => {} }) {
    this.manifest = manifest;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.onLog = onLog;
    this.onUnexpectedExit = onUnexpectedExit;
    this.child = null;
    this.rl = null;
    this.nextRpcId = 1;
    this.pending = new Map();
    this.closing = false;
    this.stderrTail = [];
  }

  start() {
    if (this.child && !this.child.killed && this.child.exitCode === null) return;
    const absDir = path.resolve(this.manifest.dir);
    const absEntry = path.resolve(absDir, this.manifest.entry);
    if (!absEntry.startsWith(absDir + path.sep)) {
      throw new MemoryProviderError({
        code: 'MPP_PERMISSION_DENIED',
        type: ERROR_TYPES.PERMISSION_ERROR,
        phase: 'initialize',
        providerId: this.manifest.id,
        message: '子进程入口脚本路径越出模块目录',
      });
    }
    const runtime = this.manifest.command?.runtime || 'node';
    const exe = resolveRuntimeExecutable(runtime);
    const extraArgs = Array.isArray(this.manifest.command?.args) ? this.manifest.command.args : [];
    const args = [...extraArgs, absEntry];

    this.closing = false;
    const child = spawn(exe, args, {
      cwd: absDir,
      env: buildIsolatedEnv(process.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    this.child = child;

    this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => this._handleStdoutLine(line));

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      for (const rawLine of String(chunk).split(/\r?\n/)) {
        const clean = scrubSecretsInText(rawLine.trim(), 300);
        if (!clean) continue;
        this.stderrTail.push(clean);
        if (this.stderrTail.length > 80) this.stderrTail.shift();
        this.onLog('warn', `[stdio] ${clean}`);
      }
    });

    child.on('error', (error) => {
      this._rejectAllPending(new MemoryProviderError({
        code: 'MPP_PROVIDER_UNAVAILABLE',
        type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
        phase: 'runtime',
        retryable: true,
        providerId: this.manifest.id,
        message: `子进程启动或运行异常：${error?.message ?? error}`,
        diagnostics: { stderr: this.stderrTail.slice(-5) },
      }));
    });

    child.on('exit', (code, signal) => {
      const unexpected = !this.closing;
      this.rl?.close();
      this.rl = null;
      this.child = null;
      const err = new MemoryProviderError({
        code: 'MPP_PROVIDER_UNAVAILABLE',
        type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
        phase: 'runtime',
        retryable: true,
        providerId: this.manifest.id,
        message: `Provider 子进程已退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`,
        hint: '请检查模块日志与依赖环境后重新初始化该模块',
        diagnostics: { exitCode: code, signal, stderr: this.stderrTail.slice(-5) },
      });
      this._rejectAllPending(err);
      if (unexpected) {
        try { this.onUnexpectedExit({ code, signal, stderr: this.stderrTail.slice(-5) }); } catch {}
      }
    });
  }

  _handleStdoutLine(line) {
    const trimmed = String(line ?? '').trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.onLog('info', `[stdio:stdout] ${scrubSecretsInText(trimmed, 240)}`);
      return;
    }
    if (msg.method === 'log' && msg.params) {
      const level = ['info', 'warn', 'error'].includes(msg.params.level) ? msg.params.level : 'info';
      this.onLog(level, scrubSecretsInText(msg.params.message ?? '', 300));
      return;
    }
    const id = msg.id;
    if (id === undefined || id === null || !this.pending.has(id)) return;
    const entry = this.pending.get(id);
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (msg.error) {
      const errObj = msg.error;
      entry.reject(new MemoryProviderError({
        code: String(errObj.code && typeof errObj.code === 'string' ? errObj.code : (errObj.data?.code || 'MPP_RUNTIME_ERROR')),
        type: errObj.data?.type || ERROR_TYPES.RUNTIME_ERROR,
        phase: entry.phase,
        retryable: Boolean(errObj.data?.retryable),
        hint: errObj.data?.hint || '',
        providerId: this.manifest.id,
        message: String(errObj.message || 'Stdio provider RPC error'),
        diagnostics: errObj.data?.diagnostics || {},
      }));
      return;
    }
    entry.resolve(msg.result);
  }

  _rejectAllPending(error) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  call(method, params = {}, { timeoutMs = this.defaultTimeoutMs, phase = 'runtime' } = {}) {
    if (!this.child || this.child.killed || this.child.exitCode !== null) {
      this.start();
    }
    const id = this.nextRpcId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new MemoryProviderError({
          code: 'MPP_TIMEOUT',
          type: ERROR_TYPES.RUNTIME_ERROR,
          phase,
          retryable: true,
          providerId: this.manifest.id,
          message: `调用子进程方法 "${method}" 超时（>${timeoutMs}ms）`,
          hint: '检查子进程是否死锁或外部资源响应缓慢',
        }));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, phase });
      try {
        this.child.stdin.write(`${payload}\n`, 'utf8');
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new MemoryProviderError({
          code: 'MPP_PROVIDER_UNAVAILABLE',
          type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
          phase,
          retryable: true,
          providerId: this.manifest.id,
          message: `向子进程发送请求失败：${error?.message ?? error}`,
        }));
      }
    });
  }

  async initialize(initContext) {
    const safeCtx = {
      providerId: initContext.providerId,
      protocolVersion: initContext.protocolVersion,
      dataDir: initContext.dataDir,
      characterDir: initContext.characterDir || '',
      agentId: initContext.agentId,
      config: initContext.config,
      runtime: initContext.runtime,
    };
    return this.call('initialize', safeCtx, { phase: 'initialize' });
  }

  async configure(nextConfig, meta) {
    return this.call('configure', { config: nextConfig, meta }, { phase: 'configure' });
  }

  async healthCheck() {
    return this.call('healthCheck', {}, { phase: 'healthCheck', timeoutMs: Math.min(8000, this.defaultTimeoutMs) });
  }

  async startSession(sessionContext) {
    return this.call('startSession', sessionContext, { phase: 'startSession' });
  }

  async endSession(sessionContext) {
    return this.call('endSession', sessionContext, { phase: 'endSession' });
  }

  async write(input) {
    return this.call('write', input, { phase: 'write' });
  }

  async writeBatch(inputs) {
    return this.call('writeBatch', { items: inputs }, { phase: 'write' });
  }

  async query(request) {
    return this.call('query', request, { phase: 'query' });
  }

  async update(memoryId, patch, options) {
    return this.call('update', { memoryId, patch, options }, { phase: 'update' });
  }

  async delete(filter) {
    return this.call('delete', filter, { phase: 'delete' });
  }

  async getContext(request) {
    return this.call('getContext', request, { phase: 'getContext' });
  }

  async exportData(filter) {
    return this.call('exportData', filter, { phase: 'export' });
  }

  async invokeExtension(action, payload) {
    return this.call('invokeExtension', { action, payload }, { phase: 'runtime' });
  }

  async close(reasonPayload = {}) {
    this.closing = true;
    if (!this.child) {
      return { ok: true, closedAt: new Date().toISOString() };
    }
    try {
      await this.call('close', reasonPayload, { timeoutMs: 3000, phase: 'close' });
    } catch {}
    const proc = this.child;
    this.child = null;
    this.rl?.close();
    this.rl = null;
    if (proc && proc.exitCode === null && !proc.killed) {
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch {}
          resolve();
        }, 1200);
        killTimer.unref?.();
        proc.once('exit', () => {
          clearTimeout(killTimer);
          resolve();
        });
        try { proc.kill(); } catch { clearTimeout(killTimer); resolve(); }
      });
    }
    return { ok: true, closedAt: new Date().toISOString() };
  }
}
