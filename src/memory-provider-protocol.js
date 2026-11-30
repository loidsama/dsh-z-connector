/**
 * Memory Provider Protocol (MPP v1.0) —— 核心协议校验、数据结构归一化、动态配置 Schema 与错误模型。
 *
 * 本模块是零宿主依赖的纯协议引擎，供插件宿主、独立桥接进程与第三方 Provider SDK 共同使用。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deepWellFormed, sliceHead } from './safe-text.js';

export const MPP_PROTOCOL_ID = 'dsh-z-memory-provider';
export const MPP_PROTOCOL_VERSION = '1.0.0';
export const MPP_PROTOCOL_MAJOR = 1;
export const SECRET_MASK = '********';

export const PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{1,47}$/;
export const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
export const CONFIG_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_.]*$/;
export const EXTENSION_CAP_RE = /^ext\.[a-z0-9_-]+\.[a-zA-Z0-9_.-]+$/;

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const RESERVED_PROVIDER_IDS = new Set(['all', 'none', 'default', '__proto__', 'prototype', 'constructor']);

export const REQUIRED_CAPABILITIES = Object.freeze([
  'lifecycle.health',
  'memory.write',
  'memory.query',
]);

export const OPTIONAL_CAPABILITIES = Object.freeze([
  'memory.update',
  'memory.delete',
  'context.recall',
  'session.lifecycle',
  'memory.longTerm',
  'search.structured',
  'search.vector',
  'memory.batch',
  'memory.export',
]);

export const ALL_STANDARD_CAPABILITIES = Object.freeze([
  ...REQUIRED_CAPABILITIES,
  ...OPTIONAL_CAPABILITIES,
]);

export const CONFIG_FIELD_TYPES = Object.freeze([
  'string',
  'number',
  'integer',
  'boolean',
  'select',
  'secret',
  'path',
  'list',
  'object',
]);

export const ERROR_TYPES = Object.freeze({
  CONFIG_ERROR: 'CONFIG_ERROR',
  INIT_ERROR: 'INIT_ERROR',
  RUNTIME_ERROR: 'RUNTIME_ERROR',
  QUERY_ERROR: 'QUERY_ERROR',
  STORAGE_ERROR: 'STORAGE_ERROR',
  PERMISSION_ERROR: 'PERMISSION_ERROR',
  PROTOCOL_INCOMPATIBLE: 'PROTOCOL_INCOMPATIBLE',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
});

export const VALID_SCOPES = Object.freeze([
  'private',
  'group',
  'qq',
  'bili',
  'pet',
  'shared',
  'agent',
  'global',
]);

export const VALID_EVENT_TYPES = Object.freeze([
  'dialogue',
  'self_reply',
  'observation',
  'fact',
  'episode',
  'manual',
  'system',
]);

/**
 * 统一协议错误类。
 */
export class MemoryProviderError extends Error {
  constructor({
    code = 'MPP_RUNTIME_ERROR',
    type = ERROR_TYPES.RUNTIME_ERROR,
    message = 'Memory provider operation failed',
    phase = 'runtime',
    retryable = false,
    hint = '',
    providerId = '',
    diagnostics = {},
    cause,
  } = {}) {
    super(String(message || code), cause ? { cause } : undefined);
    this.name = 'MemoryProviderError';
    this.code = String(code);
    this.type = ERROR_TYPES[type] ? type : ERROR_TYPES.RUNTIME_ERROR;
    this.phase = String(phase || 'runtime');
    this.retryable = Boolean(retryable);
    this.hint = String(hint || '');
    this.providerId = String(providerId || '');
    this.diagnostics = sanitizePlainObject(diagnostics);
  }

  toJSON() {
    return createErrorPayload({
      code: this.code,
      type: this.type,
      error: this.message,
      phase: this.phase,
      retryable: this.retryable,
      hint: this.hint,
      providerId: this.providerId,
      diagnostics: this.diagnostics,
    });
  }
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function sanitizePlainObject(input, maxDepth = 5) {
  if (maxDepth <= 0 || !isPlainObject(input)) return {};
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue;
    if (Array.isArray(value)) {
      out[key] = value.slice(0, 200).map((item) => (isPlainObject(item) ? sanitizePlainObject(item, maxDepth - 1) : deepWellFormed(item)));
    } else if (isPlainObject(value)) {
      out[key] = sanitizePlainObject(value, maxDepth - 1);
    } else {
      out[key] = deepWellFormed(value);
    }
  }
  return out;
}

/**
 * 文本中的高危秘密模式脱敏（防止密钥进入记忆正文、日志或错误诊断）。
 */
