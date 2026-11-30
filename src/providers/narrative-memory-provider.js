/**
 * 默认内置 Memory Provider：叙事记忆卡 + 全量归档（id: "narrative-card"）。
 *
 * 严格遵循 Memory Provider Protocol (MPP v1.0) 标准接口，不设任何私有后门：
 *   - 底层复用经过生产验证的本地 JSON 衰减记忆卡 + Append-only JSONL 全量归档引擎；
 *   - 物理隔离不同 Agent（agentId）的数据目录，逻辑隔离不同会话（sessionId）与平台作用域（scope）；
 *   - 支持完整生命周期与 CRUD（write / query / update / delete / getContext / startSession / endSession / exportData）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLARITY_ORDER,
  archiveDecayedToFull,
  compactMemoryCard,
  createEmptyCard,
  fullMemoryCardStatus,
  loadMemoryCard,
  maintainMemoryCard,
  memoryCardStatus,
  normalizeMemoryCardConfig,
  readAllFullRecords,
  recallFullMemory,
   redactForMemory,
  refreshInitialState,
  renderMemoryCard,
  resolveMemoryCardPaths,
  saveFullMemoryCard,
  saveMemoryCardOutputs,
} from '../memory-card.js';
import {
  ERROR_TYPES,
  MemoryProviderError,
  isPlainObject,
  normalizeContextRequest,
  normalizeDeleteFilter,
  normalizeMemoryRecord,
  normalizeQueryRequest,
  normalizeWriteInput,
  sanitizePlainObject,
} from '../memory-provider-protocol.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const manifest = JSON.parse(
  fs.readFileSync(path.join(HERE, 'narrative-memory-provider.manifest.json'), 'utf8'),
);

function safeAgentSegment(agentId) {
  const clean = String(agentId ?? 'default').trim().replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 64);
  return clean || 'default';
}

function lexicalMatchScore(query, text) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return 1;
  const hay = String(text ?? '').toLowerCase();
  if (hay.includes(q)) return 1;
  const tokens = q.split(/[^a-z0-9\u4e00-\u9fa5]+/).filter(Boolean);
  const grams = new Set();
  for (const tok of tokens) {
    if (/[\u4e00-\u9fa5]/.test(tok) && tok.length >= 2) {
      for (let i = 0; i + 2 <= tok.length; i += 1) grams.add(tok.slice(i, i + 2));
    } else {
      grams.add(tok);
    }
  }
  if (grams.size === 0) return 0;
  let hits = 0;
  for (const g of grams) if (hay.includes(g)) hits += 1;
  return hits / grams.size;
}

function cardRecordToMppRecord(rec, agentId) {
  const metaExtra = isPlainObject(rec.mppMeta) ? rec.mppMeta : {};
  return normalizeMemoryRecord({
    memoryId: rec.id,
    eventId: rec.mppEventId || rec.sourceId || rec.id,
    agentId,
    sessionId: rec.conversationKey || (rec.groupId ? `group:${rec.groupId}` : (rec.private ? 'private' : 'default')),
    scope: rec.scope || 'qq',
    eventType: rec.mppEventType || (rec.manual ? 'manual' : (rec.isSelf ? 'self_reply' : 'dialogue')),
    createdAt: rec.createdAt,
    updatedAt: rec.mppUpdatedAt || rec.lastSeenAt || rec.createdAt,
    lastAccessedAt: rec.lastSeenAt || rec.createdAt,
    version: Number(rec.mppVersion) || 1,
    status: rec.clarity === 'forgotten' ? 'decayed' : 'active',
    clarity: rec.clarity,
    importance: rec.importance,
    pinned: rec.pinned === true,
    tags: rec.tags,
    content: {
      title: rec.title,
      text: rec.text,
      ...(rec.botReply ? { replyText: rec.botReply } : {}),
    },
    provenance: {
      platform: rec.platform,
      channel: rec.groupName || '',
      senderId: rec.mppSenderId || '',
      senderName: rec.speaker || '',
      isOwner: Array.isArray(rec.tags) && rec.tags.includes('owner'),
      isSelf: rec.isSelf === true,
      sourceId: rec.sourceId || '',
    },
    relations: {
      conversationKey: rec.conversationKey || '',
      groupId: rec.groupId || '',
      mergedFrom: rec.mergedFrom || [],
    },
    metadata: {
      ...metaExtra,
      isInitial: rec.isInitial === true,
      firstMet: rec.firstMet === true,
    },
  }, { defaultAgentId: agentId });
}

function writeAtomicJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function createProvider() {
  let initialized = false;
  let baseDataDir = '';
  let primaryCharacterDir = '';
  let primaryAgentId = 'default';
  let config = normalizeMemoryCardConfig({});
  let logger = { info() {}, warn() {}, error() {} };
  const activeSessions = new Map();
  let writeChain = Promise.resolve();

  function serializeWrite(fn) {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  }

  function ensureReady(phase = 'runtime') {
    if (!initialized) {
      throw new MemoryProviderError({
        code: 'MPP_PROVIDER_CLOSED',
        type: ERROR_TYPES.PROVIDER_UNAVAILABLE,
        phase,
        retryable: true,
        providerId: manifest.id,
        message: 'narrative-card 模块尚未初始化或已关闭',
        hint: '请先执行 initialize() 后再调用记忆接口',
      });
    }
  }

  /**
   * 解析指定 Agent 的物理存储路径：
   *   - 主角色（或默认 Agent 且提供了 characterDir）直接映射到现有角色 memory/ 目录，零迁移兼容存量数据；
   *   - 其他任意 agentId 隔离到 <baseDataDir>/agents/<agentId>/，保证严格多 Agent 物理隔离。
   */
  function pathsForAgent(agentId) {
    const aid = String(agentId || primaryAgentId || 'default').trim() || 'default';
    if (primaryCharacterDir && (aid === primaryAgentId || aid === 'default')) {
      return resolveMemoryCardPaths(primaryCharacterDir);
    }
    const agentDir = path.join(baseDataDir, 'agents', safeAgentSegment(aid));
    return resolveMemoryCardPaths(agentDir);
  }

  /**
   * 由于 normalizeCard() 只保留固定字段，扩展元数据（eventId 幂等索引、version、metadata）
   * 存储在同目录的 `mpp-index.json` 伴随索引中，既不污染原 `memory-card.json` 格式，又完整支持协议字段。
   */
  function mppIndexPath(paths) {
    return path.join(paths.dir, 'mpp-index.json');
  }

  function readMppIndex(paths) {
    try {
      const raw = JSON.parse(fs.readFileSync(mppIndexPath(paths), 'utf8'));
      return {
        events: isPlainObject(raw?.events) ? raw.events : {},
        records: isPlainObject(raw?.records) ? raw.records : {},
      };
    } catch {
      return { events: {}, records: {} };
    }
  }

  function saveMppIndex(paths, index) {
    writeAtomicJson(mppIndexPath(paths), {
      version: 1,
      updatedAt: new Date().toISOString(),
      events: index.events,
      records: index.records,
    });
  }

  function backupCardBeforeDestructive(paths, label = 'before-delete') {
    if (!fs.existsSync(paths.json)) return '';
    const backupDir = path.join(paths.dir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(backupDir, `memory-card-${label}-${stamp}.json`);
    fs.copyFileSync(paths.json, dest);
    return dest;
  }

  function enrichCardRecord(rec, mppIndex) {
    const ext = mppIndex.records[rec.id];
    if (!ext) return rec;
    return {
      ...rec,
      mppEventId: ext.eventId || rec.id,
      mppEventType: ext.eventType || 'dialogue',
      mppVersion: Number(ext.version) || 1,
      mppUpdatedAt: ext.updatedAt || rec.lastSeenAt,
      mppSenderId: ext.senderId || '',
      mppMeta: isPlainObject(ext.metadata) ? ext.metadata : {},
    };
  }

  return {
    manifest,

    async register() {
      return { ok: true, providerId: manifest.id, protocolVersion: manifest.protocolVersion };
    },

    async initialize(ctx = {}) {
      baseDataDir = path.resolve(String(ctx.dataDir || path.join(process.cwd(), 'state', 'memory-providers', manifest.id)));
      primaryCharacterDir = ctx.characterDir ? path.resolve(String(ctx.characterDir)) : '';
      primaryAgentId = String(ctx.agentId || 'default').trim() || 'default';
      config = normalizeMemoryCardConfig(ctx.config ?? {});
      if (ctx.logger) logger = ctx.logger;
      try {
        fs.mkdirSync(baseDataDir, { recursive: true });
        if (primaryCharacterDir) fs.mkdirSync(primaryCharacterDir, { recursive: true });
      } catch (error) {
        throw new MemoryProviderError({
          code: 'MPP_INIT_FAILED',
          type: ERROR_TYPES.INIT_ERROR,
          phase: 'initialize',
          providerId: manifest.id,
          message: `创建叙事记忆存储目录失败：${error?.message ?? error}`,
          hint: '检查本地磁盘权限与目录路径是否可写',
        });
      }
      initialized = true;
      logger.info('narrative-card initialized', { agentId: primaryAgentId });
      return {
        ok: true,
        status: 'ready',
        metadata: {
          storage: 'json+jsonl',
          primaryAgentId,
        },
      };
    },

    async configure(nextConfig = {}) {
      ensureReady('configure');
      config = normalizeMemoryCardConfig({ ...config, ...nextConfig });
      return { ok: true, applied: true, requiresRestart: false };
    },

    async healthCheck() {
      const start = Date.now();
      if (!initialized) {
        return {
          ok: false,
          status: 'unhealthy',
          latencyMs: Date.now() - start,
          checkedAt: new Date().toISOString(),
          details: { message: 'Provider 未初始化' },
        };
      }
      try {
        const paths = pathsForAgent(primaryAgentId);
        fs.mkdirSync(paths.dir, { recursive: true });
        const card = loadMemoryCard(paths) || createEmptyCard();
        const st = memoryCardStatus(card, config);
        const fullSt = fullMemoryCardStatus(paths, config);
        return {
          ok: true,
          status: st.level >= 3 ? 'degraded' : 'healthy',
          latencyMs: Date.now() - start,
          checkedAt: new Date().toISOString(),
          details: {
            activeRecords: card.records.length,
            archivedRecords: fullSt.records,
            chars: st.chars,
            percent: st.percent,
            levelLabel: st.levelLabel,
          },
        };
      } catch (error) {
        return {
          ok: false,
          status: 'unhealthy',
          latencyMs: Date.now() - start,
          checkedAt: new Date().toISOString(),
          details: { message: String(error?.message ?? error) },
        };
      }
    },

    async startSession(sessionCtx = {}) {
      ensureReady('startSession');
      const agentId = String(sessionCtx.agentId || primaryAgentId || 'default');
      const sessionId = String(sessionCtx.sessionId || 'default');
      const key = `${agentId}::${sessionId}`;
      const startedAt = new Date().toISOString();
      activeSessions.set(key, {
        agentId,
        sessionId,
        platform: String(sessionCtx.platform || 'qq'),
        startedAt,
      });
      const ctxRes = await this.getContext({
        agentId,
        sessionId,
        platform: sessionCtx.platform || 'qq',
        maxChars: sessionCtx.platform === 'bili' ? config.injectMaxChars.bili : config.injectMaxChars.qq,
      });
      return {
        ok: true,
        agentId,
        sessionId,
        startedAt,
        contextBlock: ctxRes.promptBlock,
      };
    },

    async endSession(sessionCtx = {}) {
      ensureReady('endSession');
      const agentId = String(sessionCtx.agentId || primaryAgentId || 'default');
      const sessionId = String(sessionCtx.sessionId || 'default');
      activeSessions.delete(`${agentId}::${sessionId}`);
      let persisted = false;
      if (sessionCtx.summary && String(sessionCtx.summary).trim()) {
        await this.write({
          agentId,
          sessionId,
          eventType: 'episode',
          scope: sessionCtx.platform === 'bili' ? 'bili' : 'qq',
          content: {
            title: `会话小结（${sessionId}）`,
            text: String(sessionCtx.summary).trim(),
          },
          provenance: {
            platform: String(sessionCtx.platform || 'qq'),
            isSelf: true,
          },
          importance: 55,
          tags: ['session-summary'],
        });
        persisted = true;
      }
      return {
        ok: true,
        agentId,
        sessionId,
        persisted,
        endedAt: new Date().toISOString(),
      };
    },

    async write(rawInput = {}) {
      ensureReady('write');
      const input = normalizeWriteInput(rawInput, { defaultAgentId: primaryAgentId });
      return serializeWrite(async () => {
        const paths = pathsForAgent(input.agentId);
        fs.mkdirSync(paths.dir, { recursive: true });
        const card = loadMemoryCard(paths) || createEmptyCard();
        const mppIndex = readMppIndex(paths);

        // 1. 严格事件级幂等去重
        const existingId = mppIndex.events[input.eventId];
        if (existingId) {
          const hit = card.records.find((r) => r.id === existingId);
          if (hit) {
            const enriched = enrichCardRecord(hit, mppIndex);
            return {
              ok: true,
              memoryId: hit.id,
              eventId: input.eventId,
              status: 'deduplicated',
              record: cardRecordToMppRecord(enriched, input.agentId),
            };
          }
        }
        if (input.provenance.sourceId && card.records.some((r) => r.sourceId === input.provenance.sourceId)) {
          const hit = card.records.find((r) => r.sourceId === input.provenance.sourceId);
          const enriched = enrichCardRecord(hit, mppIndex);
          return {
            ok: true,
            memoryId: hit.id,
            eventId: input.eventId,
            status: 'deduplicated',
            record: cardRecordToMppRecord(enriched, input.agentId),
          };
        }

        const nowMs = Date.parse(input.timestamp) || Date.now();
        const cardScope = ['qq', 'bili', 'shared', 'pet'].includes(input.scope)
          ? input.scope
          : (input.provenance.platform === 'bili' ? 'bili' : (input.provenance.platform === 'pet' ? 'pet' : 'qq'));
        const cardPlatform = ['qq', 'bili', 'shared', 'pet'].includes(input.provenance.platform)
          ? input.provenance.platform
          : (cardScope === 'bili' ? 'bili' : (cardScope === 'pet' ? 'pet' : 'qq'));

        const cleanText = redactForMemory(input.content.text, { scope: cardScope, maxChars: 1200 });
        const cleanTitle = redactForMemory(input.content.title || cleanText.slice(0, 36), { scope: cardScope, maxChars: 80 });
        const tags = [...new Set([
          ...input.tags,
          ...(input.provenance.isOwner ? ['owner'] : []),
          ...(input.eventType === 'manual' ? ['manual'] : []),
        ])].slice(0, 12);

        const isPrivate = input.scope === 'private'
          || String(input.sessionId).startsWith('private:')
          || cardPlatform === 'pet';
        const groupId = input.relations.groupId
          || (/^group:(\d+)$/.exec(input.sessionId)?.[1] ?? '');

        const newCardRecord = {
          id: input.memoryId,
          source: input.eventType === 'manual' ? 'manual' : `${cardPlatform}-${input.provenance.isOwner ? 'owner' : (input.provenance.isSelf ? 'self' : 'msg')}`,
          sourceId: input.provenance.sourceId || input.eventId,
          platform: cardPlatform,
          scope: cardScope,
          kind: input.eventType,
          title: cleanTitle,
          text: cleanText,
          detail: '',
          tags,
          importance: input.importance,
          importanceReasons: input.provenance.isOwner ? ['owner'] : [],
          emotional: 0,
          pinned: input.pinned === true,
          anchor: input.pinned === true,
          clarity: input.pinned || input.provenance.isOwner ? 'vivid' : 'clear',
          createdAt: new Date(nowMs).toISOString(),
          lastSeenAt: new Date(nowMs).toISOString(),
          decaySteps: 0,
          recallCount: 0,
          speaker: input.provenance.senderName || (input.provenance.isOwner ? '主人' : ''),
          groupId,
          groupName: input.provenance.channel || '',
          private: isPrivate,
          manual: input.eventType === 'manual',
          sensitive: false,
          fullArchivedAt: '',
          botReply: input.content.replyText ? redactForMemory(input.content.replyText, { scope: cardScope, maxChars: 600 }) : '',
          isSelf: input.provenance.isSelf === true,
          conversationKey: input.relations.conversationKey || input.sessionId,
          initialTier: '',
          initialProbability: 0,
          isInitial: false,
          firstMet: false,
          mergedFrom: input.relations.mergedFrom || [],
        };

        card.records.push(newCardRecord);
        card.stats.ingested = (Number(card.stats.ingested) || 0) + 1;
        card.stats.lastIngestAt = new Date(nowMs).toISOString();
        refreshInitialState(card);

        // 超出活跃卡条数上限时先归档到全量 JSONL，再裁剪活跃卡最旧非置顶项
        archiveDecayedToFull(paths, card, config, nowMs);
        if (card.records.length > config.maxRecords) {
          const pinned = card.records.filter((r) => r.pinned || r.firstMet);
          const unpinned = card.records.filter((r) => !r.pinned && !r.firstMet);
          const keepCount = Math.max(0, config.maxRecords - pinned.length);
          card.records = [...pinned, ...unpinned.slice(-keepCount)];
        }
        card.updatedAt = new Date().toISOString();

        mppIndex.events[input.eventId] = newCardRecord.id;
        mppIndex.records[newCardRecord.id] = {
          eventId: input.eventId,
          eventType: input.eventType,
          version: 1,
          updatedAt: card.updatedAt,
          senderId: input.provenance.senderId || '',
          metadata: sanitizePlainObject(input.metadata),
        };

        saveMemoryCardOutputs(paths, card, config, nowMs);
        saveFullMemoryCard(paths, config, nowMs);
        saveMppIndex(paths, mppIndex);

        const enriched = enrichCardRecord(newCardRecord, mppIndex);
        return {
          ok: true,
          memoryId: newCardRecord.id,
          eventId: input.eventId,
          status: 'created',
          record: cardRecordToMppRecord(enriched, input.agentId),
        };
      });
    },

    async writeBatch(items = []) {
      ensureReady('write');
      if (!Array.isArray(items)) {
        throw new MemoryProviderError({
          code: 'MPP_WRITE_INVALID',
          type: ERROR_TYPES.STORAGE_ERROR,
          phase: 'write',
          providerId: manifest.id,
          message: 'writeBatch 需要传入数组',
        });
      }
      let created = 0;
      let deduplicated = 0;
      const results = [];
      for (const item of items) {
        const res = await this.write(item);
        if (res.status === 'created') created += 1;
        else if (res.status === 'deduplicated') deduplicated += 1;
        results.push(res);
      }
      return { ok: true, created, deduplicated, failed: 0, results };
    },

    async query(rawReq = {}) {
      ensureReady('query');
      const started = Date.now();
      const req = normalizeQueryRequest(rawReq, { defaultAgentId: primaryAgentId });
      const paths = pathsForAgent(req.agentId);
      const card = loadMemoryCard(paths) || createEmptyCard();
      const mppIndex = readMppIndex(paths);

      const byId = new Map();
      for (const rec of card.records) {
        if (rec.clarity === 'forgotten' && !req.includeArchived) continue;
        byId.set(rec.id, enrichCardRecord(rec, mppIndex));
      }
      if (req.includeArchived) {
        const archived = req.query
          ? recallFullMemory(paths, req.query, { limit: 200 })
          : (readAllFullRecords(paths, { maxBytes: 8 * 1024 * 1024 }) ?? []);
        for (const arc of archived) {
          if (!byId.has(arc.id)) {
            byId.set(arc.id, enrichCardRecord({ ...arc, clarity: 'vivid' }, mppIndex));
          }
        }
      }

      const sinceMs = req.since ? Date.parse(req.since) : 0;
      const untilMs = req.until ? Date.parse(req.until) : Number.POSITIVE_INFINITY;
      const scored = [];

      for (const rawRec of byId.values()) {
        if (rawRec.sensitive && req.platform) continue;
        const mppRec = cardRecordToMppRecord(rawRec, req.agentId);
        // 会话级隔离
        if (req.sessionId && mppRec.sessionId !== req.sessionId && mppRec.relations.conversationKey !== req.sessionId) {
          continue;
        }
        // 作用域与跨平台隐私边界
        if (req.scopes.length > 0 && !req.scopes.includes(mppRec.scope)) {
          continue;
        }
        if (req.platform === 'bili' && mppRec.scope !== 'bili' && mppRec.scope !== 'shared' && !config.includeQqInBili) {
          continue;
        }
        if (req.pinnedOnly && !mppRec.pinned) continue;
        if (mppRec.importance < req.minImportance) continue;
        if (req.speaker && !mppRec.provenance.senderName.toLowerCase().includes(req.speaker.toLowerCase())) continue;
        if (req.tags.length > 0 && !req.tags.every((tag) => mppRec.tags.includes(tag))) continue;

        const createdMs = Date.parse(mppRec.createdAt) || 0;
        if (createdMs < sinceMs || createdMs > untilMs) continue;

        const lex = lexicalMatchScore(req.query, `${mppRec.content.title} ${mppRec.content.text} ${mppRec.content.replyText || ''}`);
        if (req.query && lex <= 0) continue;
        const impFactor = mppRec.importance / 100;
        const score = req.query
          ? Math.min(1, Number((0.75 * lex + 0.25 * impFactor).toFixed(4)))
          : Number((0.6 * impFactor + 0.4).toFixed(4));
        if (score < req.minScore) continue;

        scored.push({
          record: mppRec,
          score,
          matchType: req.query ? (lex >= 1 ? 'exact' : 'lexical') : 'filter',
        });
      }

      if (req.sortBy === 'time') {
        scored.sort((a, b) => (Date.parse(b.record.createdAt) || 0) - (Date.parse(a.record.createdAt) || 0));
      } else if (req.sortBy === 'importance') {
        scored.sort((a, b) => (b.record.importance - a.record.importance) || ((Date.parse(b.record.createdAt) || 0) - (Date.parse(a.record.createdAt) || 0)));
      } else {
        scored.sort((a, b) => (b.score - a.score) || ((Date.parse(b.record.createdAt) || 0) - (Date.parse(a.record.createdAt) || 0)));
      }

      const paged = scored.slice(req.offset, req.offset + req.limit);
      return {
        ok: true,
        providerId: manifest.id,
        total: scored.length,
        offset: req.offset,
        limit: req.limit,
        tookMs: Date.now() - started,
        items: paged,
      };
    },

    async update(memoryId, patch = {}, options = {}) {
      ensureReady('update');
      const id = String(memoryId ?? '').trim();
      if (!id || !isPlainObject(patch)) {
        throw new MemoryProviderError({
          code: 'MPP_STORAGE_FAILED',
          type: ERROR_TYPES.STORAGE_ERROR,
          phase: 'update',
          providerId: manifest.id,
          message: 'update 需要提供有效的 memoryId 与 patch 对象',
        });
      }
      const agentId = String(options?.agentId || primaryAgentId || 'default').trim() || 'default';
      return serializeWrite(async () => {
        const paths = pathsForAgent(agentId);
        const card = loadMemoryCard(paths);
        if (!card) {
          throw new MemoryProviderError({
            code: 'MPP_RECORD_NOT_FOUND',
            type: ERROR_TYPES.STORAGE_ERROR,
            phase: 'update',
            providerId: manifest.id,
            message: `记忆记录不存在：${id}`,
          });
        }
        const rec = card.records.find((r) => r.id === id);
        if (!rec) {
          throw new MemoryProviderError({
            code: 'MPP_RECORD_NOT_FOUND',
            type: ERROR_TYPES.STORAGE_ERROR,
            phase: 'update',
            providerId: manifest.id,
            message: `记忆记录不存在：${id}`,
          });
        }
        const mppIndex = readMppIndex(paths);
        const ext = mppIndex.records[id] || { eventId: rec.id, eventType: 'dialogue', version: 1, metadata: {} };
        const currentVersion = Number(ext.version) || 1;
        if (options?.expectedVersion !== undefined && Number(options.expectedVersion) !== currentVersion) {
          throw new MemoryProviderError({
            code: 'MPP_VERSION_CONFLICT',
            type: ERROR_TYPES.STORAGE_ERROR,
            phase: 'update',
            retryable: true,
            providerId: manifest.id,
            message: `记忆版本冲突：期望版本 ${options.expectedVersion}，实际版本 ${currentVersion}`,
            hint: '请重新查询最新记录后再提交修改',
          });
        }

        if (isPlainObject(patch.content)) {
          if (patch.content.text !== undefined) {
            rec.text = redactForMemory(patch.content.text, { scope: rec.scope, maxChars: 1200 });
          }
          if (patch.content.title !== undefined) {
            rec.title = redactForMemory(patch.content.title, { scope: rec.scope, maxChars: 80 });
          }
          if (patch.content.replyText !== undefined) {
            rec.botReply = redactForMemory(patch.content.replyText, { scope: rec.scope, maxChars: 600 });
          }
        } else if (typeof patch.content === 'string') {
          rec.text = redactForMemory(patch.content, { scope: rec.scope, maxChars: 1200 });
        } else {
          if (patch.text !== undefined) rec.text = redactForMemory(patch.text, { scope: rec.scope, maxChars: 1200 });
          if (patch.title !== undefined) rec.title = redactForMemory(patch.title, { scope: rec.scope, maxChars: 80 });
        }
        if (patch.importance !== undefined && Number.isFinite(Number(patch.importance))) {
          rec.importance = Math.max(1, Math.min(100, Math.round(Number(patch.importance))));
        }
        if (patch.pinned !== undefined) {
          rec.pinned = Boolean(patch.pinned);
          rec.anchor = rec.firstMet ? true : rec.pinned;
        }
        if (patch.clarity !== undefined && CLARITY_ORDER.includes(patch.clarity)) {
          rec.clarity = patch.clarity;
        }
        if (patch.status === 'decayed') {
          rec.clarity = 'forgotten';
        } else if (patch.status === 'active' && rec.clarity === 'forgotten') {
          rec.clarity = 'clear';
        }
        if (Array.isArray(patch.tags)) {
          rec.tags = [...new Set(patch.tags.map(String).filter(Boolean))].slice(0, 12);
        }

        const nowIso = new Date().toISOString();
        rec.lastSeenAt = nowIso;
        card.updatedAt = nowIso;
        const nextVersion = currentVersion + 1;
        mppIndex.records[id] = {
          ...ext,
          version: nextVersion,
          updatedAt: nowIso,
          metadata: isPlainObject(patch.metadata)
            ? { ...(isPlainObject(ext.metadata) ? ext.metadata : {}), ...sanitizePlainObject(patch.metadata) }
            : (ext.metadata || {}),
        };

        archiveDecayedToFull(paths, card, config);
        saveMemoryCardOutputs(paths, card, config);
        saveFullMemoryCard(paths, config);
        saveMppIndex(paths, mppIndex);

        const enriched = enrichCardRecord(rec, mppIndex);
        return {
          ok: true,
          memoryId: id,
          version: nextVersion,
          record: cardRecordToMppRecord(enriched, agentId),
        };
      });
    },

    async delete(rawFilter = {}) {
      ensureReady('delete');
      const filter = normalizeDeleteFilter(rawFilter, { defaultAgentId: primaryAgentId });
      return serializeWrite(async () => {
        const paths = pathsForAgent(filter.agentId);
        const card = loadMemoryCard(paths);
        if (!card || card.records.length === 0) {
          return {
            ok: true,
            deletedCount: 0,
            deletedIds: [],
            scopeSummary: `agent:${filter.agentId}`,
          };
        }

        const targetIds = new Set([
          ...(filter.memoryId ? [filter.memoryId] : []),
          ...filter.ids,
        ]);
        const beforeMs = filter.before ? Date.parse(filter.before) : 0;

        const toDelete = [];
        const kept = [];
        for (const rec of card.records) {
          let match = true;
          if (!filter.confirmAll) {
            if (targetIds.size > 0 && !targetIds.has(rec.id)) match = false;
            if (filter.sessionId && rec.conversationKey !== filter.sessionId) match = false;
            if (filter.scope && rec.scope !== filter.scope) match = false;
            if (filter.before && (Date.parse(rec.createdAt) || 0) >= beforeMs) match = false;
          }
          if (match) toDelete.push(rec);
          else kept.push(rec);
        }

        if (toDelete.length === 0) {
          return {
            ok: true,
            deletedCount: 0,
            deletedIds: [],
            scopeSummary: `agent:${filter.agentId}`,
          };
        }

        if (filter.dryRun) {
          return {
            ok: true,
            dryRun: true,
            deletedCount: toDelete.length,
            deletedIds: toDelete.map((r) => r.id),
            scopeSummary: `agent:${filter.agentId}`,
          };
        }

        const backupPath = backupCardBeforeDestructive(paths, 'before-delete');
        card.records = kept;
        refreshInitialState(card);
        card.stats.forgotten = (Number(card.stats.forgotten) || 0) + toDelete.length;
        card.updatedAt = new Date().toISOString();

        const mppIndex = readMppIndex(paths);
        const deletedIds = toDelete.map((r) => r.id);
        for (const delId of deletedIds) {
          const ext = mppIndex.records[delId];
          if (ext?.eventId) delete mppIndex.events[ext.eventId];
          delete mppIndex.records[delId];
        }

        saveMemoryCardOutputs(paths, card, config);
        saveMppIndex(paths, mppIndex);

        return {
          ok: true,
          deletedCount: deletedIds.length,
          deletedIds,
          scopeSummary: filter.confirmAll
            ? `agent:${filter.agentId} (all active records)`
            : `agent:${filter.agentId}${filter.sessionId ? ` session:${filter.sessionId}` : ''}${filter.scope ? ` scope:${filter.scope}` : ''}`,
          backupPath,
        };
      });
    },

    async getContext(rawReq = {}) {
      ensureReady('getContext');
      const req = normalizeContextRequest(rawReq, { defaultAgentId: primaryAgentId });
      const paths = pathsForAgent(req.agentId);
      const card = loadMemoryCard(paths);
      if (!card || card.records.length === 0) {
        return {
          ok: true,
          providerId: manifest.id,
          promptBlock: '',
          charCount: 0,
          truncated: false,
          itemCount: 0,
        };
      }
      const renderPlatform = req.platform === 'bili' ? 'bili' : 'qq';
      const promptBlock = renderMemoryCard(card, {
        config,
        platform: renderPlatform,
        maxChars: req.maxChars,
        conversationKey: req.conversationKey,
        runtimeSharing: req.runtimeSharing || {},
      });
      return {
        ok: true,
        providerId: manifest.id,
        promptBlock,
        charCount: promptBlock.length,
        truncated: promptBlock.endsWith('…'),
        itemCount: card.records.length,
      };
    },

    async exportData(filter = {}) {
      ensureReady('export');
      const agentId = String(filter?.agentId || primaryAgentId || 'default').trim() || 'default';
      const queried = await this.query({
        agentId,
        scope: filter?.scope,
        includeArchived: filter?.includeArchived !== false,
        limit: 200,
        sortBy: 'time',
      });
      return {
        ok: true,
        providerId: manifest.id,
        agentId,
        exportedAt: new Date().toISOString(),
        count: queried.items.length,
        records: queried.items.map((i) => i.record),
      };
    },

    async invokeExtension(action, payload = {}) {
      ensureReady('runtime');
      const agentId = String(payload?.agentId || primaryAgentId || 'default').trim() || 'default';
      const paths = pathsForAgent(agentId);
      if (action === 'ext.narrative.maintain' || action === 'maintain') {
        return serializeWrite(async () => maintainMemoryCard({
          paths,
          config,
          biliEntries: Array.isArray(payload.biliEntries) ? payload.biliEntries : [],
          inboxLines: Array.isArray(payload.inboxLines) ? payload.inboxLines : [],
          forceDecay: payload.forceDecay === true,
          fullPaths: paths,
          fullConfig: config,
          runtimeSharing: isPlainObject(payload.runtimeSharing) ? payload.runtimeSharing : {},
        }));
      }
      if (action === 'ext.narrative.compact' || action === 'compact') {
        return serializeWrite(async () => {
          const card = loadMemoryCard(paths) || createEmptyCard();
          backupCardBeforeDestructive(paths, 'before-compact');
          archiveDecayedToFull(paths, card, config);
          const steps = compactMemoryCard(card, config, { targetRatio: Number(payload.targetRatio) || 0.8 });
          const saved = saveMemoryCardOutputs(paths, card, config);
          saveFullMemoryCard(paths, config);
          return { ok: true, steps, status: saved.status };
        });
      }
      throw new MemoryProviderError({
        code: 'MPP_CAPABILITY_UNSUPPORTED',
        type: ERROR_TYPES.PROTOCOL_INCOMPATIBLE,
        phase: 'invoke',
        providerId: manifest.id,
        message: `不支持的扩展动作：${action}`,
      });
    },

    async close() {
      await writeChain.catch(() => {});
      activeSessions.clear();
      initialized = false;
      return { ok: true, closedAt: new Date().toISOString() };
    },
  };
}

export default createProvider;
