/**
 * 插件宿主侧 Memory Management Layer 服务与 HTTP 路由处理器。
 *
 * 职责：
 *   1. 将通用 MemoryProviderManager 挂载到插件状态目录（~/.dsh/dsh-z-connector）；
 *   2. 与合体配置（unified.memoryProviders / unified.memory.mode / memoryCard / vectorMemory）保持双向同步；
 *   3. 当活动模块为第三方自定义 Provider 时，自动从共享 memory-inbox.jsonl 与 bili-memory.json
 *      增量摄取对话事件，并生成按平台/会话隔离的提示词缓存文件，使桥接进程、B站调度器与桌宠无需硬编码任何特定模块；
 *   4. 暴露结构化 `/dsh-z-connector/api/memory-providers` 管理接口（发现、切换、动态配置、启停、健康检查、本地安装与归档卸载）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BACKUP_DIR, QQBOT_ROOT, QQ_STATE_DIR, STATE_DIR, maskPath } from './paths.js';
import { activeMemoryPaths, activePlatformStateDir, readCurrentCharacter } from '../../../src/character-persona.js';
import { json, readBody } from './http-guard.js';
import { isPlainObject, readUnified, saveUnified, writeJsonAtomic, writeTextAtomic } from './store.js';
import { DEFAULT_PROVIDER_ID, MemoryProviderManager, VECTOR_PROVIDER_ID } from '../../../src/memory-provider-manager.js';

const CUSTOM_SYNC_INTERVAL_MS = 60_000;
const MAX_INGESTED_KEYS = 5000;

export const CUSTOM_PROMPT_QQ_FILE = 'active-provider-prompt-qq.md';
export const CUSTOM_PROMPT_BILI_FILE = 'active-provider-prompt-bili.md';
export const CUSTOM_PROMPT_PET_FILE = 'active-provider-prompt-pet.md';
export const CUSTOM_PROMPT_QQ_GROUPS_FILE = 'active-provider-prompt-qq-groups.json';

function readJsonSafe(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function stableEventHash(prefix, obj) {
  const raw = JSON.stringify(obj);
  return `${prefix}_${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 24)}`;
}

export function isCustomProviderId(providerId) {
  const id = String(providerId ?? '').trim();
  return Boolean(id && id !== DEFAULT_PROVIDER_ID && id !== VECTOR_PROVIDER_ID);
}

/**
 * 创建可独立测试的宿主记忆模块管理服务实例。
 */