export function scrubSecretsInText(text, maxChars = 2000) {
  let s = String(text ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r\n?/g, '\n');
  s = s.replace(/\b(token|password|passwd|secret|api[_-]?key|cookie|authorization)\b\s*[:=：]\s*[^\s，。；"']+/gi, `$1=${SECRET_MASK}`);
  s = s.replace(/\b(bearer)\b(?:\s*[:=：]\s*|\s+)[A-Za-z0-9._\-+/=]{8,}/gi, `$1 ${SECRET_MASK}`);
  s = s.replace(/(密码|口令|密钥|令牌|验证码)\s*(?:是|为|[:=：])\s*[^\s，。；"']+/g, `$1=${SECRET_MASK}`);
  s = s.replace(/\b(?:sk|ghp|gho|xoxb|xoxp)[-_][A-Za-z0-9_-]{8,}\b/g, SECRET_MASK);
  const well = String(deepWellFormed(s)).trim();
  return well.length > maxChars ? `${sliceHead(well, maxChars)}…` : well;
}

export function createErrorPayload({
  code = 'MPP_RUNTIME_ERROR',
  type = ERROR_TYPES.RUNTIME_ERROR,
  error = '记忆模块操作失败',
  phase = 'runtime',
  retryable = false,
  hint = '检查记忆模块状态与运行日志后重试',
  providerId = '',
  diagnostics = {},
} = {}) {
  const cleanDiag = sanitizePlainObject(diagnostics);
  return {
    ok: false,
    code: String(code || 'MPP_RUNTIME_ERROR'),
    type: ERROR_TYPES[type] ? type : ERROR_TYPES.RUNTIME_ERROR,
    error: scrubSecretsInText(error, 400),
    phase: String(phase || 'runtime'),
    retryable: Boolean(retryable),
    hint: scrubSecretsInText(hint || '检查记忆模块状态与运行日志后重试', 300),
    providerId: String(providerId || ''),
    diagnostics: {
      at: new Date().toISOString(),
      ...cleanDiag,
    },
  };
}

export function normalizeMemoryError(err, defaults = {}) {
  if (err instanceof MemoryProviderError) {
    const base = err.toJSON();
    return {
      ...base,
      providerId: base.providerId || String(defaults.providerId || ''),
      phase: err.phase || String(defaults.phase || 'runtime'),
    };
  }
  if (isPlainObject(err) && err.ok === false && typeof err.code === 'string' && typeof err.type === 'string') {
    return createErrorPayload({
      ...defaults,
      ...err,
      error: err.error || err.message || defaults.error,
    });
  }
  const rawCode = String(err?.code ?? defaults.code ?? 'MPP_RUNTIME_ERROR');
  const message = String(err?.message ?? err?.error ?? err ?? defaults.error ?? '未知错误');
  const isTimeout = rawCode === 'MPP_TIMEOUT' || err?.name === 'TimeoutError' || /timeout|timed out|超时/i.test(message);
  return createErrorPayload({
    code: isTimeout ? 'MPP_TIMEOUT' : rawCode,
    type: isTimeout ? ERROR_TYPES.RUNTIME_ERROR : (defaults.type || ERROR_TYPES.RUNTIME_ERROR),
    error: message,
    phase: defaults.phase || 'runtime',
    retryable: isTimeout ? true : Boolean(defaults.retryable),
    hint: err?.hint || defaults.hint || (isTimeout ? '模块响应超时，请检查底层存储或外部服务负载后重试' : '查看模块运行日志了解详细原因'),
    providerId: defaults.providerId || '',
    diagnostics: defaults.diagnostics || {},
  });
}

// ── SemVer 与协议兼容性校验 ──────────────────────────────────────────────────

export function parseSemver(version) {
  const match = SEMVER_RE.exec(String(version ?? '').trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? '',
    raw: match[0],
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

/**
 * 判断 Provider 声明的 protocolVersion 是否与当前宿主兼容。
 * 规则：主版本号必须一致（1.x），且 Provider 要求的次版本号不得高于宿主已支持的次版本号（除非仅使用可选扩展）。
 */
export function checkProtocolCompatibility(providerProtocolVersion, hostProtocolVersion = MPP_PROTOCOL_VERSION) {
  const target = parseSemver(providerProtocolVersion);
  const host = parseSemver(hostProtocolVersion);
  if (!target) {
    return {
      compatible: false,
      code: 'MPP_PROTOCOL_INCOMPATIBLE',
      reason: `非法协议版本号 "${providerProtocolVersion}"（需符合 SemVer，如 ${MPP_PROTOCOL_VERSION}）`,
    };
  }
  if (!host || target.major !== host.major) {
    return {
      compatible: false,
      code: 'MPP_PROTOCOL_INCOMPATIBLE',
      reason: `协议主版本不兼容：模块要求 ${target.raw}，当前 Connector 支持 ${host?.raw ?? hostProtocolVersion}（兼容 ${MPP_PROTOCOL_MAJOR}.x）`,
    };
  }
  const newerMinor = target.minor > host.minor;
  return {
    compatible: true,
    degradedNegotiation: newerMinor,
    warning: newerMinor
      ? `模块面向更新的次版本协议 ${target.raw}（宿主为 ${host.raw}），高版本可选特性将按能力声明降级协商`
      : '',
  };
}

/**
 * 校验简单 Node 版本约束（如 ">=22.13.0" / "^22.0.0" / "22.x"）。
 */
export function satisfiesNodeEngine(constraint, currentNode = process.versions.node) {
  const expr = String(constraint ?? '').trim();
  if (!expr || expr === '*') return true;
  const geMatch = /^>=\s*(\d+\.\d+\.\d+)/.exec(expr);
  if (geMatch) return compareSemver(currentNode, geMatch[1]) >= 0;
  const caretMatch = /^\^\s*(\d+\.\d+\.\d+)/.exec(expr);
  if (caretMatch) {
    const min = parseSemver(caretMatch[1]);
    const cur = parseSemver(currentNode);
    return Boolean(min && cur && cur.major >= min.major && compareSemver(currentNode, caretMatch[1]) >= 0);
  }
  const majorMatch = /^(\d+)(?:\.x|\.\*)?$/.exec(expr);
  if (majorMatch) {
    const cur = parseSemver(currentNode);
    return Boolean(cur && cur.major >= Number(majorMatch[1]));
  }
  return true;
}

export function checkEnvironmentCompatibility(environment = {}, runtime = { nodeVersion: process.versions.node, platform: process.platform }) {
  const env = isPlainObject(environment) ? environment : {};
  if (env.node && !satisfiesNodeEngine(env.node, runtime.nodeVersion)) {
    return {
      ok: false,
      code: 'MPP_ENVIRONMENT_UNSUPPORTED',
      reason: `Node.js 版本不满足要求：模块需要 ${env.node}，当前运行环境为 ${runtime.nodeVersion}`,
    };
  }
  if (Array.isArray(env.platforms) && env.platforms.length > 0 && !env.platforms.includes(runtime.platform)) {
    return {
      ok: false,
      code: 'MPP_ENVIRONMENT_UNSUPPORTED',
      reason: `操作系统不兼容：模块仅支持 ${env.platforms.join(', ')}，当前为 ${runtime.platform}`,
    };
  }
  return { ok: true };
}

// ── 动态配置 Schema 归一化与校验 ──────────────────────────────────────────────

export function normalizeConfigField(raw) {
  if (!isPlainObject(raw)) {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      message: 'configSchema 条目必须是对象',
    });
  }
  const key = String(raw.key ?? '').trim();
  if (!CONFIG_KEY_RE.test(key) || key.split('.').some((part) => FORBIDDEN_KEYS.has(part))) {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      message: `configSchema 字段 key 非法："${key}"`,
    });
  }
  const type = String(raw.type ?? 'string').trim().toLowerCase();
  if (!CONFIG_FIELD_TYPES.includes(type)) {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      message: `configSchema 字段 "${key}" 使用了不支持的 type "${type}"`,
    });
  }
  let options = [];
  if (type === 'select') {
    if (!Array.isArray(raw.options) || raw.options.length === 0) {
      throw new MemoryProviderError({
        code: 'MPP_MANIFEST_INVALID',
        type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
        phase: 'register',
        message: `select 类型配置项 "${key}" 必须声明非空 options 列表`,
      });
    }
    options = raw.options.map((opt) => {
      if (Array.isArray(opt)) return { value: String(opt[0] ?? ''), label: String(opt[1] ?? opt[0] ?? '') };
      if (isPlainObject(opt)) return { value: String(opt.value ?? ''), label: String(opt.label ?? opt.value ?? '') };
      return { value: String(opt), label: String(opt) };
    }).filter((opt) => opt.value !== '');
  }
  if (raw.pattern !== undefined && raw.pattern !== '') {
    if (String(raw.pattern).length > 256) {
      throw new MemoryProviderError({
        code: 'MPP_MANIFEST_INVALID',
        type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
        phase: 'register',
        message: `配置项 "${key}" 的正则 pattern 过长`,
      });
    }
    try { new RegExp(String(raw.pattern)); } catch (error) {
      throw new MemoryProviderError({
        code: 'MPP_MANIFEST_INVALID',
        type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
        phase: 'register',
        message: `配置项 "${key}" 的正则 pattern 无效：${error.message}`,
      });
    }
  }
  const sensitive = type === 'secret' || raw.sensitive === true;
  return {
    key,
    label: String(raw.label ?? key).trim().slice(0, 80) || key,
    type,
    description: String(raw.description ?? raw.hint ?? '').trim().slice(0, 300),
    default: raw.default !== undefined ? deepWellFormed(raw.default) : defaultForType(type, options),
    required: raw.required === true,
    min: Number.isFinite(Number(raw.min)) ? Number(raw.min) : undefined,
    max: Number.isFinite(Number(raw.max)) ? Number(raw.max) : undefined,
    step: Number.isFinite(Number(raw.step)) ? Number(raw.step) : undefined,
    minLength: Number.isFinite(Number(raw.minLength)) ? Math.max(0, Math.round(Number(raw.minLength))) : undefined,
    maxLength: Number.isFinite(Number(raw.maxLength)) ? Math.max(1, Math.round(Number(raw.maxLength))) : undefined,
    pattern: raw.pattern ? String(raw.pattern) : undefined,
    options,
    placeholder: raw.placeholder ? String(raw.placeholder).slice(0, 160) : '',
    sensitive,
    requiresRestart: raw.requiresRestart === true,
    pathKind: raw.pathKind === 'file' ? 'file' : 'dir',
    group: String(raw.group ?? '基础配置').trim().slice(0, 60) || '基础配置',
    wide: raw.wide === true,
  };
}

