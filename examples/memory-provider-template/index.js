/**
 * JSON 轻量键值记忆模块（MPP v1.0 第三方开发参考实现）。
 *
 * 特性：
 *   - 零外部依赖，使用原子文件写入持久化到本地 JSON；
 *   - 严格按 agentId 隔离存储文件，按 sessionId / scope / platform 隔离检索与召回；
 *   - 支持 eventId 幂等去重、乐观并发版本校验（expectedVersion）与删除前自动备份；
 *   - 既可作为进程内 ESM 模块直接加载，也可通过同目录 stdio-worker.mjs 以独立子进程运行。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function safeFileSegment(id) {
  return String(id || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default';
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function extractText(contentOrInput) {
  if (typeof contentOrInput === 'string') return contentOrInput.trim();
  if (contentOrInput && typeof contentOrInput === 'object') {
    return String(contentOrInput.text ?? contentOrInput.content ?? '').trim();
  }
  return '';
}

function toMppRecord(rec) {
  const text = extractText(rec.content);
  const title = (rec.content && typeof rec.content === 'object' && rec.content.title)
    ? String(rec.content.title)
    : text.slice(0, 40);
  return {
    memoryId: rec.memoryId,
    eventId: rec.eventId || rec.memoryId,
    agentId: rec.agentId || 'default',
    sessionId: rec.sessionId || 'default',
    scope: rec.scope || 'private',
    eventType: rec.eventType || 'dialogue',
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt || rec.createdAt,
    version: Number(rec.version) || 1,
    status: rec.status || 'active',
    importance: Number(rec.importance) || 50,
    pinned: rec.pinned === true,
    tags: Array.isArray(rec.tags) ? rec.tags : [],
    content: {
      title,
      text,
      ...(rec.content?.replyText ? { replyText: String(rec.content.replyText) } : {}),
    },
    provenance: rec.provenance || {
      platform: rec.platform || 'qq',
      senderName: rec.speaker || '',
      isOwner: rec.isOwner === true,
      isSelf: rec.isSelf === true,
    },
    relations: rec.relations || {
      conversationKey: rec.sessionId || '',
      groupId: '',
    },
    metadata: rec.metadata || {},
  };
}

export async function register(hostInfo = {}) {
  return {
    ok: true,
    registeredWith: hostInfo.protocolVersion || '1.0.0',
  };
}

export function createProvider() {
  let rootDir = '';
  let config = {
    maxRecords: 500,
    storageSubdir: '',
    defaultRecallLimit: 8,
    minImportance: 0.2,
    sortOrder: 'importance_desc',
    enableSessionSummary: true,
    customPrefix: '【记忆摘要】',
    tagAllowlist: ['重要', '约定'],
    accessPassphrase: '',
    extraMetadata: {},
  };
  let logger = null;
  let ready = false;
  let writeChain = Promise.resolve();
  const activeSessions = new Map();

  function serialize(fn) {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  }

  function storeFileFor(agentId) {
    return path.join(rootDir, `agent-${safeFileSegment(agentId)}.json`);
  }

  function loadAgentStore(agentId) {
    const raw = readJsonSafe(storeFileFor(agentId), null);
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.records)) {
      return { version: 1, agentId: String(agentId || 'default'), records: [], sessions: {} };
    }
    return raw;
  }

  function saveAgentStore(agentId, store) {
    writeJsonAtomic(storeFileFor(agentId), {
      ...store,
      updatedAt: new Date().toISOString(),
    });
  }

  function pruneIfNeeded(records) {
    const max = Math.max(20, Number(config.maxRecords) || 500);
    if (records.length <= max) return records;
    const allowTags = new Set(Array.isArray(config.tagAllowlist) ? config.tagAllowlist.map(String) : []);
    const scored = records.map((r, idx) => {
      const protectedItem = r.pinned === true || (Array.isArray(r.tags) && r.tags.some((t) => allowTags.has(t)));
      return { r, idx, keepScore: (protectedItem ? 10000 : 0) + (Number(r.importance) || 50) + idx * 0.0001 };
    });
    scored.sort((a, b) => b.keepScore - a.keepScore);
    const keptSet = new Set(scored.slice(0, max).map((x) => x.r.memoryId));
    return records.filter((r) => keptSet.has(r.memoryId));
  }

  function matchScore(record, queryText) {
    const impNorm = Math.min(1, Math.max(0, (Number(record.importance) || 50) / 100));
    if (!queryText) return Number((0.4 + 0.6 * impNorm).toFixed(4));
    const q = String(queryText).toLowerCase().trim();
    const text = extractText(record.content);
    const hay = `${text} ${(record.tags || []).join(' ')} ${record.provenance?.senderName || record.speaker || ''}`.toLowerCase();
    if (hay.includes(q)) return Number(Math.min(1, 0.85 + impNorm * 0.15).toFixed(4));
    const tokens = q.split(/[^a-z0-9\u4e00-\u9fa5]+/).filter((t) => t.length >= 2);
    if (!tokens.length) return 0;
    const hits = tokens.filter((t) => hay.includes(t)).length;
    return hits ? Number(((hits / tokens.length) * 0.8).toFixed(4)) : 0;
  }

  return {
    async initialize(ctx) {
      if (ctx?.config && typeof ctx.config === 'object') {
        config = { ...config, ...ctx.config };
      }
      const customDir = String(config.storageSubdir || '').trim();
      rootDir = customDir ? path.resolve(customDir) : path.resolve(ctx.dataDir);
      fs.mkdirSync(rootDir, { recursive: true });
      logger = ctx.logger || null;
      ready = true;
      logger?.info?.(`JSON 记忆模块已就绪：${path.basename(rootDir)}`);
      return { ok: true, status: 'ready', metadata: { storageType: 'json-file' } };
    },

    async configure(nextConfig) {
      const prevSubdir = String(config.storageSubdir || '').trim();
      const nextSubdir = String(nextConfig?.storageSubdir || '').trim();
      config = { ...config, ...(nextConfig || {}) };
      return {
        ok: true,
        requiresRestart: prevSubdir !== nextSubdir,
      };
    },

    async healthCheck() {
      const t0 = Date.now();
      if (!ready || !rootDir) {
        return { ok: false, status: 'unhealthy', latencyMs: 0, details: { reason: 'not-initialized' } };
      }
      fs.accessSync(rootDir, fs.constants.R_OK | fs.constants.W_OK);
      return {
        ok: true,
        status: 'healthy',
        latencyMs: Date.now() - t0,
        checkedAt: new Date().toISOString(),
        details: {
          activeSessions: activeSessions.size,
          maxRecords: config.maxRecords,
        },
      };
    },

    async startSession(sessionCtx = {}) {
      const sid = String(sessionCtx.sessionId || '');
      if (sid && config.enableSessionSummary) {
        activeSessions.set(sid, {
          agentId: String(sessionCtx.agentId || 'default'),
          startedAt: sessionCtx.startedAt || new Date().toISOString(),
        });
      }
      return { ok: true, sessionId: sid };
    },

    async endSession(sessionCtx = {}) {
      const sid = String(sessionCtx.sessionId || '');
      activeSessions.delete(sid);
      return { ok: true, sessionId: sid };
    },

    async write(input) {
      return serialize(async () => {
        const agentId = String(input.agentId || 'default');
        const store = loadAgentStore(agentId);
        if (input.eventId) {
          const dup = store.records.find((r) => r.eventId === input.eventId);
          if (dup) {
            return { ok: true, status: 'deduplicated', memoryId: dup.memoryId, eventId: dup.eventId, record: toMppRecord(dup) };
          }
        }
        const nowIso = new Date().toISOString();
        const text = extractText(input.content ?? input);
        const title = (input.content && typeof input.content === 'object' && input.content.title)
          ? String(input.content.title)
          : text.slice(0, 40);
        const platform = String(input.provenance?.platform || input.platform || 'qq');
        const rawImp = Number(input.importance);
        const importance = Number.isFinite(rawImp)
          ? (rawImp > 0 && rawImp <= 1 ? Math.round(rawImp * 100) : Math.max(1, Math.min(100, Math.round(rawImp))))
          : 60;
        const stored = {
          memoryId: input.memoryId || `jkv_${crypto.randomUUID()}`,
          eventId: String(input.eventId || ''),
          agentId,
          sessionId: String(input.sessionId || 'default'),
          platform,
          scope: String(input.scope || 'private'),
          eventType: String(input.eventType || 'dialogue'),
          content: {
            title,
            text,
            ...(input.content?.replyText ? { replyText: String(input.content.replyText) } : {}),
          },
          provenance: {
            platform,
            channel: String(input.provenance?.channel || ''),
            senderId: String(input.provenance?.senderId || ''),
            senderName: String(input.provenance?.senderName || input.speaker || ''),
            isOwner: Boolean(input.provenance?.isOwner ?? input.isOwner),
            isSelf: Boolean(input.provenance?.isSelf ?? input.isSelf),
            sourceId: String(input.provenance?.sourceId || ''),
          },
          relations: {
            conversationKey: String(input.relations?.conversationKey || input.sessionId || ''),
            groupId: String(input.relations?.groupId || ''),
          },
          importance,
          pinned: input.pinned === true,
          tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
          createdAt: input.timestamp || nowIso,
          updatedAt: nowIso,
          version: 1,
          status: 'active',
          metadata: {
            ...(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}),
            ...(config.extraMetadata && typeof config.extraMetadata === 'object' && Object.keys(config.extraMetadata).length
              ? { providerExtra: config.extraMetadata }
              : {}),
          },
        };
        store.records.push(stored);
        store.records = pruneIfNeeded(store.records);
        saveAgentStore(agentId, store);
        return { ok: true, status: 'created', memoryId: stored.memoryId, eventId: stored.eventId, record: toMppRecord(stored) };
      });
    },

    async query(req = {}) {
      const agentId = String(req.agentId || 'default');
      const store = loadAgentStore(agentId);
      const q = String(req.query || '').trim();
      const minScore = Number.isFinite(Number(req.minScore)) ? Number(req.minScore) : 0;
      const minImp = Number.isFinite(Number(req.minImportance)) ? Number(req.minImportance) : 0;

      const candidates = store.records.filter((r) => {
        if (!req.includeArchived && r.status === 'archived') return false;
        if (req.sessionId && r.sessionId !== req.sessionId) return false;
        const rPlat = r.provenance?.platform || r.platform || 'qq';
        if (req.platform && req.platform !== 'all' && rPlat !== req.platform && r.scope !== 'shared') return false;
        if (req.platform === 'bili' && r.scope !== 'bili' && r.scope !== 'shared') return false;
        if (Array.isArray(req.scopes) && req.scopes.length && !req.scopes.includes(r.scope)) return false;
        if (req.pinnedOnly && r.pinned !== true) return false;
        if ((Number(r.importance) || 0) < minImp) return false;
        if (Array.isArray(req.tags) && req.tags.length && !req.tags.every((t) => (r.tags || []).includes(t))) return false;
        if (req.since && Date.parse(r.createdAt) < Date.parse(req.since)) return false;
        if (req.until && Date.parse(r.createdAt) > Date.parse(req.until)) return false;
        return true;
      });

      const scored = [];
      for (const r of candidates) {
        const score = matchScore(r, q);
        if (q && score <= 0) continue;
        if (score < minScore) continue;
        scored.push({
          record: toMppRecord(r),
          score,
          matchType: q ? (score >= 0.85 ? 'exact' : 'lexical') : 'filter',
        });
      }

      if (q || req.sortBy === 'relevance') {
        scored.sort((a, b) => (b.score - a.score) || (Date.parse(b.record.createdAt) - Date.parse(a.record.createdAt)));
      } else if (req.sortBy === 'time' || config.sortOrder === 'time_desc') {
        scored.sort((a, b) => Date.parse(b.record.createdAt) - Date.parse(a.record.createdAt));
      } else {
        scored.sort((a, b) => ((b.record.pinned ? 1 : 0) - (a.record.pinned ? 1 : 0)) || (b.record.importance - a.record.importance) || (Date.parse(b.record.createdAt) - Date.parse(a.record.createdAt)));
      }

      const offset = Math.max(0, Number(req.offset) || 0);
      const limit = Math.max(1, Math.min(200, Number(req.limit) || 20));
      return {
        ok: true,
        total: scored.length,
        offset,
        limit,
        items: scored.slice(offset, offset + limit),
      };
    },

    async update(memoryId, patch = {}, options = {}) {
      return serialize(async () => {
        const agentId = String(options.agentId || patch.agentId || 'default');
        const store = loadAgentStore(agentId);
        const idx = store.records.findIndex((r) => r.memoryId === String(memoryId));
        if (idx < 0) {
          return {
            ok: false,
            code: 'MPP_RECORD_NOT_FOUND',
            type: 'QUERY_ERROR',
            error: `找不到记忆记录 ${memoryId}`,
            hint: '请确认 memoryId 与当前 agentId 是否匹配',
          };
        }
        const cur = store.records[idx];
        const curVer = Number(cur.version) || 1;
        if (options.expectedVersion !== undefined && Number(options.expectedVersion) !== curVer) {
          return {
            ok: false,
            code: 'MPP_VERSION_CONFLICT',
            type: 'STORAGE_ERROR',
            retryable: true,
            error: `记忆版本冲突：期望 v${options.expectedVersion}，实际 v${curVer}`,
            hint: '重新查询最新记录后再提交更新',
          };
        }
        const nextText = typeof patch.content === 'string'
          ? patch.content.trim()
          : (patch.content?.text !== undefined ? String(patch.content.text).trim() : (patch.text !== undefined ? String(patch.text).trim() : undefined));
        const prevContent = cur.content && typeof cur.content === 'object' ? cur.content : { title: '', text: extractText(cur.content) };
        const rawImp = Number(patch.importance);
        const nextImp = Number.isFinite(rawImp)
          ? (rawImp > 0 && rawImp <= 1 ? Math.round(rawImp * 100) : Math.max(1, Math.min(100, Math.round(rawImp))))
          : cur.importance;

        const updated = {
          ...cur,
          content: {
            ...prevContent,
            ...(nextText !== undefined ? { text: nextText, title: prevContent.title || nextText.slice(0, 40) } : {}),
            ...(patch.content && typeof patch.content === 'object' && patch.content.title !== undefined ? { title: String(patch.content.title) } : {}),
          },
          ...(Array.isArray(patch.tags) ? { tags: patch.tags.map(String) } : {}),
          importance: nextImp,
          ...(typeof patch.pinned === 'boolean' ? { pinned: patch.pinned } : {}),
          ...(patch.status === 'active' || patch.status === 'archived' ? { status: patch.status } : {}),
          ...(patch.metadata && typeof patch.metadata === 'object' ? { metadata: { ...cur.metadata, ...patch.metadata } } : {}),
          updatedAt: new Date().toISOString(),
          version: curVer + 1,
        };
        store.records[idx] = updated;
        saveAgentStore(agentId, store);
        return { ok: true, memoryId: updated.memoryId, version: updated.version, record: toMppRecord(updated) };
      });
    },

    async delete(filter = {}) {
      return serialize(async () => {
        const agentId = String(filter.agentId || 'default');
        const store = loadAgentStore(agentId);
        const rawIds = [
          ...(filter.memoryId ? [filter.memoryId] : []),
          ...(Array.isArray(filter.ids) ? filter.ids : []),
          ...(Array.isArray(filter.memoryIds) ? filter.memoryIds : []),
        ];
        const idSet = new Set(rawIds.map(String).filter(Boolean));
        const toDelete = store.records.filter((r) => {
          if (filter.confirmAll) return true;
          if (idSet.size && !idSet.has(r.memoryId)) return false;
          if (filter.sessionId && r.sessionId !== filter.sessionId) return false;
          if (filter.scope && r.scope !== filter.scope) return false;
          if (filter.before && Date.parse(r.createdAt) >= Date.parse(filter.before)) return false;
          return idSet.size > 0 || Boolean(filter.sessionId || filter.scope || filter.before);
        });
        if (filter.dryRun) {
          return { ok: true, dryRun: true, deletedCount: toDelete.length, deletedIds: toDelete.map((r) => r.memoryId) };
        }
        let backupPath = '';
        if (toDelete.length > 0 && fs.existsSync(storeFileFor(agentId))) {
          const bakDir = path.join(rootDir, 'backups');
          fs.mkdirSync(bakDir, { recursive: true });
          backupPath = path.join(bakDir, `before-delete-${safeFileSegment(agentId)}-${Date.now()}.json`);
          fs.copyFileSync(storeFileFor(agentId), backupPath);
        }
        const removeIds = new Set(toDelete.map((r) => r.memoryId));
        store.records = store.records.filter((r) => !removeIds.has(r.memoryId));
        saveAgentStore(agentId, store);
        return {
          ok: true,
          deletedCount: toDelete.length,
          deletedIds: [...removeIds],
          backupPath,
        };
      });
    },

    async getContext(req = {}) {
      const maxChars = Math.max(100, Number(req.maxChars) || 1800);
      const minImpPct = Math.round((Number(config.minImportance) || 0) * 100);
      const reqScopes = Array.isArray(req.scopes) && req.scopes.length
        ? req.scopes
        : (req.scope ? [String(req.scope)] : undefined);
      const effectiveScopes = req.platform === 'bili'
        ? (reqScopes ? reqScopes.filter((s) => s === 'bili' || s === 'shared') : ['bili', 'shared'])
        : reqScopes;
      const queried = await this.query({
        agentId: req.agentId,
        sessionId: req.sessionId || '',
        platform: req.platform || 'qq',
        scopes: effectiveScopes,
        query: req.query || '',
        limit: Number(config.defaultRecallLimit) || 8,
      });
      const items = (queried.items || []).filter((item) => item.record.pinned || (Number(item.record.importance) || 0) >= minImpPct);
      if (!items.length) {
        return { ok: true, promptBlock: '', charCount: 0, itemCount: 0, truncated: false };
      }
      const prefix = String(config.customPrefix || '【记忆摘要】').trim();
      const lines = [prefix];
      let used = prefix.length;
      let count = 0;
      let truncated = false;
      for (const item of items) {
        const rec = item.record;
        const datePart = String(rec.createdAt || '').slice(0, 10);
        const speakerPart = rec.provenance?.senderName ? `${rec.provenance.senderName}：` : '';
        const line = `- [${datePart}] ${speakerPart}${rec.content.text}`;
        if (used + line.length + 1 > maxChars) {
          truncated = true;
          break;
        }
        lines.push(line);
        used += line.length + 1;
        count += 1;
      }
      const promptBlock = count ? lines.join('\n') : '';
      return {
        ok: true,
        promptBlock,
        charCount: promptBlock.length,
        itemCount: count,
        truncated,
      };
    },

    async exportData(filter = {}) {
      const agentId = String(filter.agentId || 'default');
      const store = loadAgentStore(agentId);
      return {
        ok: true,
        agentId,
        exportedAt: new Date().toISOString(),
        count: store.records.length,
        records: store.records.map(toMppRecord),
      };
    },

    async close() {
      await writeChain.catch(() => {});
      activeSessions.clear();
      ready = false;
      return { ok: true };
    },
  };
}

export default createProvider;
