/**
 * Memory Management Layer —— 通用记忆模块管理器（MemoryProviderManager）。
 *
 * 核心职责：
 *   1. 模块发现与注册（内置默认 Provider + 本地第三方扩展目录扫描）；
 *   2. 协议版本协商、运行环境检查与依赖预检；
 *   3. 严格生命周期管理（discovered -> registered -> instantiated -> ready | degraded | error | closed）；
 *   4. 动态配置校验、密钥脱敏与配置版本迁移；
 *   5. 超时控制、异常熔断（Circuit Breaker）与单模块故障隔离；
 *   6. 事务式安全切换（预检 -> 初始化目标 -> 健康检查 -> 原子切指针 -> 关闭旧模块；失败自动回滚）；
 *   7. 第三方本地模块安装（带所有权标记文件）与安全归档卸载（只归档移入备份目录，绝不不可逆硬删）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ERROR_TYPES,
  MPP_PROTOCOL_VERSION,
  MemoryProviderError,
  buildDefaultConfig,
  checkEnvironmentCompatibility,
  checkProviderDependencies,
  createErrorPayload,
  diffRequiresRestart,
  isPlainObject,
  normalizeContextRequest,
  normalizeDeleteFilter,
  normalizeMemoryError,
  normalizeQueryRequest,
  normalizeWriteInput,
  redactConfigSecrets,
  renderStandardContextBlock,
  restoreConfigSecrets,
  sanitizePlainObject,
  scrubSecretsInText,
  validateProviderConfig,
  validateProviderManifest,
} from './memory-provider-protocol.js';
import { StdioMemoryProviderClient } from './memory-provider-stdio-client.js';
import { createProvider as createNarrativeProvider, manifest as narrativeManifest } from './providers/narrative-memory-provider.js';
import { createProvider as createVectorProvider, manifest as vectorManifest } from './providers/vector-memory-provider.js';

export const DEFAULT_PROVIDER_ID = 'narrative-card';
export const VECTOR_PROVIDER_ID = 'local-vector';
export const INSTALL_MARKER_FILE = '.dsh-memory-provider.json';

const MAX_PROVIDER_LOGS = 200;
const DEFAULT_CALL_TIMEOUT_MS = 15_000;
const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 20_000;

function mergePlainDeep(base, patch) {
  const out = sanitizePlainObject(base);
  if (!isPlainObject(patch)) return out;
  for (const [k, v] of Object.entries(patch)) {
    if (k === '__proto__' || k === 'prototype' || k === 'constructor') continue;
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = mergePlainDeep(out[k], v);
    } else {
      out[k] = isPlainObject(v) ? sanitizePlainObject(v) : v;
    }
  }
  return out;
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function readJsonSafe(file, fallback = null) {
  try {
    let raw = fs.readFileSync(file, 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function copyDirectoryRecursive(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(destDir, entry.name);
    const stat = fs.lstatSync(srcPath);
    if (stat.isSymbolicLink()) {
      throw new MemoryProviderError({
        code: 'MPP_PERMISSION_DENIED',
        type: ERROR_TYPES.PERMISSION_ERROR,
        phase: 'install',
        message: `拒绝复制符号链接：${entry.name}`,
        hint: '记忆模块包内不允许包含指向外部路径的符号链接',
      });
    }
    if (stat.isDirectory()) copyDirectoryRecursive(srcPath, dstPath);
    else if (stat.isFile()) fs.copyFileSync(srcPath, dstPath);
  }
}

export class MemoryProviderManager {
  /**
   * @param {object} options
   * @param {string} options.stateDir            管理状态根目录（如 ~/.dsh/dsh-z-connector）
   * @param {string} [options.providersDir]      第三方本地 Provider 安装目录
   * @param {string} [options.dataRootDir]       各 Provider 数据沙箱根目录
   * @param {string} [options.backupDir]         安全归档备份目录
   * @param {()=>string} [options.getCharacterDir] 动态获取当前角色 memory 目录的回调
   * @param {()=>string} [options.getAgentId]    动态获取当前角色/Agent ID 的回调
   * @param {number} [options.callTimeoutMs]     单次接口超时毫秒数
   * @param {number} [options.failureThreshold]  触发降级熔断的连续异常次数
   * @param {number} [options.circuitCooldownMs] 熔断冷却恢复窗口
   * @param {(msg:string)=>void} [options.onLog] 宿主日志回调
   * @param {boolean} [options.registerBuiltins] 是否自动注册内置 Provider（默认 true）
   */
  constructor(options = {}) {
    this.stateDir = path.resolve(String(options.stateDir || path.join(process.cwd(), 'state', 'memory-manager')));
    this.providersDir = path.resolve(String(options.providersDir || path.join(this.stateDir, 'memory-providers')));
    this.dataRootDir = path.resolve(String(options.dataRootDir || path.join(this.stateDir, 'memory-providers-data')));
    this.backupDir = path.resolve(String(options.backupDir || path.join(this.stateDir, 'backups')));
    this.stateFile = path.join(this.stateDir, 'memory-providers-state.json');

    this.getCharacterDir = typeof options.getCharacterDir === 'function' ? options.getCharacterDir : () => '';
    this.getAgentId = typeof options.getAgentId === 'function' ? options.getAgentId : () => 'default';
    this.callTimeoutMs = Math.max(200, Number(options.callTimeoutMs) || DEFAULT_CALL_TIMEOUT_MS);
    this.failureThreshold = Math.max(1, Math.round(Number(options.failureThreshold) || DEFAULT_FAILURE_THRESHOLD));
    this.circuitCooldownMs = Math.max(500, Number(options.circuitCooldownMs) || DEFAULT_CIRCUIT_COOLDOWN_MS);
    this.onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
    this.resolveDepsRoot = path.resolve(String(options.resolveDepsRoot || process.cwd()));

    /** @type {Map<string, object>} */
    this.registry = new Map();
    /** @type {Array<object>} discovery 阶段解析失败的损坏模块记录，供 GUI 诊断可见 */
    this.discoveryErrors = [];
    this.persisted = this._loadPersistedState();
    this.activeProviderId = this.persisted.active || DEFAULT_PROVIDER_ID;
    this._switchLock = Promise.resolve();

    if (options.registerBuiltins !== false) {
      this.registerBuiltin(narrativeManifest, createNarrativeProvider);
      this.registerBuiltin(vectorManifest, createVectorProvider);
    }
  }

  _loadPersistedState() {
    const raw = readJsonSafe(this.stateFile, null);
    if (!isPlainObject(raw)) {
      return {
        version: 1,
        active: DEFAULT_PROVIDER_ID,
        enabled: { [DEFAULT_PROVIDER_ID]: true, [VECTOR_PROVIDER_ID]: true },
        configs: {},
        configVersions: {},
        remoteAuthorized: {},
      };
    }
    return {
      version: 1,
      active: typeof raw.active === 'string' && raw.active ? raw.active : DEFAULT_PROVIDER_ID,
      enabled: isPlainObject(raw.enabled) ? { ...raw.enabled } : { [DEFAULT_PROVIDER_ID]: true, [VECTOR_PROVIDER_ID]: true },
      configs: isPlainObject(raw.configs) ? sanitizePlainObject(raw.configs) : {},
      configVersions: isPlainObject(raw.configVersions) ? { ...raw.configVersions } : {},
      remoteAuthorized: isPlainObject(raw.remoteAuthorized) ? { ...raw.remoteAuthorized } : {},
    };
  }

  _savePersistedState() {
    this.persisted.active = this.activeProviderId;
    writeJsonAtomic(this.stateFile, {
      ...this.persisted,
      updatedAt: new Date().toISOString(),
    });
  }

  _appendLog(entry, level, message, meta) {
    const line = {
      at: new Date().toISOString(),
      level,
      message: scrubSecretsInText(message, 400),
      ...(meta ? { meta: sanitizePlainObject(meta) } : {}),
    };
    entry.logs.push(line);
    if (entry.logs.length > MAX_PROVIDER_LOGS) entry.logs.shift();
    this.onLog(`[memory-provider:${entry.manifest.id}] [${level}] ${line.message}`);
  }

  _createLogger(entry) {
    return {
      info: (msg, meta) => this._appendLog(entry, 'info', msg, meta),
      warn: (msg, meta) => this._appendLog(entry, 'warn', msg, meta),
      error: (msg, meta) => this._appendLog(entry, 'error', msg, meta),
    };
  }

  _buildEntry(manifest, { factory = null, source = 'local' } = {}) {
    const existing = this.registry.get(manifest.id);
    const defaultCfg = buildDefaultConfig(manifest.configSchema);
    const savedCfg = isPlainObject(this.persisted.configs[manifest.id]) ? this.persisted.configs[manifest.id] : {};
    const mergedCfg = mergePlainDeep(defaultCfg, savedCfg);
    const isEnabled = manifest.builtin
      ? this.persisted.enabled[manifest.id] !== false
      : this.persisted.enabled[manifest.id] === true;

    return {
      manifest,
      factory,
      source,
      state: existing?.instance ? existing.state : 'registered',
      enabled: isEnabled,
      instance: existing?.instance || null,
      config: mergedCfg,
      lastHealth: existing?.lastHealth || null,
      lastError: existing?.lastError || null,
      consecutiveFailures: existing?.consecutiveFailures || 0,
      circuitOpenUntil: existing?.circuitOpenUntil || 0,
      initializedAt: existing?.initializedAt || null,
      closedAt: existing?.closedAt || null,
      logs: existing?.logs || [],
      stats: existing?.stats || { writes: 0, queries: 0, updates: 0, deletes: 0, contextRecalls: 0, errors: 0 },
    };
  }

  /**
   * 注册内置 Provider。
   */
  registerBuiltin(rawManifest, factory) {
    const manifest = validateProviderManifest(rawManifest, { allowBuiltin: true });
    if (typeof factory !== 'function') {
      throw new MemoryProviderError({
        code: 'MPP_MANIFEST_INVALID',
        type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
        phase: 'register',
        providerId: manifest.id,
        message: `内置 Provider "${manifest.id}" 必须提供工厂函数`,
      });
    }
    const entry = this._buildEntry(manifest, { factory, source: 'builtin' });
    this.registry.set(manifest.id, entry);
    return manifest;
  }

  /**
   * 注册编程式自定义 Provider（供协议单测或高级宿主插件直接挂载）。
   */
  registerProvider(rawManifest, factory, { enabled = false, source = 'programmatic' } = {}) {
    const manifest = validateProviderManifest(rawManifest, { allowBuiltin: false, dir: rawManifest?.dir || '' });
    if (this.registry.has(manifest.id) && this.registry.get(manifest.id).manifest.builtin) {
      throw new MemoryProviderError({
        code: 'MPP_PERMISSION_DENIED',
        type: ERROR_TYPES.PERMISSION_ERROR,
        phase: 'register',
        providerId: manifest.id,
        message: `不能覆盖内置 Provider "${manifest.id}"`,
      });
    }
    if (enabled && this.persisted.enabled[manifest.id] === undefined) {
      this.persisted.enabled[manifest.id] = true;
    }
    const entry = this._buildEntry(manifest, { factory, source });
    this.registry.set(manifest.id, entry);
    return manifest;
  }

  /**
   * 扫描本地 providersDir 发现第三方记忆模块（仅解析静态 manifest.json，未启用绝不加载代码）。
   */
  discoverLocalProviders() {
    this.discoveryErrors = [];
    let dirEntries = [];
    try {
      dirEntries = fs.readdirSync(this.providersDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const discovered = [];
    const seenLocalIds = new Set();

    for (const dirent of dirEntries) {
      if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
      const modDir = path.join(this.providersDir, dirent.name);
      const manifestPath = path.join(modDir, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
        const manifest = validateProviderManifest(raw, { dir: modDir, allowBuiltin: false });
        if (this.registry.has(manifest.id) && this.registry.get(manifest.id).manifest.builtin) {
          throw new MemoryProviderError({
            code: 'MPP_PERMISSION_DENIED',
            type: ERROR_TYPES.PERMISSION_ERROR,
            phase: 'register',
            providerId: manifest.id,
            message: `第三方模块 "${dirent.name}" 不能使用内置保留 ID "${manifest.id}"`,
          });
        }
        seenLocalIds.add(manifest.id);
        const existing = this.registry.get(manifest.id);
        if (!existing) {
          const entry = this._buildEntry(manifest, { factory: null, source: 'local' });
          this.registry.set(manifest.id, entry);
        } else if (!existing.instance) {
          existing.manifest = manifest;
        }
        discovered.push(manifest);
      } catch (error) {
        this.discoveryErrors.push({
          dir: dirent.name,
          ...normalizeMemoryError(error, {
            code: 'MPP_MANIFEST_INVALID',
            type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
            phase: 'register',
          }),
        });
      }
    }

    // 清理已不在磁盘且未运行的旧本地条目
    for (const [id, entry] of this.registry.entries()) {
      if (entry.source === 'local' && !seenLocalIds.has(id) && !entry.instance) {
        this.registry.delete(id);
      }
    }
    return discovered;
  }

  /**
   * 校验模块加载前置条件（协议、运行环境、依赖、启用授权、远程权限）。
   */
  checkLoadPrerequisites(providerId) {
    const entry = this.registry.get(String(providerId ?? ''));
    if (!entry) {
      return createErrorPayload({
        code: 'MPP_PROVIDER_NOT_FOUND',
        type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
        phase: 'register',
        providerId,
        error: `找不到记忆模块 "${providerId}"`,
        hint: '请先刷新已发现模块列表或安装该模块',
      });
    }
    const envCheck = checkEnvironmentCompatibility(entry.manifest.environment);
    if (!envCheck.ok) {
      return createErrorPayload({
        code: envCheck.code,
        type: ERROR_TYPES.INIT_ERROR,
        phase: 'register',
        providerId: entry.manifest.id,
        error: envCheck.reason,
        hint: '升级运行环境或选择兼容当前系统的记忆模块',
      });
    }
    const depCheck = checkProviderDependencies(entry.manifest, { resolveFromDir: this.resolveDepsRoot });
    if (!depCheck.ok) {
      return createErrorPayload({
        code: 'MPP_DEPENDENCY_MISSING',
        type: ERROR_TYPES.INIT_ERROR,
        phase: 'initialize',
        providerId: entry.manifest.id,
        error: `模块缺少必需依赖：${depCheck.missing.map((d) => d.name).join(', ')}`,
        hint: depCheck.missing.map((d) => d.description).join('；'),
        diagnostics: { missingDependencies: depCheck.missing },
      });
    }
    if (!entry.manifest.builtin && !entry.enabled) {
      return createErrorPayload({
        code: 'MPP_UNTRUSTED_PROVIDER',
        type: ERROR_TYPES.PERMISSION_ERROR,
        phase: 'initialize',
        providerId: entry.manifest.id,
        error: `第三方记忆模块「${entry.manifest.name}」尚未启用授权`,
        hint: '请在模块管理界面先开启「启用该第三方模块」后再初始化或切换',
      });
    }
    if (!entry.manifest.builtin && (entry.manifest.permissions.storage === 'remote' || entry.manifest.permissions.network)) {
      if (this.persisted.remoteAuthorized[entry.manifest.id] !== true) {
        return createErrorPayload({
          code: 'MPP_REMOTE_NOT_AUTHORIZED',
          type: ERROR_TYPES.PERMISSION_ERROR,
          phase: 'initialize',
          providerId: entry.manifest.id,
          error: `模块「${entry.manifest.name}」声明了网络/远程存储访问，未经用户授权禁止运行`,
          hint: '确认信任该模块的数据流向后，在模块设置中勾选「允许网络/远程存储权限」',
        });
      }
    }
    const cfgCheck = validateProviderConfig(entry.config, entry.manifest.configSchema, { providerId: entry.manifest.id });
    if (!cfgCheck.ok) {
      return cfgCheck.errorPayload;
    }
    entry.config = cfgCheck.config;
    return { ok: true };
  }

  async _instantiateEntry(entry) {
    if (entry.instance) return entry.instance;
    const { manifest } = entry;
    if (manifest.transport === 'stdio') {
      const client = new StdioMemoryProviderClient({
        manifest,
        defaultTimeoutMs: this.callTimeoutMs,
        onLog: (level, msg) => this._appendLog(entry, level, msg),
        onUnexpectedExit: (info) => {
          entry.state = 'degraded';
          entry.instance = null;
          entry.lastError = createErrorPayload({
            code: 'MPP_PROVIDER_UNAVAILABLE',
            type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
            phase: 'runtime',
            retryable: true,
            providerId: manifest.id,
            error: `子进程意外退出（code=${info.code ?? 'null'}）`,
            hint: '点击「初始化」或「健康检查」可重新拉起模块子进程',
            diagnostics: info,
          });
          this._appendLog(entry, 'error', `子进程意外退出 code=${info.code ?? 'null'}`);
        },
      });
      entry.instance = client;
      entry.state = 'instantiated';
      return client;
    }

    let factory = entry.factory;
    if (!factory) {
      const absEntry = path.resolve(manifest.dir, manifest.entry);
      if (!absEntry.startsWith(path.resolve(manifest.dir) + path.sep) || !fs.existsSync(absEntry)) {
        throw new MemoryProviderError({
          code: 'MPP_INIT_FAILED',
          type: ERROR_TYPES.INIT_ERROR,
          phase: 'initialize',
          providerId: manifest.id,
          message: `找不到模块入口文件：${manifest.entry}`,
        });
      }
      const mod = await import(`${pathToFileURL(absEntry).href}?v=${crypto.randomUUID()}`);
      if (typeof mod.register === 'function') {
        await this._withTimeout(
          () => mod.register({ connectorVersion: '0.1.0', protocolVersion: MPP_PROTOCOL_VERSION, platform: process.platform }),
          { providerId: manifest.id, phase: 'register' },
        );
      }
      factory = mod.createProvider ?? mod.default;
      if (typeof factory !== 'function' && isPlainObject(mod.default)) {
        factory = () => mod.default;
      }
      if (typeof factory !== 'function') {
        throw new MemoryProviderError({
          code: 'MPP_PROTOCOL_INCOMPATIBLE',
          type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
          phase: 'initialize',
          providerId: manifest.id,
          message: 'ESM Provider 入口必须导出 createProvider() 工厂函数或默认 Provider 实例',
        });
      }
    }

    const instance = await factory();
    if (!instance || typeof instance.initialize !== 'function' || typeof instance.write !== 'function' || typeof instance.query !== 'function' || typeof instance.healthCheck !== 'function' || typeof instance.close !== 'function') {
      throw new MemoryProviderError({
        code: 'MPP_PROTOCOL_INCOMPATIBLE',
        type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
        phase: 'initialize',
        providerId: manifest.id,
        message: 'Provider 实例缺少必需协议方法（initialize / healthCheck / write / query / close）',
      });
    }

    // 配置版本迁移钩子
    const savedVer = Number(this.persisted.configVersions[manifest.id]) || 1;
    if (savedVer < manifest.configVersion && typeof instance.migrateConfig === 'function') {
      const migrated = await this._withTimeout(
        () => instance.migrateConfig(structuredClone(entry.config), savedVer, manifest.configVersion),
        { providerId: manifest.id, phase: 'configure' },
      );
      if (isPlainObject(migrated)) {
        const validated = validateProviderConfig(migrated, manifest.configSchema, { providerId: manifest.id });
        if (validated.ok) {
          entry.config = validated.config;
          this.persisted.configs[manifest.id] = entry.config;
          this.persisted.configVersions[manifest.id] = manifest.configVersion;
          this._savePersistedState();
        }
      }
    }

    entry.instance = instance;
    entry.state = 'instantiated';
    return instance;
  }

  async _withTimeout(fn, { providerId, phase = 'runtime', timeoutMs = this.callTimeoutMs } = {}) {
    let timer = null;
    try {
      return await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new MemoryProviderError({
              code: 'MPP_TIMEOUT',
              type: ERROR_TYPES.RUNTIME_ERROR,
              phase,
              retryable: true,
              providerId,
              message: `记忆模块操作超时（>${timeoutMs}ms）`,
              hint: '检查底层存储或远程接口响应速度',
            }));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async _invokeGuarded(entry, phase, capability, fn) {
    const id = entry.manifest.id;
    if (capability && !entry.manifest.capabilities.includes(capability) && !entry.manifest.extensions.includes(capability)) {
      return createErrorPayload({
        code: 'MPP_CAPABILITY_UNSUPPORTED',
        type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
        phase,
        retryable: false,
        providerId: id,
        error: `模块「${entry.manifest.name}」不支持能力 "${capability}"`,
        hint: '切换到支持该能力的记忆模块，或查看模块能力声明',
      });
    }
    if (entry.circuitOpenUntil > Date.now()) {
      return createErrorPayload({
        code: 'MPP_CIRCUIT_OPEN',
        type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
        phase,
        retryable: true,
        providerId: id,
        error: `模块「${entry.manifest.name}」因连续异常处于临时熔断保护期`,
        hint: '稍后自动重试，或在管理页执行健康检查/重新初始化立即恢复',
        diagnostics: { retryAfterMs: entry.circuitOpenUntil - Date.now() },
      });
    }
    try {
      const result = await this._withTimeout(fn, { providerId: id, phase });
      if (isPlainObject(result) && result.ok === false) {
        const errPayload = normalizeMemoryError(result, { providerId: id, phase });
        entry.lastError = errPayload;
        return errPayload;
      }
      entry.consecutiveFailures = 0;
      entry.circuitOpenUntil = 0;
      if (entry.state === 'degraded') entry.state = 'ready';
      return result;
    } catch (error) {
      entry.stats.errors += 1;
      entry.consecutiveFailures += 1;
      const errPayload = normalizeMemoryError(error, { providerId: id, phase });
      entry.lastError = errPayload;
      this._appendLog(entry, 'error', `${phase} 失败：${errPayload.code} ${errPayload.error}`);
      if (entry.consecutiveFailures >= this.failureThreshold) {
        entry.state = 'degraded';
        entry.circuitOpenUntil = Date.now() + this.circuitCooldownMs;
        this._appendLog(entry, 'warn', `连续失败 ${entry.consecutiveFailures} 次，触发熔断保护 ${this.circuitCooldownMs}ms`);
      }
      return errPayload;
    }
  }

  /**
   * 初始化指定 Provider。
   */
  async initializeProvider(providerId = this.activeProviderId) {
    this.discoverLocalProviders();
    const preflight = this.checkLoadPrerequisites(providerId);
    if (!preflight.ok) {
      const hit = this.registry.get(providerId);
      if (hit) {
        hit.state = 'error';
        hit.lastError = preflight;
      }
      return preflight;
    }
    const entry = this.registry.get(providerId);
    if (entry.instance && (entry.state === 'ready' || entry.state === 'degraded')) {
      return { ok: true, alreadyInitialized: true, providerId: entry.manifest.id, state: entry.state };
    }
    try {
      const instance = await this._instantiateEntry(entry);
      const providerDataDir = path.join(this.dataRootDir, entry.manifest.id);
      fs.mkdirSync(providerDataDir, { recursive: true });
      const initRes = await this._withTimeout(
        () => instance.initialize({
          providerId: entry.manifest.id,
          protocolVersion: MPP_PROTOCOL_VERSION,
          dataDir: providerDataDir,
          characterDir: entry.manifest.builtin ? this.getCharacterDir() : '',
          agentId: this.getAgentId() || 'default',
          config: structuredClone(entry.config),
          runtime: { nodeVersion: process.versions.node, platform: process.platform },
          logger: this._createLogger(entry),
        }),
        { providerId: entry.manifest.id, phase: 'initialize' },
      );
      if (isPlainObject(initRes) && initRes.ok === false) {
        throw new MemoryProviderError({
          code: initRes.code || 'MPP_INIT_FAILED',
          type: ERROR_TYPES.INIT_ERROR,
          phase: 'initialize',
          providerId: entry.manifest.id,
          message: initRes.error || 'Provider initialize() 返回失败',
          hint: initRes.hint || '',
        });
      }
      entry.state = initRes?.status === 'degraded' ? 'degraded' : 'ready';
      entry.initializedAt = new Date().toISOString();
      entry.lastError = null;
      entry.consecutiveFailures = 0;
      entry.circuitOpenUntil = 0;
      this.persisted.configVersions[entry.manifest.id] = entry.manifest.configVersion;
      this._savePersistedState();
      this._appendLog(entry, 'info', `模块初始化完成（state=${entry.state}）`);
      return { ok: true, providerId: entry.manifest.id, state: entry.state, metadata: initRes?.metadata ?? {} };
    } catch (error) {
      if (entry.instance) {
        try { await entry.instance.close({ reason: 'init-failed' }); } catch {}
        entry.instance = null;
      }
      entry.state = 'error';
      const errPayload = normalizeMemoryError(error, {
        code: 'MPP_INIT_FAILED',
        type: ERROR_TYPES.INIT_ERROR,
        phase: 'initialize',
        providerId: entry.manifest.id,
      });
      entry.lastError = errPayload;
      this._appendLog(entry, 'error', `初始化失败：${errPayload.code} ${errPayload.error}`);
      return errPayload;
    }
  }

  /**
   * 关闭指定 Provider（释放句柄或子进程，不删除磁盘数据）。
   */
  async closeProvider(providerId, { reason = 'manual' } = {}) {
    const entry = this.registry.get(String(providerId ?? ''));
    if (!entry) {
      return createErrorPayload({
        code: 'MPP_PROVIDER_NOT_FOUND',
        type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
        phase: 'close',
        providerId,
        error: `找不到记忆模块 "${providerId}"`,
      });
    }
    if (!entry.instance) {
      entry.state = 'closed';
      return { ok: true, alreadyClosed: true, providerId: entry.manifest.id };
    }
    entry.state = 'closing';
    try {
      await this._withTimeout(
        () => entry.instance.close({ reason }),
        { providerId: entry.manifest.id, phase: 'close', timeoutMs: 5000 },
      );
    } catch (error) {
      this._appendLog(entry, 'warn', `关闭模块时发生非致命异常：${error?.message ?? error}`);
    } finally {
      entry.instance = null;
      entry.state = 'closed';
      entry.closedAt = new Date().toISOString();
      entry.circuitOpenUntil = 0;
    }
    this._appendLog(entry, 'info', `模块已关闭（reason=${reason}）`);
    return { ok: true, providerId: entry.manifest.id, state: 'closed', closedAt: entry.closedAt };
  }

  /**
   * 对指定模块执行健康检查（同时清除临时熔断锁）。
   */
  async checkHealth(providerId = this.activeProviderId) {
    const entry = this.registry.get(String(providerId ?? ''));
    if (!entry) {
      return createErrorPayload({
        code: 'MPP_PROVIDER_NOT_FOUND',
        type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
        phase: 'healthCheck',
        providerId,
        error: `找不到记忆模块 "${providerId}"`,
      });
    }
    if (!entry.instance) {
      const init = await this.initializeProvider(providerId);
      if (!init.ok) return init;
    }
    try {
      const res = await this._withTimeout(
        () => entry.instance.healthCheck(),
        { providerId: entry.manifest.id, phase: 'healthCheck', timeoutMs: Math.min(8000, this.callTimeoutMs) },
      );
      const status = ['healthy', 'degraded', 'unhealthy'].includes(res?.status)
        ? res.status
        : (res?.ok !== false ? 'healthy' : 'unhealthy');
      const health = {
        ok: res?.ok !== false && status !== 'unhealthy',
        providerId: entry.manifest.id,
        status,
        latencyMs: Number(res?.latencyMs) >= 0 ? Number(res.latencyMs) : 0,
        checkedAt: res?.checkedAt || new Date().toISOString(),
        details: sanitizePlainObject(res?.details ?? {}),
      };
      entry.lastHealth = health;
      if (health.ok) {
        entry.consecutiveFailures = 0;
        entry.circuitOpenUntil = 0;
        entry.state = status === 'degraded' ? 'degraded' : 'ready';
      } else {
        entry.state = 'degraded';
      }
      return health;
    } catch (error) {
      const errPayload = normalizeMemoryError(error, {
        code: 'MPP_PROVIDER_UNAVAILABLE',
        type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
        phase: 'healthCheck',
        retryable: true,
        providerId: entry.manifest.id,
      });
      entry.lastError = errPayload;
      entry.state = 'degraded';
      entry.lastHealth = {
        ok: false,
        providerId: entry.manifest.id,
        status: 'unhealthy',
        latencyMs: 0,
        checkedAt: new Date().toISOString(),
        details: { error: errPayload.error },
      };
      return errPayload;
    }
  }

  /**
   * 更新并持久化指定 Provider 的动态配置（自动还原 ******** 秘密、校验 Schema、按需热应用或重启）。
   */
  async configureProvider(providerId, incomingConfig = {}, { remoteAuthorized } = {}) {
    const entry = this.registry.get(String(providerId ?? ''));
    if (!entry) {
      return createErrorPayload({
        code: 'MPP_PROVIDER_NOT_FOUND',
        type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
        phase: 'configure',
        providerId,
        error: `找不到记忆模块 "${providerId}"`,
      });
    }
    const restored = restoreConfigSecrets(
      mergePlainDeep(entry.config, isPlainObject(incomingConfig) ? incomingConfig : {}),
      entry.config,
      entry.manifest.configSchema,
    );
    const validated = validateProviderConfig(restored, entry.manifest.configSchema, { providerId: entry.manifest.id });
    if (!validated.ok) {
      entry.lastError = validated.errorPayload;
      return validated.errorPayload;
    }

    const prevConfig = structuredClone(entry.config);
    const restartNeeded = diffRequiresRestart(prevConfig, validated.config, entry.manifest.configSchema);
    entry.config = validated.config;
    this.persisted.configs[entry.manifest.id] = entry.config;
    if (typeof remoteAuthorized === 'boolean') {
      this.persisted.remoteAuthorized[entry.manifest.id] = remoteAuthorized;
    }
    this._savePersistedState();

    let restarted = false;
    if (entry.instance && (entry.state === 'ready' || entry.state === 'degraded')) {
      if (restartNeeded || typeof entry.instance.configure !== 'function') {
        await this.closeProvider(entry.manifest.id, { reason: 'reload' });
        const reinit = await this.initializeProvider(entry.manifest.id);
        if (!reinit.ok) return reinit;
        restarted = true;
      } else {
        const cfgRes = await this._invokeGuarded(entry, 'configure', null, () => entry.instance.configure(structuredClone(entry.config), {
          previousConfig: prevConfig,
          requiresRestart: restartNeeded,
        }));
        if (cfgRes?.ok === false) return cfgRes;
        if (cfgRes?.requiresRestart === true) {
          await this.closeProvider(entry.manifest.id, { reason: 'reload' });
          const reinit = await this.initializeProvider(entry.manifest.id);
          if (!reinit.ok) return reinit;
          restarted = true;
        }
      }
    }

    this._appendLog(entry, 'info', `配置已更新${restarted ? '（已自动重载生效）' : ''}`);
    return {
      ok: true,
      providerId: entry.manifest.id,
      restarted,
      config: redactConfigSecrets(entry.config, entry.manifest.configSchema),
    };
  }

  /**
   * 启用或停用模块（第三方模块必须先启用才能被加载）。
   */
  async setProviderEnabled(providerId, enabled, { remoteAuthorized } = {}) {
    this.discoverLocalProviders();
    const entry = this.registry.get(String(providerId ?? ''));
    if (!entry) {
      return createErrorPayload({
        code: 'MPP_PROVIDER_NOT_FOUND',
        type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
        phase: 'configure',
        providerId,
        error: `找不到记忆模块 "${providerId}"`,
      });
    }
    const nextEnabled = Boolean(enabled);
    if (!nextEnabled && this.activeProviderId === entry.manifest.id) {
      return createErrorPayload({
        code: 'MPP_PERMISSION_DENIED',
        type: ERROR_TYPES.PERMISSION_ERROR,
        phase: 'configure',
        providerId: entry.manifest.id,
        error: `「${entry.manifest.name}」是当前正在使用的记忆模块，请先切换到其他模块再停用`,
        hint: '先将活动模块切换为默认模块或其他可用模块',
      });
    }
    entry.enabled = nextEnabled;
    this.persisted.enabled[entry.manifest.id] = nextEnabled;
    if (typeof remoteAuthorized === 'boolean') {
      this.persisted.remoteAuthorized[entry.manifest.id] = remoteAuthorized;
    }
    this._savePersistedState();
    if (!nextEnabled && entry.instance) {
      await this.closeProvider(entry.manifest.id, { reason: 'disable' });
    }
    this._appendLog(entry, 'info', nextEnabled ? '用户已授权启用模块' : '用户已停用模块');
    return { ok: true, providerId: entry.manifest.id, enabled: entry.enabled, state: entry.state };
  }

  /**
   * 事务式安全切换活动 Memory Provider（失败自动恢复原可用模块，绝不误删旧数据）。
   */
  async switchProvider(targetId, { allowDegraded = true } = {}) {
    const runSwitch = async () => {
      this.discoverLocalProviders();
      const target = String(targetId ?? '').trim();
      const previousId = this.activeProviderId;
      if (target === previousId) {
        const init = await this.initializeProvider(target);
        if (!init.ok) return init;
        return { ok: true, alreadyActive: true, activeProviderId: target, previousProviderId: previousId };
      }

      // 1 & 2. 检查加载条件与配置完整性
      const preflight = this.checkLoadPrerequisites(target);
      if (!preflight.ok) {
        return { ...preflight, rolledBack: true, activeProviderId: previousId };
      }

      // 3. 初始化目标模块
      const initResult = await this.initializeProvider(target);
      if (!initResult.ok) {
        return { ...initResult, rolledBack: true, activeProviderId: previousId };
      }

      // 4. 健康检查校验
      const health = await this.checkHealth(target);
      if (!health.ok || (!allowDegraded && health.status === 'degraded')) {
        await this.closeProvider(target, { reason: 'switch-rollback' });
        // 确保原模块仍然健康在线
        await this.initializeProvider(previousId).catch(() => {});
        const baseErr = health.ok === false
          ? health
          : createErrorPayload({
            code: 'MPP_INIT_FAILED',
            type: ERROR_TYPES.INIT_ERROR,
            phase: 'healthCheck',
            providerId: target,
            error: `目标模块健康状态为 ${health.status}，已取消切换并恢复原模块`,
          });
        return { ...baseErr, rolledBack: true, activeProviderId: previousId };
      }

      // 5. 原子切换指针并持久化
      this.activeProviderId = target;
      this._savePersistedState();

      // 6. 优雅关闭原模块（保留原模块全部数据不动）
      if (previousId && previousId !== target && this.registry.has(previousId)) {
        await this.closeProvider(previousId, { reason: 'switch' });
      }

      return {
        ok: true,
        switched: true,
        previousProviderId: previousId,
        activeProviderId: target,
        health,
      };
    };

    const p = this._switchLock.then(runSwitch, runSwitch);
    this._switchLock = p.catch(() => {});
    return p;
  }

  /**
   * 从本地目录安全安装第三方 Memory Provider（默认禁用，需用户在界面显式启用）。
   */
  installFromDirectory(sourceDir, { overwrite = false } = {}) {
    const src = path.resolve(String(sourceDir ?? '').trim());
    if (!sourceDir || !fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
      return createErrorPayload({
        code: 'MPP_INSTALL_INVALID_SOURCE',
        type: ERROR_TYPES.CONFIG_ERROR,
        phase: 'install',
        error: `安装源目录不存在或不是文件夹：${sourceDir || '(空)'}`,
        hint: '请选择包含 manifest.json 与入口文件的本地模块目录',
      });
    }
    const manifestFile = path.join(src, 'manifest.json');
    if (!fs.existsSync(manifestFile)) {
      return createErrorPayload({
        code: 'MPP_MANIFEST_INVALID',
        type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
        phase: 'install',
        error: '目标目录缺少 manifest.json',
        hint: '每个第三方记忆模块根目录必须包含合法的 manifest.json',
      });
    }
    let manifest;
    try {
      const raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8').replace(/^\uFEFF/, ''));
      manifest = validateProviderManifest(raw, { dir: src, allowBuiltin: false });
    } catch (error) {
      return normalizeMemoryError(error, {
        code: 'MPP_MANIFEST_INVALID',
        type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
        phase: 'install',
      });
    }
    if (this.registry.has(manifest.id) && this.registry.get(manifest.id).manifest.builtin) {
      return createErrorPayload({
        code: 'MPP_PERMISSION_DENIED',
        type: ERROR_TYPES.PERMISSION_ERROR,
        phase: 'install',
        providerId: manifest.id,
        error: `安装被拒绝：ID "${manifest.id}" 与内置模块冲突`,
      });
    }
    const entryAbs = path.resolve(src, manifest.entry);
    if (!fs.existsSync(entryAbs) || !fs.statSync(entryAbs).isFile()) {
      return createErrorPayload({
        code: 'MPP_MANIFEST_INVALID',
        type: ERROR_TYPES.INIT_ERROR,
        phase: 'install',
        providerId: manifest.id,
        error: `模块声明的入口文件不存在：${manifest.entry}`,
      });
    }

    fs.mkdirSync(this.providersDir, { recursive: true });
    const destDir = path.join(this.providersDir, manifest.id);
    if (path.resolve(destDir) === src) {
      this.discoverLocalProviders();
      return { ok: true, providerId: manifest.id, alreadyInPlace: true, enabled: Boolean(this.persisted.enabled[manifest.id]) };
    }
    if (fs.existsSync(destDir)) {
      if (!overwrite) {
        return createErrorPayload({
          code: 'MPP_ALREADY_INSTALLED',
          type: ERROR_TYPES.STORAGE_ERROR,
          phase: 'install',
          providerId: manifest.id,
          error: `模块 "${manifest.id}" 已存在，默认拒绝覆盖`,
          hint: '如需升级覆盖，请勾选允许覆盖（旧版本会自动备份到 backups/）',
        });
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const archiveDest = path.join(this.backupDir, `provider-upgrade-${manifest.id}-${stamp}`);
      fs.mkdirSync(this.backupDir, { recursive: true });
      fs.renameSync(destDir, archiveDest);
    }

    try {
      copyDirectoryRecursive(src, destDir);
      writeJsonAtomic(path.join(destDir, INSTALL_MARKER_FILE), {
        installedBy: 'dsh_z_connector',
        protocolVersion: MPP_PROTOCOL_VERSION,
        providerId: manifest.id,
        version: manifest.version,
        installedAt: new Date().toISOString(),
      });
      // 安全红线：新安装的第三方模块一律默认 disabled，未经用户显式授权不自动启用
      if (this.persisted.enabled[manifest.id] === undefined) {
        this.persisted.enabled[manifest.id] = false;
      }
      this._savePersistedState();
      this.discoverLocalProviders();
      return {
        ok: true,
        providerId: manifest.id,
        name: manifest.name,
        version: manifest.version,
        enabled: this.persisted.enabled[manifest.id] === true,
        note: '模块已安装，默认处于未启用状态；确认信任后可在列表点击「启用」',
      };
    } catch (error) {
      return normalizeMemoryError(error, {
        code: 'MPP_STORAGE_FAILED',
        type: ERROR_TYPES.STORAGE_ERROR,
        phase: 'install',
        providerId: manifest.id,
      });
    }
  }

  /**
   * 安全卸载第三方 Memory Provider：
   *   - 拒绝卸载内置模块与当前活动模块；
   *   - 将模块代码目录移入 backups/ 归档而非硬删除；
   *   - 默认完整保留该模块产生的记忆数据目录（绝不未经授权删用户数据）。
   */
  async uninstallProvider(providerId) {
    this.discoverLocalProviders();
    const id = String(providerId ?? '').trim();
    const entry = this.registry.get(id);
    if (!entry) {
      return createErrorPayload({
        code: 'MPP_PROVIDER_NOT_FOUND',
        type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
        phase: 'uninstall',
        providerId: id,
        error: `找不到模块 "${id}"`,
      });
    }
    if (entry.manifest.builtin) {
      return createErrorPayload({
        code: 'MPP_PERMISSION_DENIED',
        type: ERROR_TYPES.PERMISSION_ERROR,
        phase: 'uninstall',
        providerId: id,
        error: '内置核心记忆模块不可卸载',
      });
    }
    if (this.activeProviderId === id) {
      return createErrorPayload({
        code: 'MPP_PERMISSION_DENIED',
        type: ERROR_TYPES.PERMISSION_ERROR,
        phase: 'uninstall',
        providerId: id,
        error: '不能卸载当前正在使用的记忆模块，请先切换到默认模块',
      });
    }
    if (entry.instance) {
      await this.closeProvider(id, { reason: 'uninstall' });
    }

    let archivedCodeDir = '';
    if (entry.manifest.dir && fs.existsSync(entry.manifest.dir)) {
      const absTarget = path.resolve(entry.manifest.dir);
      if (!absTarget.startsWith(this.providersDir + path.sep)) {
        return createErrorPayload({
          code: 'MPP_PERMISSION_DENIED',
          type: ERROR_TYPES.PERMISSION_ERROR,
          phase: 'uninstall',
          providerId: id,
          error: '拒绝操作非托管路径下的目录',
        });
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      archivedCodeDir = path.join(this.backupDir, `uninstalled-provider-${id}-${stamp}`);
      fs.mkdirSync(this.backupDir, { recursive: true });
      fs.renameSync(absTarget, archivedCodeDir);
    }

    this.registry.delete(id);
    delete this.persisted.enabled[id];
    delete this.persisted.remoteAuthorized[id];
    this._savePersistedState();

    return {
      ok: true,
      uninstalled: id,
      archivedCodeDir,
      dataPreserved: true,
    };
  }

  // ── 统一业务代理接口（面向 Connector Core 调用）────────────────────────────

  async _ensureActiveEntry(phase) {
    const entry = this.registry.get(this.activeProviderId);
    if (!entry) {
      return {
        ok: false,
        error: createErrorPayload({
          code: 'MPP_PROVIDER_NOT_FOUND',
          type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
          phase,
          providerId: this.activeProviderId,
          error: `当前活动记忆模块 "${this.activeProviderId}" 未注册`,
        }),
      };
    }
    if (!entry.instance || (entry.state !== 'ready' && entry.state !== 'degraded')) {
      const init = await this.initializeProvider(this.activeProviderId);
      if (!init.ok) return { ok: false, error: init };
    }
    return { ok: true, entry };
  }

  async write(rawInput) {
    const resolved = await this._ensureActiveEntry('write');
    if (!resolved.ok) return resolved.error;
    const { entry } = resolved;
    let normalized;
    try {
      normalized = normalizeWriteInput(rawInput, { defaultAgentId: this.getAgentId() || 'default' });
    } catch (err) {
      return normalizeMemoryError(err, { providerId: entry.manifest.id, phase: 'write', type: ERROR_TYPES.STORAGE_ERROR });
    }
    const res = await this._invokeGuarded(entry, 'write', 'memory.write', () => entry.instance.write(normalized));
    if (res?.ok !== false) entry.stats.writes += 1;
    return res;
  }

  async writeBatch(items = []) {
    const resolved = await this._ensureActiveEntry('write');
    if (!resolved.ok) return resolved.error;
    const { entry } = resolved;
    if (entry.manifest.capabilities.includes('memory.batch') && typeof entry.instance.writeBatch === 'function') {
      const normalized = items.map((item) => normalizeWriteInput(item, { defaultAgentId: this.getAgentId() || 'default' }));
      const res = await this._invokeGuarded(entry, 'write', 'memory.batch', () => entry.instance.writeBatch(normalized));
      if (res?.ok !== false) entry.stats.writes += normalized.length;
      return res;
    }
    let created = 0;
    let deduplicated = 0;
    let failed = 0;
    for (const item of items) {
      const r = await this.write(item);
      if (r?.ok === false) failed += 1;
      else if (r?.status === 'deduplicated') deduplicated += 1;
      else created += 1;
    }
    return { ok: failed === 0, created, deduplicated, failed };
  }

  async query(rawRequest = {}) {
    const resolved = await this._ensureActiveEntry('query');
    if (!resolved.ok) return resolved.error;
    const { entry } = resolved;
    const req = normalizeQueryRequest(rawRequest, { defaultAgentId: this.getAgentId() || 'default' });
    const res = await this._invokeGuarded(entry, 'query', 'memory.query', () => entry.instance.query(req));
    if (res?.ok !== false) entry.stats.queries += 1;
    return res;
  }

  async update(memoryId, patch = {}, options = {}) {
    const resolved = await this._ensureActiveEntry('update');
    if (!resolved.ok) return resolved.error;
    const { entry } = resolved;
    const opts = { agentId: this.getAgentId() || 'default', ...(isPlainObject(options) ? options : {}) };
    const res = await this._invokeGuarded(entry, 'update', 'memory.update', () => entry.instance.update(memoryId, patch, opts));
    if (res?.ok !== false) entry.stats.updates += 1;
    return res;
  }

  async delete(rawFilter = {}) {
    const resolved = await this._ensureActiveEntry('delete');
    if (!resolved.ok) return resolved.error;
    const { entry } = resolved;
    let filter;
    try {
      filter = normalizeDeleteFilter(rawFilter, { defaultAgentId: this.getAgentId() || 'default' });
    } catch (err) {
      return normalizeMemoryError(err, { providerId: entry.manifest.id, phase: 'delete', type: ERROR_TYPES.STORAGE_ERROR });
    }
    const res = await this._invokeGuarded(entry, 'delete', 'memory.delete', () => entry.instance.delete(filter));
    if (res?.ok !== false) entry.stats.deletes += Number(res?.deletedCount) || 0;
    return res;
  }

  async startSession(sessionContext = {}) {
    const resolved = await this._ensureActiveEntry('startSession');
    if (!resolved.ok) return resolved.error;
    const { entry } = resolved;
    if (!entry.manifest.capabilities.includes('session.lifecycle') || typeof entry.instance.startSession !== 'function') {
      return { ok: true, skipped: 'capability-not-declared', sessionId: String(sessionContext.sessionId || '') };
    }
    return this._invokeGuarded(entry, 'startSession', 'session.lifecycle', () => entry.instance.startSession({
      agentId: this.getAgentId() || 'default',
      startedAt: new Date().toISOString(),
      ...sessionContext,
    }));
  }

  async endSession(sessionContext = {}) {
    const resolved = await this._ensureActiveEntry('endSession');
    if (!resolved.ok) return resolved.error;
    const { entry } = resolved;
    if (!entry.manifest.capabilities.includes('session.lifecycle') || typeof entry.instance.endSession !== 'function') {
      return { ok: true, skipped: 'capability-not-declared', sessionId: String(sessionContext.sessionId || '') };
    }
    return this._invokeGuarded(entry, 'endSession', 'session.lifecycle', () => entry.instance.endSession({
      agentId: this.getAgentId() || 'default',
      endedAt: new Date().toISOString(),
      ...sessionContext,
    }));
  }

  async getContext(rawRequest = {}) {
    const resolved = await this._ensureActiveEntry('getContext');
    if (!resolved.ok) return resolved.error;
    const { entry } = resolved;
    const req = normalizeContextRequest(rawRequest, { defaultAgentId: this.getAgentId() || 'default' });

    if (entry.manifest.capabilities.includes('context.recall') && typeof entry.instance.getContext === 'function') {
      const res = await this._invokeGuarded(entry, 'getContext', 'context.recall', () => entry.instance.getContext(req));
      if (res?.ok !== false) entry.stats.contextRecalls += 1;
      return res;
    }

    // 能力协商回退：用标准 query 合成上下文块
    const queried = await this.query({
      agentId: req.agentId,
      sessionId: req.sessionId,
      platform: req.platform,
      scopes: req.scopes,
      query: req.query,
      limit: 8,
    });
    if (queried?.ok === false) return queried;
    const rendered = renderStandardContextBlock(queried.items || [], { maxChars: req.maxChars });
    entry.stats.contextRecalls += 1;
    return {
      ok: true,
      providerId: entry.manifest.id,
      promptBlock: rendered.promptBlock,
      charCount: rendered.promptBlock.length,
      truncated: rendered.truncated,
      itemCount: rendered.itemCount,
    };
  }

  async exportData(filter = {}) {
    const resolved = await this._ensureActiveEntry('export');
    if (!resolved.ok) return resolved.error;
    const { entry } = resolved;
    return this._invokeGuarded(entry, 'export', 'memory.export', () => entry.instance.exportData({
      agentId: this.getAgentId() || 'default',
      ...filter,
    }));
  }

  async invokeExtension(action, payload = {}, providerId = this.activeProviderId) {
    const entry = this.registry.get(String(providerId ?? ''));
    if (!entry) {
      return createErrorPayload({
        code: 'MPP_PROVIDER_NOT_FOUND',
        type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
        phase: 'invoke',
        providerId,
        error: `找不到记忆模块 "${providerId}"`,
      });
    }
    if (!entry.instance) {
      const init = await this.initializeProvider(providerId);
      if (!init.ok) return init;
    }
    return this._invokeGuarded(entry, 'invoke', action, () => entry.instance.invokeExtension(action, payload));
  }

  /**
   * 生成供 GUI 展示的完整模块快照列表（配置敏感字段已脱敏）。
   */
  describeAll() {
    this.discoverLocalProviders();
    const providers = [];
    for (const entry of this.registry.values()) {
      const { manifest } = entry;
      const depCheck = checkProviderDependencies(manifest, { resolveFromDir: this.resolveDepsRoot });
      const envCheck = checkEnvironmentCompatibility(manifest.environment);
      providers.push({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        protocolVersion: manifest.protocolVersion,
        protocolWarning: manifest.protocolWarning,
        author: manifest.author,
        license: manifest.license,
        description: manifest.description,
        transport: manifest.transport,
        builtin: manifest.builtin,
        source: entry.source,
        active: this.activeProviderId === manifest.id,
        enabled: entry.enabled,
        remoteAuthorized: manifest.builtin ? true : this.persisted.remoteAuthorized[manifest.id] === true,
        state: entry.state,
        capabilities: manifest.capabilities,
        extensions: manifest.extensions,
        permissions: manifest.permissions,
        environment: manifest.environment,
        dependencies: manifest.dependencies,
        loadable: envCheck.ok && depCheck.ok,
        missingDependencies: depCheck.missing,
        environmentError: envCheck.ok ? '' : envCheck.reason,
        configVersion: manifest.configVersion,
        configSchema: manifest.configSchema,
        config: redactConfigSecrets(entry.config, manifest.configSchema),
        lastHealth: entry.lastHealth,
        lastError: entry.lastError,
        initializedAt: entry.initializedAt,
        closedAt: entry.closedAt,
        stats: { ...entry.stats },
        logs: entry.logs.slice(-50),
      });
    }
    return {
      ok: true,
      protocolVersion: MPP_PROTOCOL_VERSION,
      activeProviderId: this.activeProviderId,
      providersDir: this.providersDir,
      providers,
      discoveryErrors: [...this.discoveryErrors],
    };
  }

  async closeAll() {
    for (const id of this.registry.keys()) {
      await this.closeProvider(id, { reason: 'shutdown' });
    }
  }
}