function defaultForType(type, options = []) {
  switch (type) {
    case 'boolean': return false;
    case 'number':
    case 'integer': return 0;
    case 'select': return options[0]?.value ?? '';
    case 'list': return [];
    case 'object': return {};
    default: return '';
  }
}

export function normalizeConfigSchema(schema) {
  if (!schema) return [];
  if (!Array.isArray(schema)) {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      message: 'configSchema 必须是数组',
    });
  }
  const seen = new Set();
  const out = [];
  for (const item of schema) {
    const field = normalizeConfigField(item);
    if (seen.has(field.key)) {
      throw new MemoryProviderError({
        code: 'MPP_MANIFEST_INVALID',
        type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
        phase: 'register',
        message: `configSchema 存在重复字段 "${field.key}"`,
      });
    }
    seen.add(field.key);
    out.push(field);
  }
  return out;
}

export function getNestedValue(obj, dotKey) {
  const parts = String(dotKey).split('.');
  let cur = obj;
  for (const part of parts) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function setNestedValue(obj, dotKey, value) {
  const parts = String(dotKey).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (FORBIDDEN_KEYS.has(part)) return;
    if (!isPlainObject(cur[part])) cur[part] = {};
    cur = cur[part];
  }
  const leaf = parts[parts.length - 1];
  if (!FORBIDDEN_KEYS.has(leaf)) cur[leaf] = value;
}

/**
 * 结合 Schema 生成默认配置对象。
 */
export function buildDefaultConfig(schema = []) {
  const out = {};
  for (const field of schema) {
    setNestedValue(out, field.key, structuredClone(field.default));
  }
  return out;
}

/**
 * 将 UI 提交的 ******** 掩码秘密还原为当前已保存的原值。
 */
export function restoreConfigSecrets(incoming = {}, current = {}, schema = []) {
  const merged = sanitizePlainObject(incoming);
  for (const field of schema) {
    if (!field.sensitive && field.type !== 'secret') continue;
    const val = getNestedValue(merged, field.key);
    if (val === SECRET_MASK) {
      const existing = getNestedValue(current, field.key);
      setNestedValue(merged, field.key, existing !== undefined ? existing : '');
    }
  }
  return merged;
}

/**
 * 面向 GUI / 日志脱敏配置中的敏感字段。
 */
export function redactConfigSecrets(config = {}, schema = []) {
  const cloned = sanitizePlainObject(config);
  for (const field of schema) {
    if (!field.sensitive && field.type !== 'secret') continue;
    const val = getNestedValue(cloned, field.key);
    if (val !== undefined && val !== null && String(val) !== '') {
      setNestedValue(cloned, field.key, SECRET_MASK);
    }
  }
  return cloned;
}

/**
 * 按 Schema 严格校验并归一化配置值。
 * 返回 { ok: true, config } 或 { ok: false, errors, errorPayload }。
 */
