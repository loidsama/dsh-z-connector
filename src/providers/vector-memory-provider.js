/**
 * 内置语义向量 Memory Provider（id: "local-vector"）。
 *
 * 严格遵循 Memory Provider Protocol (MPP v1.0)：
 *   - 底层复用 src/vector-memory.js 的 JSONL 记录存储 + Float32 二进制索引与混合打分；
 *   - 支持多 Agent 独立目录隔离、会话与平台隐私隔离；
 *   - 当 Embedding 服务在线时自动编码向量索引并执行语义+词法混合检索；
 *   - 当 Embedding 服务离线或未安装时优雅降级：写入仍然落盘不丢数据，查询自动回退词法+重要度检索。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendVectorRecords,
  effectiveVectorMemoryConfig,
  embedTexts,
  lexicalScore,
  loadVectorRecords,
  missingForIndex,
  normalizeVectorMemoryConfig,
  rankVectorMemories,
  readVectorIndex,
  readVectorIndexMeta,
  recordTextHash,
  redactVectorText,
  renderVectorRecallBlock,
  resolveEmbeddingService,
  resolveVectorMemoryPaths,
  vectorIndexPaths,
  writeVectorIndex,
} from '../vector-memory.js';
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
  fs.readFileSync(path.join(HERE, 'vector-memory-provider.manifest.json'), 'utf8'),
);

function safeAgentSegment(agentId) {
  const clean = String(agentId ?? 'default').trim().replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 64);
  return clean || 'default';
}

function vectorRecordToMppRecord(rec, agentId) {
  return normalizeMemoryRecord({
    memoryId: rec.id,
    eventId: rec.eventId || rec.sourceId || rec.id,
    agentId: rec.agentId || agentId,
    sessionId: rec.sessionId || rec.conversationKey || 'default',
    scope: rec.scope || 'qq',
    eventType: rec.eventType || 'dialogue',
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt || rec.createdAt,
    version: Number(rec.version) || 1,
    status: 'active',
    importance: rec.importance,
    pinned: rec.pinned === true,
    tags: rec.tags || [rec.platform || 'qq'],
    content: {
      title: rec.title || '',
      text: rec.text || '',
      ...(rec.replyText ? { replyText: rec.replyText } : {}),
    },
    provenance: {
      platform: rec.platform || 'qq',
      channel: rec.channel || '',
      senderId: rec.senderId || '',
      senderName: rec.speaker || '',
      isOwner: rec.isOwner === true,
      isSelf: rec.isSelf === true,
      sourceId: rec.sourceId || '',
    },
    relations: {
      conversationKey: rec.conversationKey || rec.sessionId || '',
      groupId: rec.groupId || '',
    },
    metadata: isPlainObject(rec.metadata) ? rec.metadata : {},
  }, { defaultAgentId: agentId });
}

function writeRecordsAtomic(paths, records) {
  fs.mkdirSync(paths.dir, { recursive: true });
  const tmp = `${paths.records}.${process.pid}.${Date.now()}.tmp`;
  const content = records.length ? `${records.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, paths.records);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function createProvider(factoryOptions = {}) {
  // 允许测试或高级宿主注入自定义 embedder({ texts, config }) => { vectors, dimension, modelSpace }
  const customEmbedder = typeof factoryOptions.embedder === 'function'
    ? factoryOptions.embedder
    : (typeof factoryOptions.embedFn === 'function' ? factoryOptions.embedFn : null);
  let initialized = false;
  let baseDataDir = '';
  let primaryCharacterDir = '';
  let primaryAgentId = 'default';
  let config = normalizeVectorMemoryConfig({});
  const sessions = new Map();
  let writeChain = Promise.resolve();

  function serialize(fn) {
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
        message: 'local-vector 模块尚未初始化或已关闭',
      });
    }
  }

  function pathsForAgent(agentId) {
    const aid = String(agentId || primaryAgentId || 'default').trim() || 'default';
    if (primaryCharacterDir && (aid === primaryAgentId || aid === 'default')) {
      return resolveVectorMemoryPaths(primaryCharacterDir);
    }
    return resolveVectorMemoryPaths(path.join(baseDataDir, 'agents', safeAgentSegment(aid)));
  }

  function backupBeforeMutation(paths, label = 'before-mutate') {
    if (!fs.existsSync(paths.records)) return '';
    const backupDir = path.join(paths.dir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(backupDir, `vector-memory-${label}-${stamp}.jsonl`);
    fs.copyFileSync(paths.records, dest);
    return dest;
  }

  async function runEmbed(texts, effectiveCfg) {
    if (customEmbedder) {
      return customEmbedder({ texts, config: effectiveCfg });
    }
    return embedTexts({ config: effectiveCfg, texts });
  }

  async function syncIndexForAgent(agentId, { forceRebuild = false } = {}) {
    const effective = effectiveVectorMemoryConfig(config);
    const paths = pathsForAgent(agentId);
    const records = loadVectorRecords(paths, { maxRecords: effective.maxRecords });
    if (records.length === 0) {
      // 清空后同步移除旧索引，避免残留已删条目
      const idxPaths = vectorIndexPaths(paths, effective.modelSpace);
      try { fs.rmSync(idxPaths.json, { force: true }); } catch {}
      try { fs.rmSync(idxPaths.bin, { force: true }); } catch {}
      return { indexed: 0, pending: 0, embedded: 0 };
    }

    const existingIndex = !forceRebuild ? readVectorIndex(paths, effective.modelSpace) : null;
    const validIds = new Set(records.map((r) => r.id));
    let baseEntries = [];
    let baseVectors = [];
    let missing = records;

    if (existingIndex) {
      const dim = existingIndex.manifest.dimension;
      const hasDeletedOrMutated = existingIndex.manifest.entries.some((entry) => {
        if (!validIds.has(entry.id)) return true;
        const cur = records.find((r) => r.id === entry.id);
        return !cur || entry.textHash !== recordTextHash(cur.text);
      });
      if (!hasDeletedOrMutated) {
        for (const entry of existingIndex.manifest.entries) {
          const offset = Number(entry.offset);
          baseEntries.push(entry);
          baseVectors.push(Array.from(existingIndex.vectors.subarray(offset * dim, (offset + 1) * dim)));
        }
        missing = missingForIndex(records, existingIndex.manifest);
      }
    }

    if (missing.length === 0) {
      return { indexed: baseEntries.length, pending: 0, embedded: 0 };
    }

    const batch = missing.slice(0, effective.maxEmbedPerTick);
    const embResult = await runEmbed(batch.map((r) => r.text), effective);
    const dim = embResult.dimension;
    const newEntries = batch.map((rec, idx) => ({
      ...rec,
      textHash: recordTextHash(rec.text),
      vector: embResult.vectors[idx],
    }));

    const written = writeVectorIndex(paths, {
      model: effective.model,
      modelSpace: effective.modelSpace,
      dimension: dim,
      entries: [...baseEntries, ...newEntries],
      vectors: [...baseVectors, ...embResult.vectors],
    });
    if (!written.ok) {
      throw new MemoryProviderError({
        code: written.code || 'MPP_STORAGE_FAILED',
        type: ERROR_TYPES.STORAGE_ERROR,
        phase: 'write',
        providerId: manifest.id,
        message: written.error || '写入向量索引失败',
      });
    }
    return {
      indexed: written.manifest.count,
      pending: Math.max(0, records.length - written.manifest.count),
      embedded: batch.length,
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
      config = normalizeVectorMemoryConfig(ctx.config ?? {});
      fs.mkdirSync(baseDataDir, { recursive: true });
      if (primaryCharacterDir) fs.mkdirSync(primaryCharacterDir, { recursive: true });
      initialized = true;
      return {
        ok: true,
        status: 'ready',
        metadata: {
          model: effectiveVectorMemoryConfig(config).model,
          modelSpace: effectiveVectorMemoryConfig(config).modelSpace,
        },
      };
    },

    async configure(nextConfig = {}) {
      ensureReady('configure');
      config = normalizeVectorMemoryConfig({ ...config, ...nextConfig });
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
      const effective = effectiveVectorMemoryConfig(config);
      const paths = pathsForAgent(primaryAgentId);
      const records = loadVectorRecords(paths, { maxRecords: effective.maxRecords });
      const meta = readVectorIndexMeta(paths, effective.modelSpace);
      let serviceReady = Boolean(customEmbedder);
      let serviceNote = customEmbedder ? 'custom-embedder' : '';
      if (!customEmbedder) {
        try {
          const svc = resolveEmbeddingService(effective);
          serviceReady = true;
          serviceNote = svc.source;
        } catch (err) {
          serviceReady = false;
          serviceNote = err?.code || 'service-missing';
        }
      }
      return {
        ok: true,
        status: serviceReady ? 'healthy' : 'degraded',
        latencyMs: Date.now() - start,
        checkedAt: new Date().toISOString(),
        details: {
          records: records.length,
          indexed: meta ? meta.manifest.count : 0,
          model: effective.model,
          modelSpace: effective.modelSpace,
          embeddingService: serviceReady ? 'ready' : `degraded (${serviceNote}; lexical fallback active)`,
        },
      };
    },

    async startSession(sessionCtx = {}) {
      ensureReady('startSession');
      const agentId = String(sessionCtx.agentId || primaryAgentId || 'default');
      const sessionId = String(sessionCtx.sessionId || 'default');
      const startedAt = new Date().toISOString();
      sessions.set(`${agentId}::${sessionId}`, { agentId, sessionId, startedAt });
      return { ok: true, agentId, sessionId, startedAt };
    },

    async endSession(sessionCtx = {}) {
      ensureReady('endSession');
      const agentId = String(sessionCtx.agentId || primaryAgentId || 'default');
      const sessionId = String(sessionCtx.sessionId || 'default');
      sessions.delete(`${agentId}::${sessionId}`);
      return { ok: true, agentId, sessionId, endedAt: new Date().toISOString() };
    },

    async write(rawInput = {}) {
      ensureReady('write');
      const input = normalizeWriteInput(rawInput, { defaultAgentId: primaryAgentId });
      return serialize(async () => {
        const paths = pathsForAgent(input.agentId);
        const effective = effectiveVectorMemoryConfig(config);
        const existing = loadVectorRecords(paths, { maxRecords: effective.maxRecords });

        const dup = existing.find((r) => r.id === input.memoryId || (r.eventId && r.eventId === input.eventId));
        if (dup) {
          return {
            ok: true,
            memoryId: dup.id,
            eventId: dup.eventId || input.eventId,
            status: 'deduplicated',
            record: vectorRecordToMppRecord(dup, input.agentId),
          };
        }

        const record = {
          id: input.memoryId,
          eventId: input.eventId,
          agentId: input.agentId,
          sessionId: input.sessionId,
          eventType: input.eventType,
          text: redactVectorText(input.content.text, { maxChars: 1200 }),
          title: redactVectorText(input.content.title, { maxChars: 120 }),
          replyText: input.content.replyText ? redactVectorText(input.content.replyText, { maxChars: 600 }) : '',
          platform: input.provenance.platform,
          scope: input.scope,
          source: `${input.provenance.platform}-${input.eventType}`,
          sourceId: input.provenance.sourceId || '',
          channel: input.provenance.channel || '',
          speaker: input.provenance.senderName || '',
          senderId: input.provenance.senderId || '',
          groupId: input.relations.groupId || '',
          conversationKey: input.relations.conversationKey || input.sessionId,
          isOwner: input.provenance.isOwner === true,
          isSelf: input.provenance.isSelf === true,
          private: input.scope === 'private' || String(input.sessionId).startsWith('private:'),
          importance: input.importance,
          pinned: input.pinned === true,
          sensitive: false,
          createdAt: input.timestamp,
          updatedAt: input.timestamp,
          version: 1,
          tags: input.tags,
          metadata: sanitizePlainObject(input.metadata),
        };

        appendVectorRecords(paths, [record]);
        let indexed = false;
        try {
          await syncIndexForAgent(input.agentId);
          indexed = true;
        } catch {
          // Embedding 服务离线时不丢写入记录，保留为 pending 等后续恢复自动补索引
        }

        return {
          ok: true,
          memoryId: record.id,
          eventId: record.eventId,
          status: 'created',
          indexed,
          record: vectorRecordToMppRecord(record, input.agentId),
        };
      });
    },

    async writeBatch(items = []) {
      ensureReady('write');
      let created = 0;
      let deduplicated = 0;
      for (const item of items) {
        const r = await this.write(item);
        if (r.status === 'created') created += 1;
        else if (r.status === 'deduplicated') deduplicated += 1;
      }
      return { ok: true, created, deduplicated, failed: 0 };
    },

    async query(rawReq = {}) {
      ensureReady('query');
      const started = Date.now();
      const req = normalizeQueryRequest(rawReq, { defaultAgentId: primaryAgentId });
      const effective = effectiveVectorMemoryConfig(config);
      const paths = pathsForAgent(req.agentId);
      const records = loadVectorRecords(paths, { maxRecords: effective.maxRecords });
      const recordMap = new Map(records.map((r) => [r.id, r]));

      const sinceMs = req.since ? Date.parse(req.since) : 0;
      const untilMs = req.until ? Date.parse(req.until) : Number.POSITIVE_INFINITY;

      const passesFilter = (rec) => {
        if (rec.sensitive) return false;
        if (req.sessionId && rec.sessionId !== req.sessionId && rec.conversationKey !== req.sessionId) return false;
        if (req.scopes.length > 0 && !req.scopes.includes(rec.scope)) return false;
        if (req.platform === 'bili' && rec.scope !== 'bili' && rec.scope !== 'shared') return false;
        if (req.pinnedOnly && rec.pinned !== true) return false;
        if ((Number(rec.importance) || 0) < req.minImportance) return false;
        if (req.speaker && !String(rec.speaker || '').toLowerCase().includes(req.speaker.toLowerCase())) return false;
        if (req.tags.length > 0 && !req.tags.every((t) => Array.isArray(rec.tags) && rec.tags.includes(t))) return false;
        const ts = Date.parse(rec.createdAt) || 0;
        return ts >= sinceMs && ts <= untilMs;
      };

      // 若有查询词且向量索引+Embedding 可用，优先走混合向量检索
      if (req.query) {
        const index = readVectorIndex(paths, effective.modelSpace);
        if (index) {
          try {
            const emb = await runEmbed([req.query], effective);
            const vectorHits = rankVectorMemories({
              query: req.query,
              queryVector: emb.vectors[0],
              index,
              config: { ...effective, topK: 200, minScore: req.minScore },
              platform: req.platform || 'all',
              entryFilter: (entry) => {
                const full = recordMap.get(entry.id) || entry;
                return passesFilter(full);
              },
            });
            const items = vectorHits.slice(req.offset, req.offset + req.limit).map((hit) => {
              const full = recordMap.get(hit.id) || hit;
              return {
                record: vectorRecordToMppRecord(full, req.agentId),
                score: Number(hit.score.toFixed(4)),
                matchType: 'vector',
              };
            });
            return {
              ok: true,
              providerId: manifest.id,
              total: vectorHits.length,
              offset: req.offset,
              limit: req.limit,
              tookMs: Date.now() - started,
              items,
            };
          } catch {
            // Embedding 服务暂不可达时平滑降级到词法混合检索
          }
        }
      }

      // 词法 + 重要度 + 时间新近度检索（无查询词或离线降级）
      const matched = [];
      const now = Date.now();
      for (const rec of records) {
        if (!passesFilter(rec)) continue;
        const lex = req.query ? lexicalScore(req.query, `${rec.title || ''} ${rec.text || ''}`) : 1;
        if (req.query && lex <= 0) continue;
        const ageDays = Math.max(0, (now - (Date.parse(rec.createdAt) || now)) / 86_400_000);
        const recency = Math.exp(-ageDays / 60);
        const imp = Math.min(1, Math.max(0, (Number(rec.importance) || 50) / 100));
        const score = req.query
          ? Number((0.7 * lex + 0.15 * imp + 0.15 * recency).toFixed(4))
          : Number((0.5 * imp + 0.5 * recency).toFixed(4));
        if (score < req.minScore) continue;
        matched.push({
          record: vectorRecordToMppRecord(rec, req.agentId),
          score,
          matchType: req.query ? 'lexical' : 'filter',
        });
      }

      if (req.sortBy === 'time') {
        matched.sort((a, b) => (Date.parse(b.record.createdAt) || 0) - (Date.parse(a.record.createdAt) || 0));
      } else if (req.sortBy === 'importance') {
        matched.sort((a, b) => b.record.importance - a.record.importance);
      } else {
        matched.sort((a, b) => (b.score - a.score) || ((Date.parse(b.record.createdAt) || 0) - (Date.parse(a.record.createdAt) || 0)));
      }

      return {
        ok: true,
        providerId: manifest.id,
        total: matched.length,
        offset: req.offset,
        limit: req.limit,
        tookMs: Date.now() - started,
        items: matched.slice(req.offset, req.offset + req.limit),
      };
    },

    async update(memoryId, patch = {}, options = {}) {
      ensureReady('update');
      const id = String(memoryId ?? '').trim();
      const agentId = String(options?.agentId || primaryAgentId || 'default').trim() || 'default';
      return serialize(async () => {
        const paths = pathsForAgent(agentId);
        const effective = effectiveVectorMemoryConfig(config);
        const records = loadVectorRecords(paths, { maxRecords: effective.maxRecords });
        const idx = records.findIndex((r) => r.id === id);
        if (idx < 0) {
          throw new MemoryProviderError({
            code: 'MPP_RECORD_NOT_FOUND',
            type: ERROR_TYPES.STORAGE_ERROR,
            phase: 'update',
            providerId: manifest.id,
            message: `向量记忆记录不存在：${id}`,
          });
        }
        const cur = records[idx];
        const curVersion = Number(cur.version) || 1;
        if (options?.expectedVersion !== undefined && Number(options.expectedVersion) !== curVersion) {
          throw new MemoryProviderError({
            code: 'MPP_VERSION_CONFLICT',
            type: ERROR_TYPES.STORAGE_ERROR,
            phase: 'update',
            retryable: true,
            providerId: manifest.id,
            message: `版本冲突：期望 ${options.expectedVersion}，当前 ${curVersion}`,
          });
        }
        const nextText = typeof patch.content === 'string' ? patch.content : (patch.content?.text ?? patch.text);
        const nextTitle = isPlainObject(patch.content) ? patch.content.title : patch.title;
        const updated = {
          ...cur,
          ...(nextText !== undefined ? { text: redactVectorText(nextText, { maxChars: 1200 }) } : {}),
          ...(nextTitle !== undefined ? { title: redactVectorText(nextTitle, { maxChars: 120 }) } : {}),
          ...(patch.importance !== undefined ? { importance: Math.max(1, Math.min(100, Math.round(Number(patch.importance) || cur.importance))) } : {}),
          ...(patch.pinned !== undefined ? { pinned: Boolean(patch.pinned) } : {}),
          ...(Array.isArray(patch.tags) ? { tags: [...new Set(patch.tags.map(String))] } : {}),
          ...(isPlainObject(patch.metadata) ? { metadata: { ...(isPlainObject(cur.metadata) ? cur.metadata : {}), ...sanitizePlainObject(patch.metadata) } } : {}),
          updatedAt: new Date().toISOString(),
          version: curVersion + 1,
        };
        records[idx] = updated;
        writeRecordsAtomic(paths, records);
        try { await syncIndexForAgent(agentId); } catch {}
        return {
          ok: true,
          memoryId: id,
          version: updated.version,
          record: vectorRecordToMppRecord(updated, agentId),
        };
      });
    },

    async delete(rawFilter = {}) {
      ensureReady('delete');
      const filter = normalizeDeleteFilter(rawFilter, { defaultAgentId: primaryAgentId });
      return serialize(async () => {
        const paths = pathsForAgent(filter.agentId);
        const effective = effectiveVectorMemoryConfig(config);
        const records = loadVectorRecords(paths, { maxRecords: effective.maxRecords });
        if (!records.length) {
          return { ok: true, deletedCount: 0, deletedIds: [], scopeSummary: `agent:${filter.agentId}` };
        }
        const targetIds = new Set([...(filter.memoryId ? [filter.memoryId] : []), ...filter.ids]);
        const beforeMs = filter.before ? Date.parse(filter.before) : 0;
        const deletedIds = [];
        const kept = [];
        for (const rec of records) {
          let match = true;
          if (!filter.confirmAll) {
            if (targetIds.size > 0 && !targetIds.has(rec.id)) match = false;
            if (filter.sessionId && rec.sessionId !== filter.sessionId && rec.conversationKey !== filter.sessionId) match = false;
            if (filter.scope && rec.scope !== filter.scope) match = false;
            if (filter.before && (Date.parse(rec.createdAt) || 0) >= beforeMs) match = false;
          }
          if (match) deletedIds.push(rec.id);
          else kept.push(rec);
        }
        if (!deletedIds.length) {
          return { ok: true, deletedCount: 0, deletedIds: [], scopeSummary: `agent:${filter.agentId}` };
        }
        if (filter.dryRun) {
          return { ok: true, dryRun: true, deletedCount: deletedIds.length, deletedIds, scopeSummary: `agent:${filter.agentId}` };
        }
        const backupPath = backupBeforeMutation(paths, 'before-delete');
        writeRecordsAtomic(paths, kept);
        try { await syncIndexForAgent(filter.agentId, { forceRebuild: true }); } catch {}
        return {
          ok: true,
          deletedCount: deletedIds.length,
          deletedIds,
          scopeSummary: `agent:${filter.agentId}`,
          backupPath,
        };
      });
    },

    async getContext(rawReq = {}) {
      ensureReady('getContext');
      const req = normalizeContextRequest(rawReq, { defaultAgentId: primaryAgentId });
      const effective = effectiveVectorMemoryConfig(config);
      const queried = await this.query({
        agentId: req.agentId,
        sessionId: req.sessionId,
        platform: req.platform,
        scopes: req.scopes,
        query: req.query,
        minScore: req.query ? effective.minScore : 0,
        limit: effective.topK,
      });
      const hits = queried.items.map((item) => ({
        id: item.record.memoryId,
        text: item.record.content.text,
        createdAt: item.record.createdAt,
        score: item.score,
      }));
      const promptBlock = renderVectorRecallBlock(hits, { maxChars: Math.min(req.maxChars, effective.injectMaxChars || req.maxChars) });
      return {
        ok: true,
        providerId: manifest.id,
        promptBlock,
        charCount: promptBlock.length,
        truncated: promptBlock.endsWith('…'),
        itemCount: hits.length,
      };
    },

    async exportData(filter = {}) {
      ensureReady('export');
      const agentId = String(filter?.agentId || primaryAgentId || 'default').trim() || 'default';
      const queried = await this.query({ agentId, scope: filter?.scope, limit: 200, sortBy: 'time' });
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
      if (action === 'ext.vector.rebuild' || action === 'rebuild') {
        const agentId = String(payload?.agentId || primaryAgentId || 'default').trim() || 'default';
        const stats = await serialize(() => syncIndexForAgent(agentId, { forceRebuild: true }));
        return { ok: true, ...stats };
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
      sessions.clear();
      initialized = false;
      return { ok: true, closedAt: new Date().toISOString() };
    },
  };
}

export default createProvider;
