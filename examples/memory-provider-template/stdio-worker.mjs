#!/usr/bin/env node
/**
 * MPP v1.0 通用 JSON-RPC 2.0 over stdio 子进程适配器。
 *
 * 作用：
 *   把任意符合 MPP v1.0 ESM 接口的 Provider 包装为独立子进程（transport: "stdio"）运行，
 *   与宿主进程实现完全的内存与崩溃隔离。
 *
 * 用法：
 *   在 manifest.json 中声明：
 *     "transport": "stdio",
 *     "entry": "./stdio-worker.mjs",
 *     "command": { "runtime": "node", "args": [] }
 */
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const targetEntry = path.join(here, 'index.js');

const mod = await import(pathToFileURL(targetEntry).href);
const factory = mod.createProvider ?? mod.default;
const provider = typeof factory === 'function' ? await factory() : factory;

const HANDLERS = {
  initialize: (params) => provider.initialize({
    ...params,
    logger: {
      info: (msg) => process.stderr.write(`[info] ${msg}\n`),
      warn: (msg) => process.stderr.write(`[warn] ${msg}\n`),
      error: (msg) => process.stderr.write(`[error] ${msg}\n`),
    },
  }),
  configure: (params) => provider.configure(params?.config ?? {}, params?.meta ?? {}),
  healthCheck: () => provider.healthCheck(),
  startSession: (params) => provider.startSession?.(params ?? {}) ?? { ok: true, skipped: true },
  endSession: (params) => provider.endSession?.(params ?? {}) ?? { ok: true, skipped: true },
  write: (params) => provider.write(params ?? {}),
  writeBatch: (params) => provider.writeBatch ? provider.writeBatch(params?.items ?? []) : Promise.all((params?.items ?? []).map((x) => provider.write(x))),
  query: (params) => provider.query(params ?? {}),
  update: (params) => provider.update(params?.memoryId, params?.patch ?? {}, params?.options ?? {}),
  delete: (params) => provider.delete(params ?? {}),
  getContext: (params) => provider.getContext(params ?? {}),
  exportData: (params) => provider.exportData(params ?? {}),
  invokeExtension: (params) => provider.invokeExtension(params?.action, params?.payload ?? {}),
  close: async (params) => {
    const res = await provider.close(params ?? {});
    setImmediate(() => process.exit(0));
    return res;
  },
};

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
    return;
  }
  const { id, method, params } = req || {};
  const cleanMethod = String(method || '').replace(/^mpp\./, '');
  const handler = HANDLERS[cleanMethod];
  if (!handler) {
    send({
      jsonrpc: '2.0',
      id: id ?? null,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
        data: { code: 'MPP_CAPABILITY_UNSUPPORTED', type: 'PROTOCOL_INCOMPATIBLE' },
      },
    });
    return;
  }
  try {
    const result = await handler(params);
    send({ jsonrpc: '2.0', id: id ?? null, result: result ?? { ok: true } });
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id: id ?? null,
      error: {
        code: -32000,
        message: err?.message || String(err),
        data: {
          code: err?.code || 'MPP_RUNTIME_ERROR',
          type: err?.type || 'RUNTIME_ERROR',
          hint: err?.hint || '',
          retryable: Boolean(err?.retryable),
        },
      },
    });
  }
});