export function validateProviderConfig(inputConfig = {}, schema = [], { providerId = '' } = {}) {
  const source = isPlainObject(inputConfig) ? inputConfig : {};
  const output = sanitizePlainObject(source);
  const errors = [];

  for (const field of schema) {
    let raw = getNestedValue(source, field.key);
    if (raw === undefined) {
      raw = structuredClone(field.default);
    }
    if (field.required && (raw === undefined || raw === null || raw === '' || (Array.isArray(raw) && raw.length === 0))) {
      errors.push({ key: field.key, label: field.label, reason: `必填项「${field.label}」不能为空` });
      continue;
    }

    if (field.type === 'string' || field.type === 'secret' || field.type === 'path') {
      if (typeof raw !== 'string') {
        if (raw === null || raw === undefined) raw = '';
        else {
          errors.push({ key: field.key, label: field.label, reason: `「${field.label}」必须是字符串` });
          continue;
        }
      }
      const str = field.type === 'secret' ? raw : raw.trim();
      if (field.minLength !== undefined && str.length > 0 && str.length < field.minLength) {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」长度不能少于 ${field.minLength} 个字符` });
        continue;
      }
      if (field.maxLength !== undefined && str.length > field.maxLength) {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」长度不能超过 ${field.maxLength} 个字符` });
        continue;
      }
      if (field.pattern && str.length > 0 && !(new RegExp(field.pattern).test(str))) {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」格式不合法` });
        continue;
      }
      if (field.type === 'path' && str.includes('\0')) {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」包含非法空字符` });
        continue;
      }
      setNestedValue(output, field.key, str);
      continue;
    }

    if (field.type === 'number' || field.type === 'integer') {
      const num = typeof raw === 'number' ? raw : (raw === '' ? Number.NaN : Number(raw));
      if (!Number.isFinite(num)) {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」必须是有效数值` });
        continue;
      }
      if (field.type === 'integer' && !Number.isInteger(num)) {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」必须是整数` });
        continue;
      }
      if (field.min !== undefined && num < field.min) {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」不能小于 ${field.min}` });
        continue;
      }
      if (field.max !== undefined && num > field.max) {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」不能大于 ${field.max}` });
        continue;
      }
      setNestedValue(output, field.key, num);
      continue;
    }

    if (field.type === 'boolean') {
      if (typeof raw !== 'boolean') {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」必须是布尔值` });
        continue;
      }
      setNestedValue(output, field.key, raw);
      continue;
    }

    if (field.type === 'select') {
      const val = String(raw ?? '');
      const allowed = field.options.map((opt) => opt.value);
      if (!allowed.includes(val)) {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」只能选择：${allowed.join(' / ')}` });
        continue;
      }
      setNestedValue(output, field.key, val);
      continue;
    }

    if (field.type === 'list') {
      const list = Array.isArray(raw)
        ? raw.map((x) => String(x ?? '').trim()).filter(Boolean)
        : (typeof raw === 'string' ? raw.split(/[,，]/).map((x) => x.trim()).filter(Boolean) : null);
      if (!list) {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」必须是字符串列表` });
        continue;
      }
      setNestedValue(output, field.key, list.slice(0, 200));
      continue;
    }

    if (field.type === 'object') {
      if (!isPlainObject(raw)) {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」必须是 JSON 对象` });
        continue;
      }
      const serialized = JSON.stringify(raw);
      if (serialized.length > 65_536) {
        errors.push({ key: field.key, label: field.label, reason: `「${field.label}」对象体积超过 64KB 限制` });
        continue;
      }
      setNestedValue(output, field.key, sanitizePlainObject(raw));
    }
  }

  if (errors.length > 0) {
    const missingReq = errors.some((e) => e.reason.includes('不能为空'));
    return {
      ok: false,
      errors,
      errorPayload: createErrorPayload({
        code: missingReq ? 'MPP_CONFIG_MISSING_REQUIRED' : 'MPP_CONFIG_INVALID',
        type: ERROR_TYPES.CONFIG_ERROR,
        error: errors.map((e) => e.reason).join('；'),
        phase: 'configure',
        retryable: false,
        hint: '请按配置项说明修正参数后再保存',
        providerId,
        diagnostics: { invalidFields: errors },
      }),
    };
  }
  return { ok: true, config: output };
}

export function diffRequiresRestart(prevConfig = {}, nextConfig = {}, schema = []) {
  for (const field of schema) {
    if (!field.requiresRestart) continue;
    const before = JSON.stringify(getNestedValue(prevConfig, field.key));
    const after = JSON.stringify(getNestedValue(nextConfig, field.key));
    if (before !== after) return true;
  }
  return false;
}

// ── Provider Manifest 校验 ───────────────────────────────────────────────────