export function createMemoryProviderHostService(options = {}) {
  const stateDir = path.resolve(String(options.stateDir || STATE_DIR));
  const backupDir = path.resolve(String(options.backupDir || BACKUP_DIR));
  const qqbotRoot = path.resolve(String(options.qqbotRoot || QQBOT_ROOT));
  const log = typeof options.log === 'function' ? options.log : () => {};
  const getMemoryPaths = typeof options.getMemoryPaths === 'function' ? options.getMemoryPaths : () => activeMemoryPaths();
  const getBiliStateDir = typeof options.getBiliStateDir === 'function'
    ? options.getBiliStateDir
    : () => activePlatformStateDir(QQ_STATE_DIR);
  const getAgentId = typeof options.getAgentId === 'function'
    ? options.getAgentId
    : () => readCurrentCharacter()?.id || 'default';
  const getUnified = typeof options.getUnified === 'function' ? options.getUnified : () => readUnified().config;
  const persistUnified = typeof options.persistUnified === 'function' ? options.persistUnified : (patch) => saveUnified(patch);

  const manager = new MemoryProviderManager({
    stateDir,
    providersDir: options.providersDir || path.join(stateDir, 'memory-providers'),
    dataRootDir: options.dataRootDir || path.join(stateDir, 'memory-providers-data'),
    backupDir,
    resolveDepsRoot: qqbotRoot,
    getCharacterDir: () => getMemoryPaths().dir,
    getAgentId,
    callTimeoutMs: options.callTimeoutMs,
    failureThreshold: options.failureThreshold,
    circuitCooldownMs: options.circuitCooldownMs,
    onLog: log,
  });

  let syncChain = Promise.resolve();

  /**
   * 将合体层配置同步到内置 Provider 与活动指针（不覆盖第三方模块独立配置）。
   */
  function syncFromUnified() {
    manager.discoverLocalProviders();
    let unified = {};
    try { unified = getUnified() ?? {}; } catch {}

    // 同步内置 narrative-card 关键配置（严格对齐 narrative-memory-provider.manifest.json 的 configSchema）
    const narrativeEntry = manager.registry.get(DEFAULT_PROVIDER_ID);
    if (narrativeEntry && isPlainObject(unified.memoryCard)) {
      const mc = unified.memoryCard;
      const curInject = isPlainObject(narrativeEntry.config?.injectMaxChars) ? narrativeEntry.config.injectMaxChars : {};
      narrativeEntry.config = {
        ...narrativeEntry.config,
        ...(Number.isFinite(Number(mc.maxRecords)) ? { maxRecords: Number(mc.maxRecords) } : {}),
        ...(Number.isFinite(Number(mc.maxChars)) ? { maxChars: Number(mc.maxChars) } : {}),
        ...(Number.isFinite(Number(mc.warnChars)) ? { warnChars: Number(mc.warnChars) } : {}),
        injectMaxChars: {
          ...curInject,
          ...(Number.isFinite(Number(mc.injectMaxChars?.qq)) ? { qq: Number(mc.injectMaxChars.qq) } : {}),
          ...(Number.isFinite(Number(mc.injectMaxChars?.bili)) ? { bili: Number(mc.injectMaxChars.bili) } : {}),
        },
        ...(Number.isFinite(Number(mc.recentDays)) ? { recentDays: Number(mc.recentDays) } : {}),
        ...(Number.isFinite(Number(mc.fuzzyAfterDays)) ? { fuzzyAfterDays: Number(mc.fuzzyAfterDays) } : {}),
        ...(Number.isFinite(Number(mc.forgetAfterDays)) ? { forgetAfterDays: Number(mc.forgetAfterDays) } : {}),
        ...(typeof mc.autoCompact === 'boolean' ? { autoCompact: mc.autoCompact } : {}),
        ...(typeof mc.includeQqInBili === 'boolean' ? { includeQqInBili: mc.includeQqInBili } : {}),
      };
    }

    // 同步内置 local-vector 关键配置（严格对齐 vector-memory-provider.manifest.json 的 configSchema）
    const vectorEntry = manager.registry.get(VECTOR_PROVIDER_ID);
    if (vectorEntry && isPlainObject(unified.vectorMemory)) {
      const vm = unified.vectorMemory;
      vectorEntry.config = {
        ...vectorEntry.config,
        ...(vm.provider === 'cloud' || vm.provider === 'local' ? { provider: vm.provider } : {}),
        ...(typeof vm.model === 'string' && vm.model ? { model: vm.model } : {}),
        ...(typeof vm.modelSpace === 'string' && vm.modelSpace ? { modelSpace: vm.modelSpace } : {}),
        ...(typeof vm.cloudModel === 'string' ? { cloudModel: vm.cloudModel } : {}),
        ...(typeof vm.cloudModelSpace === 'string' ? { cloudModelSpace: vm.cloudModelSpace } : {}),
        ...(typeof vm.serviceUrl === 'string' ? { serviceUrl: vm.serviceUrl } : {}),
        ...(typeof vm.discoveryFile === 'string' ? { discoveryFile: vm.discoveryFile } : {}),
        ...(typeof vm.token === 'string' && vm.token ? { token: vm.token } : {}),
        ...(Number.isFinite(Number(vm.topK)) ? { topK: Number(vm.topK) } : {}),
        ...(Number.isFinite(Number(vm.minScore)) ? { minScore: Number(vm.minScore) } : {}),
        ...(Number.isFinite(Number(vm.injectMaxChars)) ? { injectMaxChars: Number(vm.injectMaxChars) } : {}),
        ...(Number.isFinite(Number(vm.maxRecords)) ? { maxRecords: Number(vm.maxRecords) } : {}),
        ...(Number.isFinite(Number(vm.timeoutMs)) ? { timeoutMs: Number(vm.timeoutMs) } : {}),
      };
    }

    // 同步活动 Provider ID
    const desiredActive = typeof unified.memoryProviders?.active === 'string' && unified.memoryProviders.active
      ? unified.memoryProviders.active
      : (unified.memory?.mode === 'vector' ? VECTOR_PROVIDER_ID : DEFAULT_PROVIDER_ID);
    if (manager.registry.has(desiredActive)) {
      manager.activeProviderId = desiredActive;
    } else if (!manager.registry.has(manager.activeProviderId)) {
      manager.activeProviderId = DEFAULT_PROVIDER_ID;
    }
  }

  function projectBuiltinConfigToUnified(providerId, cfg) {
    if (!isPlainObject(cfg)) return;
    if (providerId === DEFAULT_PROVIDER_ID) {
      const injectQq = cfg.injectMaxChars?.qq ?? cfg.injectMaxCharsQq;
      const injectBili = cfg.injectMaxChars?.bili ?? cfg.injectMaxCharsBili;
      persistUnified({
        memoryCard: {
          ...(Number.isFinite(Number(cfg.maxRecords)) ? { maxRecords: Number(cfg.maxRecords) } : {}),
          ...(Number.isFinite(Number(cfg.maxChars)) ? { maxChars: Number(cfg.maxChars) } : {}),
          ...(Number.isFinite(Number(cfg.warnChars)) ? { warnChars: Number(cfg.warnChars) } : {}),
          ...((Number.isFinite(Number(injectQq)) || Number.isFinite(Number(injectBili))) ? {
            injectMaxChars: {
              ...(Number.isFinite(Number(injectQq)) ? { qq: Number(injectQq) } : {}),
              ...(Number.isFinite(Number(injectBili)) ? { bili: Number(injectBili) } : {}),
            },
          } : {}),
          ...(Number.isFinite(Number(cfg.recentDays)) ? { recentDays: Number(cfg.recentDays) } : {}),
          ...(Number.isFinite(Number(cfg.fuzzyAfterDays)) ? { fuzzyAfterDays: Number(cfg.fuzzyAfterDays) } : {}),
          ...(Number.isFinite(Number(cfg.forgetAfterDays)) ? { forgetAfterDays: Number(cfg.forgetAfterDays) } : {}),
          ...(typeof cfg.autoCompact === 'boolean' ? { autoCompact: cfg.autoCompact } : {}),
          ...(typeof cfg.includeQqInBili === 'boolean' ? { includeQqInBili: cfg.includeQqInBili } : {}),
        },
      });
    } else if (providerId === VECTOR_PROVIDER_ID) {
      persistUnified({
        vectorMemory: {
          ...(cfg.provider === 'cloud' || cfg.provider === 'local' ? { provider: cfg.provider } : {}),
          ...(typeof cfg.model === 'string' && cfg.model ? { model: cfg.model } : {}),
          ...(typeof cfg.modelSpace === 'string' && cfg.modelSpace ? { modelSpace: cfg.modelSpace } : {}),
          ...(typeof cfg.cloudModel === 'string' ? { cloudModel: cfg.cloudModel } : {}),
          ...(typeof cfg.cloudModelSpace === 'string' ? { cloudModelSpace: cfg.cloudModelSpace } : {}),
          ...(typeof cfg.serviceUrl === 'string' ? { serviceUrl: cfg.serviceUrl } : {}),
          ...(typeof cfg.discoveryFile === 'string' ? { discoveryFile: cfg.discoveryFile } : {}),
          ...(typeof cfg.token === 'string' ? { token: cfg.token } : {}),
          ...(Number.isFinite(Number(cfg.topK)) ? { topK: Number(cfg.topK) } : {}),
          ...(Number.isFinite(Number(cfg.minScore)) ? { minScore: Number(cfg.minScore) } : {}),
          ...(Number.isFinite(Number(cfg.injectMaxChars)) ? { injectMaxChars: Number(cfg.injectMaxChars) } : {}),
          ...(Number.isFinite(Number(cfg.maxRecords)) ? { maxRecords: Number(cfg.maxRecords) } : {}),
          ...(Number.isFinite(Number(cfg.timeoutMs)) ? { timeoutMs: Number(cfg.timeoutMs) } : {}),
        },
      });
    }
  }

  function readInboxEvents() {
    const paths = getMemoryPaths();
    const out = [];
    for (const file of [`${paths.inbox}.1`, paths.inbox]) {
      try {
        const raw = fs.readFileSync(file, 'utf8');
        for (const line of raw.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try { out.push(JSON.parse(trimmed)); } catch {}
        }
      } catch {}
    }
    return out.slice(-2000);
  }

  function readBiliEvents() {
    const file = path.join(getBiliStateDir(), 'bili-memory.json');
    const raw = readJsonSafe(file, null);
    return Array.isArray(raw?.entries) ? raw.entries.slice(-500) : [];
  }

  /**
   * 当第三方 Provider 处于活动态时，增量摄取 inbox + B站记忆，并刷新跨进程上下文注入块。
   */
  function syncCustomProviderOutputs() {
    const task = async () => {
      syncFromUnified();
      const activeId = manager.activeProviderId;
      const memDir = getMemoryPaths().dir;
      if (!isCustomProviderId(activeId)) {
        return { ok: true, skipped: 'builtin-active', activeProviderId: activeId };
      }

      const init = await manager.initializeProvider(activeId);
      if (!init.ok) return init;

      const agentId = getAgentId() || 'default';
      const cursorFile = path.join(
        manager.dataRootDir,
        activeId,
        `host-ingest-${agentId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`,
      );
      const cursor = readJsonSafe(cursorFile, { seen: [], sessionKeys: [] });
      const seenSet = new Set(Array.isArray(cursor?.seen) ? cursor.seen : []);
      const sessionKeySet = new Set(Array.isArray(cursor?.sessionKeys) ? cursor.sessionKeys : []);
      let ingested = 0;

      for (const ev of readInboxEvents()) {
        const text = String(ev?.text ?? '').trim();
        if (!text) continue;
        const platform = String(ev.platform || 'qq');
        const derivedSessionId = String(ev.conversationKey || (ev.groupId ? `group:${ev.groupId}` : ''));
        const eventId = stableEventHash('inbox', {
          at: ev.at,
          platform,
          key: derivedSessionId,
          sender: ev.sender || '',
          text,
        });
        if (derivedSessionId && platform === 'qq') sessionKeySet.add(derivedSessionId);
        if (seenSet.has(eventId)) continue;
        const writeRes = await manager.write({
          eventId,
          agentId,
          sessionId: derivedSessionId || (platform === 'pet' ? 'pet:default' : ''),
          platform,
          scope: platform === 'pet' ? 'pet' : (ev.kind === 'group' || derivedSessionId.startsWith('group:') ? 'group' : 'private'),
          eventType: ev.isSelf ? 'self_reply' : 'dialogue',
          content: text,
          speaker: String(ev.sender || ''),
          isOwner: ev.isOwner === true,
          isSelf: ev.isSelf === true,
          importance: ev.isOwner ? 0.85 : (ev.direct ? 0.7 : 0.55),
          timestamp: ev.at ? new Date(Number(ev.at)).toISOString() : new Date().toISOString(),
          source: { channel: 'memory-inbox', groupId: String(ev.groupId || ''), groupName: String(ev.groupName || '') },
        });
        if (writeRes?.ok !== false) {
          seenSet.add(eventId);
          ingested += 1;
        }
      }

      for (const item of readBiliEvents()) {
        const text = String(item?.summary || item?.text || item?.title || '').trim();
        if (!text) continue;
        const eventId = stableEventHash('bili', { at: item.at || item.time, bvid: item.bvid || '', text });
        if (seenSet.has(eventId)) continue;
        const writeRes = await manager.write({
          eventId,
          agentId,
          sessionId: 'bili-public',
          platform: 'bili',
          scope: 'bili',
          eventType: 'observation',
          content: text,
          speaker: '',
          importance: 0.65,
          timestamp: item.at ? new Date(item.at).toISOString() : new Date().toISOString(),
          source: { channel: 'bili-memory', bvid: String(item.bvid || '') },
        });
        if (writeRes?.ok !== false) {
          seenSet.add(eventId);
          ingested += 1;
        }
      }

      const seenArr = [...seenSet].slice(-MAX_INGESTED_KEYS);
      const sessionKeys = [...sessionKeySet].slice(-200);
      writeJsonAtomic(cursorFile, {
        version: 1,
        agentId,
        seen: seenArr,
        sessionKeys,
        updatedAt: new Date().toISOString(),
      });

      // 生成跨进程提示词快照（QQ 默认私密+共享 / QQ 按会话隔离 / B站公开 / 桌宠专属）
      fs.mkdirSync(memDir, { recursive: true });
      const [qqCtx, biliCtx, petCtx] = await Promise.all([
        manager.getContext({ agentId, platform: 'qq', scopes: ['private', 'shared'], maxChars: 2200 }),
        manager.getContext({ agentId, platform: 'bili', scopes: ['bili', 'shared'], maxChars: 1400 }),
        manager.getContext({ agentId, platform: 'pet', scopes: ['pet', 'shared'], maxChars: 1600 }),
      ]);
      const blocks = {};
      for (const sKey of sessionKeys) {
        const scope = sKey.startsWith('group:') ? 'group' : 'private';
        const ctxRes = await manager.getContext({ agentId, sessionId: sKey, platform: 'qq', scopes: [scope], maxChars: 2200 });
        if (ctxRes?.ok !== false && ctxRes?.promptBlock) {
          blocks[sKey] = String(ctxRes.promptBlock);
        }
      }
      writeTextAtomic(path.join(memDir, CUSTOM_PROMPT_QQ_FILE), String(qqCtx?.promptBlock || ''));
      writeTextAtomic(path.join(memDir, CUSTOM_PROMPT_BILI_FILE), String(biliCtx?.promptBlock || ''));
      writeTextAtomic(path.join(memDir, CUSTOM_PROMPT_PET_FILE), String(petCtx?.promptBlock || ''));
      writeJsonAtomic(path.join(memDir, CUSTOM_PROMPT_QQ_GROUPS_FILE), {
        version: 1,
        providerId: activeId,
        updatedAt: new Date().toISOString(),
        blocks,
      });

      return {
        ok: true,
        providerId: activeId,
        ingested,
        qqChars: String(qqCtx?.promptBlock || '').length,
        biliChars: String(biliCtx?.promptBlock || '').length,
        petChars: String(petCtx?.promptBlock || '').length,
        sessionBlocks: Object.keys(blocks).length,
      };
    };

    const next = syncChain.then(task, task);
    syncChain = next.catch(() => {});
    return next;
  }

  function startTimer() {
    syncFromUnified();
    if (process.env.DSH_Z_CONNECTOR_DISABLE_MEMORY_TIMER === '1') {
      return { started: false, stop() {} };
    }
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      try {
        if (isCustomProviderId(manager.activeProviderId)) {
          await syncCustomProviderOutputs();
        }
      } catch (err) {
        log(`[memory-providers] 定时同步异常：${err?.message ?? err}`);
      }
    };
    const initial = setTimeout(() => { void tick(); }, 9_000);
    initial.unref?.();
    const interval = setInterval(() => { void tick(); }, CUSTOM_SYNC_INTERVAL_MS);
    interval.unref?.();
    return {
      started: true,
      stop() {
        stopped = true;
        clearTimeout(initial);
        clearInterval(interval);
      },
    };
  }

  function describeForUi() {
    syncFromUnified();
    const desc = manager.describeAll();
    return {
      ...desc,
      providersDir: maskPath(desc.providersDir),
    };
  }

  function overviewSummary() {
    syncFromUnified();
    const desc = manager.describeAll();
    const activeItem = desc.providers.find((p) => p.id === desc.activeProviderId) || null;
    return {
      protocolVersion: desc.protocolVersion,
      activeProviderId: desc.activeProviderId,
      activeName: activeItem?.name || desc.activeProviderId,
      state: activeItem?.state || 'registered',
      totalProviders: desc.providers.length,
      customProviders: desc.providers.filter((p) => !p.builtin).length,
      discoveryErrors: desc.discoveryErrors.length,
    };
  }

  async function handleHttp(req, res) {
    if (req.method === 'GET') {
      json(res, 200, describeForUi());
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, {
        ok: false,
        code: 'MPP_METHOD_NOT_ALLOWED',
        error: '只支持 GET / POST 请求',
        hint: '查询列表使用 GET，执行管理动作使用 POST',
      });
      return;
    }

    let body = {};
    try {
      body = JSON.parse((await readBody(req)) || '{}');
    } catch {
      json(res, 400, {
        ok: false,
        code: 'MPP_BAD_JSON',
        error: '请求体不是合法的 JSON 对象',
        hint: '检查请求负载格式是否为有效 JSON',
      });
      return;
    }

    syncFromUnified();
    const action = String(body?.action ?? '').trim();

    if (action === 'discover' || action === 'list') {
      manager.discoverLocalProviders();
      json(res, 200, describeForUi());
      return;
    }

    if (action === 'switch') {
      const targetId = String(body?.providerId ?? '').trim();
      const switched = await manager.switchProvider(targetId, {
        allowDegraded: body?.allowDegraded !== false,
      });
      if (switched.ok) {
        persistUnified({
          memoryProviders: { active: targetId },
          memory: { mode: targetId === VECTOR_PROVIDER_ID ? 'vector' : 'narrative' },
        });
        if (isCustomProviderId(targetId)) {
          await syncCustomProviderOutputs().catch((err) => log(`[memory-providers] 切换后首轮同步警告：${err?.message ?? err}`));
        }
      }
      json(res, 200, { ...switched, snapshot: describeForUi() });
      return;
    }

    if (action === 'configure') {
      const targetId = String(body?.providerId ?? '').trim();
      const updated = await manager.configureProvider(targetId, body?.config ?? {}, {
        remoteAuthorized: typeof body?.remoteAuthorized === 'boolean' ? body.remoteAuthorized : undefined,
      });
      if (updated.ok) {
        const entry = manager.registry.get(targetId);
        if (entry?.manifest?.builtin) {
          projectBuiltinConfigToUnified(targetId, entry.config);
        } else if (isCustomProviderId(targetId) && manager.activeProviderId === targetId) {
          await syncCustomProviderOutputs().catch(() => {});
        }
      }
      json(res, 200, { ...updated, snapshot: describeForUi() });
      return;
    }

    if (action === 'toggle' || action === 'set-enabled') {
      const resToggle = await manager.setProviderEnabled(body?.providerId, body?.enabled === true, {
        remoteAuthorized: typeof body?.remoteAuthorized === 'boolean' ? body.remoteAuthorized : undefined,
      });
      json(res, 200, { ...resToggle, snapshot: describeForUi() });
      return;
    }

    if (action === 'initialize') {
      const resInit = await manager.initializeProvider(body?.providerId || manager.activeProviderId);
      json(res, 200, { ...resInit, snapshot: describeForUi() });
      return;
    }

    if (action === 'close') {
      const resClose = await manager.closeProvider(body?.providerId, { reason: 'gui' });
      json(res, 200, { ...resClose, snapshot: describeForUi() });
      return;
    }

    if (action === 'health') {
      const resHealth = await manager.checkHealth(body?.providerId || manager.activeProviderId);
      json(res, 200, { ...resHealth, snapshot: describeForUi() });
      return;
    }

    if (action === 'install') {
      const resInstall = manager.installFromDirectory(body?.sourceDir, {
        overwrite: body?.overwrite === true,
      });
      json(res, 200, { ...resInstall, snapshot: describeForUi() });
      return;
    }

    if (action === 'uninstall') {
      const resUninstall = await manager.uninstallProvider(body?.providerId);
      json(res, 200, { ...resUninstall, snapshot: describeForUi() });
      return;
    }

    if (action === 'sync') {
      const resSync = await syncCustomProviderOutputs();
      json(res, 200, { ...resSync, snapshot: describeForUi() });
      return;
    }

    if (action === 'query') {
      const resQuery = await manager.query(body?.request ?? body);
      json(res, 200, resQuery);
      return;
    }

    if (action === 'write') {
      const resWrite = await manager.write(body?.input ?? body);
      if (resWrite?.ok !== false && isCustomProviderId(manager.activeProviderId)) {
        await syncCustomProviderOutputs().catch(() => {});
      }
      json(res, 200, resWrite);
      return;
    }

    if (action === 'update') {
      const resUpdate = await manager.update(body?.memoryId, body?.patch ?? {}, body?.options ?? {});
      if (resUpdate?.ok !== false && isCustomProviderId(manager.activeProviderId)) {
        await syncCustomProviderOutputs().catch(() => {});
      }
      json(res, 200, resUpdate);
      return;
    }

    if (action === 'delete') {
      const resDelete = await manager.delete(body?.filter ?? body);
      if (resDelete?.ok !== false && isCustomProviderId(manager.activeProviderId)) {
        await syncCustomProviderOutputs().catch(() => {});
      }
      json(res, 200, resDelete);
      return;
    }

    if (action === 'context') {
      const resCtx = await manager.getContext(body?.request ?? body);
      json(res, 200, resCtx);
      return;
    }

    if (action === 'export') {
      const resExport = await manager.exportData(body?.filter ?? {});
      json(res, 200, resExport);
      return;
    }

    json(res, 400, {
      ok: false,
      code: 'MPP_UNKNOWN_ACTION',
      error: `未知的记忆模块操作：${action || '(空)'}`,
      hint: '支持的动作：discover / switch / configure / toggle / initialize / close / health / install / uninstall / sync / query / write / update / delete / context / export',
    });
  }

  /**
   * 角色切换或快照回档后重载当前活动 Provider，确保其绑定到新角色的 characterDir / agentId，
   * 若当前使用第三方模块则立即刷新新角色的跨进程提示词快照。
   */
  async function reloadForCharacterSwitch() {
    await syncChain.catch(() => {});
    syncFromUnified();
    const activeId = manager.activeProviderId;
    const entry = manager.registry.get(activeId);
    if (entry?.instance) {
      await manager.closeProvider(activeId, { reason: 'character-switch' });
      await manager.initializeProvider(activeId).catch((err) => {
        log(`[memory-providers] 切换角色后重载模块失败：${err?.message ?? err}`);
      });
    }
    if (isCustomProviderId(activeId)) {
      return syncCustomProviderOutputs();
    }
    return { ok: true, reloaded: activeId };
  }

  return {
    manager,
    syncFromUnified,
    syncCustomProviderOutputs,
    reloadForCharacterSwitch,
    startTimer,
    describeForUi,
    overviewSummary,
    handleHttp,
    idle: () => syncChain.catch(() => {}),
    closeAll: () => manager.closeAll(),
  };
}