export function validateProviderManifest(raw, { dir = '', allowBuiltin = false } = {}) {
  if (!isPlainObject(raw)) {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      message: 'Provider manifest 必须是 JSON 对象',
      hint: '检查模块目录下的 manifest.json 是否损坏',
    });
  }
  const id = String(raw.id ?? '').trim();
  if (!PROVIDER_ID_RE.test(id) || RESERVED_PROVIDER_IDS.has(id)) {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      message: `非法 Provider ID "${id}"（需为 2~48 位小写字母、数字、下划线或连字符，且以字母开头）`,
    });
  }
  const name = String(raw.name ?? '').trim().slice(0, 80);
  if (!name) {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      providerId: id,
      message: `Provider "${id}" 缺少名称（name）`,
    });
  }
  const version = String(raw.version ?? '').trim();
  if (!parseSemver(version)) {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      providerId: id,
      message: `Provider "${id}" 的版本号 "${version}" 不是合法 SemVer`,
    });
  }
  const protocolVersion = String(raw.protocolVersion ?? '').trim();
  const compat = checkProtocolCompatibility(protocolVersion);
  if (!compat.compatible) {
    throw new MemoryProviderError({
      code: compat.code,
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      providerId: id,
      message: compat.reason,
      hint: `请升级该记忆模块以兼容 MPP ${MPP_PROTOCOL_VERSION}`,
    });
  }

  let author = { name: 'Unknown' };
  if (typeof raw.author === 'string' && raw.author.trim()) {
    author = { name: raw.author.trim().slice(0, 120) };
  } else if (isPlainObject(raw.author) && String(raw.author.name ?? '').trim()) {
    author = {
      name: String(raw.author.name).trim().slice(0, 120),
      ...(raw.author.email ? { email: String(raw.author.email).trim().slice(0, 120) } : {}),
      ...(raw.author.url ? { url: String(raw.author.url).trim().slice(0, 200) } : {}),
    };
  } else {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      providerId: id,
      message: `Provider "${id}" 必须声明有效的作者信息（author）`,
    });
  }

  const description = String(raw.description ?? '').trim().slice(0, 500);
  if (!description) {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      providerId: id,
      message: `Provider "${id}" 必须提供模块介绍（description）`,
    });
  }

  const transport = raw.transport === undefined ? 'esm' : String(raw.transport).trim().toLowerCase();
  if (transport !== 'esm' && transport !== 'stdio') {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      providerId: id,
      message: `Provider "${id}" 声明了不支持的运行传输方式 "${transport}"（仅支持 esm / stdio）`,
    });
  }

  const entry = String(raw.entry ?? '').trim();
  if (!entry || path.isAbsolute(entry) || entry.split(/[\\/]+/).includes('..') || entry.includes('\0')) {
    throw new MemoryProviderError({
      code: 'MPP_PERMISSION_DENIED',
      type: ERROR_TYPES.PERMISSION_ERROR,
      phase: 'register',
      providerId: id,
      message: `Provider "${id}" 的入口路径 "${entry}" 非法（禁止绝对路径与父目录穿越）`,
      hint: '入口文件必须位于模块目录内部',
    });
  }
  if (dir) {
    const absDir = path.resolve(dir);
    const absEntry = path.resolve(absDir, entry);
    if (!absEntry.startsWith(absDir + path.sep)) {
      throw new MemoryProviderError({
        code: 'MPP_PERMISSION_DENIED',
        type: ERROR_TYPES.PERMISSION_ERROR,
        phase: 'register',
        providerId: id,
        message: `Provider "${id}" 的入口文件越出模块根目录`,
      });
    }
  }

  let command = null;
  if (transport === 'stdio') {
    const rawCmd = isPlainObject(raw.command) ? raw.command : { runtime: 'node', args: [] };
    const runtime = String(rawCmd.runtime ?? 'node').trim().toLowerCase();
    if (!['node', 'python'].includes(runtime)) {
      throw new MemoryProviderError({
        code: 'MPP_PERMISSION_DENIED',
        type: ERROR_TYPES.PERMISSION_ERROR,
        phase: 'register',
        providerId: id,
        message: `Provider "${id}" 的 stdio 运行时 "${runtime}" 不在受控白名单内（仅允许 node / python）`,
        hint: '请使用受控运行时并通过 entry 指定模块内脚本',
      });
    }
    const args = Array.isArray(rawCmd.args)
      ? rawCmd.args.slice(0, 16).map((arg) => String(arg))
      : [];
    if (args.some((arg) => /[\r\n\0]/.test(arg))) {
      throw new MemoryProviderError({
        code: 'MPP_PERMISSION_DENIED',
        type: ERROR_TYPES.PERMISSION_ERROR,
        phase: 'register',
        providerId: id,
        message: `Provider "${id}" 的启动参数包含非法控制字符`,
      });
    }
    command = { runtime, args };
  }

  if (!Array.isArray(raw.capabilities)) {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      providerId: id,
      message: `Provider "${id}" 必须以数组形式声明 capabilities`,
    });
  }
  const declaredCaps = [...new Set(raw.capabilities.map((c) => String(c).trim()).filter(Boolean))];
  const capabilities = [];
  const extensions = [...new Set((Array.isArray(raw.extensions) ? raw.extensions : []).map((x) => String(x).trim()).filter(Boolean))];
  for (const cap of declaredCaps) {
    if (ALL_STANDARD_CAPABILITIES.includes(cap)) {
      capabilities.push(cap);
    } else if (EXTENSION_CAP_RE.test(cap)) {
      extensions.push(cap);
    } else {
      throw new MemoryProviderError({
        code: 'MPP_MANIFEST_INVALID',
        type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
        phase: 'register',
        providerId: id,
        message: `未知能力声明 "${cap}"（扩展能力请使用 ext.<vendor>.<name> 命名）`,
      });
    }
  }
  const missingRequired = REQUIRED_CAPABILITIES.filter((reqCap) => !capabilities.includes(reqCap));
  if (missingRequired.length > 0) {
    throw new MemoryProviderError({
      code: 'MPP_MANIFEST_INVALID',
      type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
      phase: 'register',
      providerId: id,
      message: `Provider "${id}" 缺少必需协议能力：${missingRequired.join(', ')}`,
      hint: `每个记忆模块至少需支持：${REQUIRED_CAPABILITIES.join(', ')}`,
    });
  }

  const configSchema = normalizeConfigSchema(raw.configSchema ?? []);
  const permissionsRaw = isPlainObject(raw.permissions) ? raw.permissions : {};
  const permissions = {
    storage: permissionsRaw.storage === 'remote' ? 'remote' : 'local',
    network: permissionsRaw.network === true || permissionsRaw.storage === 'remote',
    endpoints: Array.isArray(permissionsRaw.endpoints)
      ? permissionsRaw.endpoints.slice(0, 20).map((u) => String(u).trim()).filter(Boolean)
      : [],
  };

  const dependencies = Array.isArray(raw.dependencies)
    ? raw.dependencies.slice(0, 30).filter(isPlainObject).map((dep) => ({
      name: String(dep.name ?? '').trim().slice(0, 80),
      kind: ['npm', 'service', 'file', 'binary'].includes(dep.kind) ? dep.kind : 'npm',
      required: dep.required !== false,
      target: String(dep.target ?? '').trim().slice(0, 200),
      description: String(dep.description ?? '').trim().slice(0, 200),
    })).filter((dep) => dep.name)
    : [];

  return {
    id,
    name,
    version,
    protocolVersion,
    protocolWarning: compat.warning || '',
    author,
    license: String(raw.license ?? 'MIT').trim().slice(0, 40) || 'MIT',
    description,
    transport,
    entry,
    command,
    builtin: allowBuiltin && raw.builtin === true,
    capabilities,
    extensions: [...new Set(extensions)],
    environment: isPlainObject(raw.environment)
      ? {
        ...(raw.environment.node ? { node: String(raw.environment.node).trim() } : {}),
        ...(Array.isArray(raw.environment.platforms) ? { platforms: raw.environment.platforms.map(String) } : {}),
      }
      : {},
    dependencies,
    permissions,
    configVersion: Math.max(1, Math.round(Number(raw.configVersion) || 1)),
    configSchema,
    dir: dir ? path.resolve(dir) : '',
  };
}

/**
 * 检查 Manifest 中声明的本地依赖（npm 包或必要文件）是否就绪。
 */
export function checkProviderDependencies(manifest, { resolveFromDir = process.cwd() } = {}) {
  const missing = [];
  for (const dep of manifest.dependencies ?? []) {
    if (!dep.required) continue;
    if (dep.kind === 'npm') {
      const candidatePkg = path.join(resolveFromDir, 'node_modules', ...dep.name.split('/'), 'package.json');
      const localPkg = manifest.dir ? path.join(manifest.dir, 'node_modules', ...dep.name.split('/'), 'package.json') : '';
      if (!fs.existsSync(candidatePkg) && (!localPkg || !fs.existsSync(localPkg))) {
        missing.push({ name: dep.name, kind: dep.kind, description: dep.description || `缺少必需 npm 依赖 ${dep.name}` });
      }
    } else if (dep.kind === 'file' && dep.target) {
      const base = manifest.dir || resolveFromDir;
      const target = path.resolve(base, dep.target);
      if (!target.startsWith(path.resolve(base) + path.sep) || !fs.existsSync(target)) {
        missing.push({ name: dep.name, kind: dep.kind, description: dep.description || `缺少必需文件 ${dep.target}` });
      }
    }
  }
  return {
    ok: missing.length === 0,
    missing,
  };
}

// ── 标准业务数据结构归一化与校验 ──────────────────────────────────────────────

export function normalizeIsoTimestamp(value, fallbackMs = Date.now()) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

export function sanitizeIdentifier(value, fallback = 'default', maxLen = 80) {
  const clean = String(value ?? '').trim().replace(/[\r\n\0]/g, '').slice(0, maxLen);
  return clean || fallback;
}

export function computeDeterministicEventId({ agentId, sessionId, timestamp, text, senderId, sourceId }) {
  const seed = sourceId
    ? `src|${agentId}|${sourceId}`
    : `evt|${agentId}|${sessionId}|${senderId || ''}|${String(timestamp).slice(0, 10)}|${text}`;
  const digest = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24);
  return `evt_${digest}`;
}

export function normalizeWriteInput(raw = {}, { defaultAgentId = 'default', now = Date.now() } = {}) {
  if (!isPlainObject(raw)) {
    throw new MemoryProviderError({
      code: 'MPP_WRITE_INVALID',
      type: ERROR_TYPES.STORAGE_ERROR,
      phase: 'write',
      message: '写入请求必须是对象',
    });
  }
  const contentRaw = isPlainObject(raw.content)
    ? raw.content
    : {
      text: typeof raw.content === 'string' ? raw.content : (raw.text ?? ''),
      title: raw.title ?? '',
      replyText: raw.replyText ?? '',
    };
  const text = scrubSecretsInText(contentRaw.text ?? raw.text ?? '', 4000);
  const title = scrubSecretsInText(contentRaw.title ?? raw.title ?? '', 120);
  const replyText = scrubSecretsInText(contentRaw.replyText ?? raw.botReply ?? '', 2000);
  if (!text && !title) {
    throw new MemoryProviderError({
      code: 'MPP_WRITE_EMPTY',
      type: ERROR_TYPES.STORAGE_ERROR,
      phase: 'write',
      message: '记忆内容（content.text）不能为空',
      hint: '传入非空文本后再写入记忆',
    });
  }
  const agentId = sanitizeIdentifier(raw.agentId, defaultAgentId, 64);
  const sessionId = sanitizeIdentifier(raw.sessionId ?? raw.relations?.conversationKey ?? raw.conversationKey ?? 'default', 'default', 120);
  const timestamp = normalizeIsoTimestamp(raw.timestamp ?? raw.at ?? raw.createdAt, now);
  const provRaw = isPlainObject(raw.provenance) ? raw.provenance : {};
  const platform = sanitizeIdentifier(provRaw.platform ?? raw.platform ?? 'shared', 'shared', 32).toLowerCase();
  const scopeCandidate = String(raw.scope ?? platform).trim().toLowerCase();
  const scope = VALID_SCOPES.includes(scopeCandidate) ? scopeCandidate : 'agent';
  const eventTypeCandidate = String(raw.eventType ?? raw.kind ?? 'dialogue').trim().toLowerCase();
  const eventType = VALID_EVENT_TYPES.includes(eventTypeCandidate) ? eventTypeCandidate : 'dialogue';

  const provenance = {
    platform,
    channel: String(provRaw.channel ?? raw.groupName ?? '').trim().slice(0, 80),
    senderId: String(provRaw.senderId ?? raw.senderId ?? '').trim().slice(0, 64),
    senderName: String(provRaw.senderName ?? raw.sender ?? raw.speaker ?? '').trim().slice(0, 64),
    isOwner: Boolean(provRaw.isOwner ?? raw.isOwner),
    isSelf: Boolean(provRaw.isSelf ?? raw.isSelf),
    sourceId: String(provRaw.sourceId ?? raw.sourceId ?? '').trim().slice(0, 120),
  };

  const relRaw = isPlainObject(raw.relations) ? raw.relations : {};
  const relations = {
    conversationKey: String(relRaw.conversationKey ?? raw.conversationKey ?? sessionId).trim().slice(0, 120),
    groupId: String(relRaw.groupId ?? raw.groupId ?? '').trim().slice(0, 64),
    replyToEventId: String(relRaw.replyToEventId ?? '').trim().slice(0, 80),
    mergedFrom: Array.isArray(relRaw.mergedFrom) ? relRaw.mergedFrom.map(String).slice(0, 30) : [],
  };

  const eventId = sanitizeIdentifier(
    raw.eventId || computeDeterministicEventId({
      agentId,
      sessionId,
      timestamp,
      text: text || title,
      senderId: provenance.senderId,
      sourceId: provenance.sourceId,
    }),
    '',
    96,
  );
  const memoryId = raw.memoryId
    ? sanitizeIdentifier(raw.memoryId, '', 96)
    : `mem_${crypto.createHash('sha1').update(`${agentId}|${eventId}`).digest('hex').slice(0, 20)}`;

  const importanceRaw = Number(raw.importance);
  const scaledImportance = Number.isFinite(importanceRaw) && importanceRaw > 0 && importanceRaw < 1
    ? importanceRaw * 100
    : importanceRaw;
  const importance = Number.isFinite(scaledImportance)
    ? Math.max(1, Math.min(100, Math.round(scaledImportance)))
    : (provenance.isOwner ? 75 : 50);

  const metadata = sanitizePlainObject(raw.metadata ?? {});
  if (JSON.stringify(metadata).length > 16_384) {
    throw new MemoryProviderError({
      code: 'MPP_WRITE_INVALID',
      type: ERROR_TYPES.STORAGE_ERROR,
      phase: 'write',
      message: '记忆 metadata 超过 16KB 上限',
    });
  }

  return deepWellFormed({
    memoryId,
    eventId,
    agentId,
    sessionId,
    timestamp,
    eventType,
    scope,
    content: {
      title: title || sliceHead(text.replace(/\s+/g, ' '), 40),
      text,
      ...(replyText ? { replyText } : {}),
    },
    provenance,
    relations,
    importance,
    pinned: raw.pinned === true,
    tags: Array.isArray(raw.tags)
      ? [...new Set(raw.tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 20)
      : [platform],
    metadata,
  });
}

export function normalizeMemoryRecord(raw = {}, { defaultAgentId = 'default' } = {}) {
  const nowIso = new Date().toISOString();
  const content = isPlainObject(raw.content)
    ? {
      title: String(raw.content.title ?? raw.title ?? '').slice(0, 120),
      text: String(raw.content.text ?? raw.text ?? '').slice(0, 4000),
      ...(raw.content.replyText || raw.botReply ? { replyText: String(raw.content.replyText ?? raw.botReply).slice(0, 2000) } : {}),
    }
    : {
      title: String(raw.title ?? '').slice(0, 120),
      text: String(raw.text ?? '').slice(0, 4000),
      ...(raw.botReply ? { replyText: String(raw.botReply).slice(0, 2000) } : {}),
    };
  const agentId = sanitizeIdentifier(raw.agentId, defaultAgentId, 64);
  const sessionId = sanitizeIdentifier(raw.sessionId ?? raw.relations?.conversationKey ?? raw.conversationKey ?? 'default', 'default', 120);
  const createdAt = normalizeIsoTimestamp(raw.createdAt ?? raw.timestamp);
  const updatedAt = normalizeIsoTimestamp(raw.updatedAt ?? createdAt);
  return deepWellFormed({
    memoryId: sanitizeIdentifier(raw.memoryId ?? raw.id, `mem_${crypto.randomUUID().slice(0, 12)}`, 96),
    eventId: sanitizeIdentifier(raw.eventId ?? raw.id, `evt_${crypto.randomUUID().slice(0, 12)}`, 96),
    agentId,
    sessionId,
    scope: VALID_SCOPES.includes(raw.scope) ? raw.scope : 'agent',
    eventType: VALID_EVENT_TYPES.includes(raw.eventType) ? raw.eventType : 'dialogue',
    createdAt,
    updatedAt,
    lastAccessedAt: raw.lastAccessedAt ? normalizeIsoTimestamp(raw.lastAccessedAt) : updatedAt,
    version: Math.max(1, Math.round(Number(raw.version) || 1)),
    status: ['active', 'archived', 'decayed', 'deleted'].includes(raw.status) ? raw.status : 'active',
    clarity: ['vivid', 'clear', 'fuzzy', 'trace', 'forgotten'].includes(raw.clarity) ? raw.clarity : 'clear',
    importance: Math.max(1, Math.min(100, Math.round(Number(raw.importance) || 50))),
    pinned: raw.pinned === true,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String).slice(0, 20) : [],
    content,
    provenance: {
      platform: String(raw.provenance?.platform ?? raw.platform ?? 'shared').slice(0, 32),
      channel: String(raw.provenance?.channel ?? raw.groupName ?? '').slice(0, 80),
      senderId: String(raw.provenance?.senderId ?? raw.senderId ?? '').slice(0, 64),
      senderName: String(raw.provenance?.senderName ?? raw.speaker ?? '').slice(0, 64),
      isOwner: Boolean(raw.provenance?.isOwner ?? raw.isOwner),
      isSelf: Boolean(raw.provenance?.isSelf ?? raw.isSelf),
      sourceId: String(raw.provenance?.sourceId ?? raw.sourceId ?? '').slice(0, 120),
    },
    relations: {
      conversationKey: String(raw.relations?.conversationKey ?? raw.conversationKey ?? sessionId).slice(0, 120),
      groupId: String(raw.relations?.groupId ?? raw.groupId ?? '').slice(0, 64),
      replyToEventId: String(raw.relations?.replyToEventId ?? '').slice(0, 80),
      mergedFrom: Array.isArray(raw.relations?.mergedFrom ?? raw.mergedFrom) ? (raw.relations?.mergedFrom ?? raw.mergedFrom).map(String).slice(0, 30) : [],
    },
    metadata: sanitizePlainObject(raw.metadata ?? {}),
    _normalizedAt: nowIso,
  });
}

export function normalizeQueryRequest(raw = {}, { defaultAgentId = 'default' } = {}) {
  const req = isPlainObject(raw) ? raw : {};
  const platform = req.platform ? String(req.platform).trim().toLowerCase() : '';
  let scopes = Array.isArray(req.scopes)
    ? req.scopes.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
    : (req.scope ? [String(req.scope).trim().toLowerCase()] : []);
  // 跨平台硬隐私边界：B站检索未显式允许时只可见 bili 与 shared
  if (platform === 'bili') {
    scopes = scopes.length
      ? scopes.filter((s) => s === 'bili' || s === 'shared')
      : ['bili', 'shared'];
  }
  return {
    query: String(req.query ?? '').trim().slice(0, 500),
    agentId: sanitizeIdentifier(req.agentId, defaultAgentId, 64),
    sessionId: req.sessionId ? sanitizeIdentifier(req.sessionId, '', 120) : '',
    scopes,
    platform,
    speaker: req.speaker ? String(req.speaker).trim().slice(0, 64) : '',
    tags: Array.isArray(req.tags) ? req.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 20) : [],
    pinnedOnly: req.pinnedOnly === true,
    minImportance: Number.isFinite(Number(req.minImportance)) ? Math.max(0, Math.min(100, Number(req.minImportance))) : 0,
    minScore: Number.isFinite(Number(req.minScore)) ? Math.max(0, Math.min(1, Number(req.minScore))) : 0,
    since: req.since ? normalizeIsoTimestamp(req.since) : '',
    until: req.until ? normalizeIsoTimestamp(req.until) : '',
    includeArchived: req.includeArchived === true,
    limit: Math.max(1, Math.min(200, Math.round(Number(req.limit) || 20))),
    offset: Math.max(0, Math.round(Number(req.offset) || 0)),
    sortBy: ['relevance', 'time', 'importance'].includes(req.sortBy) ? req.sortBy : (req.query ? 'relevance' : 'time'),
  };
}

export function normalizeDeleteFilter(raw = {}, { defaultAgentId = 'default' } = {}) {
  const filter = typeof raw === 'string' ? { memoryId: raw } : (isPlainObject(raw) ? raw : {});
  const agentId = sanitizeIdentifier(filter.agentId, defaultAgentId, 64);
  const memoryId = filter.memoryId ? sanitizeIdentifier(filter.memoryId, '', 96) : '';
  const rawIds = Array.isArray(filter.ids) ? filter.ids : (Array.isArray(filter.memoryIds) ? filter.memoryIds : []);
  const ids = rawIds.map((id) => sanitizeIdentifier(id, '', 96)).filter(Boolean);
  const sessionId = filter.sessionId ? sanitizeIdentifier(filter.sessionId, '', 120) : '';
  const scope = filter.scope ? String(filter.scope).trim().toLowerCase() : '';
  const before = filter.before ? normalizeIsoTimestamp(filter.before) : '';
  const confirmAll = filter.confirmAll === true;
  const dryRun = filter.dryRun === true;

  if (!memoryId && ids.length === 0 && !sessionId && !scope && !before && !confirmAll) {
    throw new MemoryProviderError({
      code: 'MPP_DELETE_SCOPE_REQUIRED',
      type: ERROR_TYPES.STORAGE_ERROR,
      phase: 'delete',
      message: '拒绝执行无范围限制的删除操作',
      hint: '请至少指定 memoryId、ids、sessionId、scope、before 之一，或显式传入 confirmAll: true 清空当前 Agent 记忆',
    });
  }
  return { agentId, memoryId, ids, sessionId, scope, before, confirmAll, dryRun };
}

export function normalizeContextRequest(raw = {}, { defaultAgentId = 'default' } = {}) {
  const req = isPlainObject(raw) ? raw : {};
  const platform = String(req.platform ?? 'qq').trim().toLowerCase();
  const sessionId = req.sessionId || req.conversationKey ? sanitizeIdentifier(req.sessionId ?? req.conversationKey, '', 120) : '';
  let scopes = Array.isArray(req.scopes)
    ? req.scopes.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
    : (req.scope ? [String(req.scope).trim().toLowerCase()] : []);
  if (platform === 'bili') {
    scopes = scopes.length
      ? scopes.filter((s) => s === 'bili' || s === 'shared')
      : ['bili', 'shared'];
  }
  return {
    agentId: sanitizeIdentifier(req.agentId, defaultAgentId, 64),
    sessionId,
    conversationKey: sessionId,
    platform,
    ...(scopes.length === 1 ? { scope: scopes[0] } : {}),
    scopes,
    query: String(req.query ?? '').trim().slice(0, 500),
    maxChars: Math.max(100, Math.min(12_000, Math.round(Number(req.maxChars) || 1800))),
    runtimeSharing: isPlainObject(req.runtimeSharing) ? req.runtimeSharing : undefined,
  };
}

/**
 * 面向未单独实现 getContext() 的通用 Provider 的标准上下文块渲染器。
 */
export function renderStandardContextBlock(items = [], { maxChars = 1800, title = '【记忆召回】' } = {}) {
  if (!Array.isArray(items) || items.length === 0) return { promptBlock: '', truncated: false, itemCount: 0 };
  const lines = [];
  for (const item of items) {
    const rec = item?.record ?? item;
    const date = String(rec?.createdAt ?? '').slice(0, 10) || '未知日期';
    const text = String(rec?.content?.text ?? rec?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const reply = rec?.content?.replyText ? `（回复：${sliceHead(String(rec.content.replyText).replace(/\s+/g, ' '), 60)}）` : '';
    lines.push(`- [${date}] ${sliceHead(text, 140)}${reply}`);
  }
  if (!lines.length) return { promptBlock: '', truncated: false, itemCount: 0 };
  let truncated = false;
  let used = [...lines];
  let block = `${title}\n${used.join('\n')}`;
  while (block.length > maxChars && used.length > 1) {
    used.pop();
    truncated = true;
    block = `${title}\n${used.join('\n')}`;
  }
  if (block.length > maxChars) {
    truncated = true;
    block = `${sliceHead(block, Math.max(1, maxChars - 1))}…`;
  }
  return { promptBlock: block, truncated, itemCount: used.length };
}
