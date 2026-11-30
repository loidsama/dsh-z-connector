/**
 * External Interface Layer —— 外部通信通道标准契约。
 *
 * 设计目的：
 *   将 Connector Core（DSH 会话管理、流式回合收集、工具审批、记忆管理）
 *   与具体外部交互通道（如 OneBot/QQ、桌面分身 Pet、B站作息交互或未来新增客户端）解耦，
 *   避免在核心路由层硬编码特定外部客户端协议细节。
 *
 * 约束：
 *   本模块只定义标准化数据结构、能力声明与适配器注册表，不包含任何虚构或 Mock 客户端。
 */
import { deepWellFormed } from './safe-text.js';

export const EXTERNAL_CHANNEL_PROTOCOL_VERSION = '1.0.0';

export const CHANNEL_CAPABILITIES = Object.freeze([
  'inbound.message',
  'outbound.message',
  'outbound.stream',
  'outbound.media',
  'outbound.voice',
  'proactive.outreach',
  'interactive.approval',
  'identity.alignment',
  'memory.read',
  'memory.write',
  'prompt.block',
  'actions',
]);

const CHANNEL_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const VALID_STATUS = new Set(['active', 'planned', 'disabled', 'degraded']);

/**
 * 校验并归一化外部通道适配器描述。
 */
export function normalizeChannelAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new Error('Channel adapter must be an object');
  }
  const id = String(adapter.id ?? '').trim();
  if (!CHANNEL_ID_RE.test(id)) {
    throw new Error(`Invalid channel id "${id}": expected 2~32 lowercase alphanumeric/underscore/hyphen chars`);
  }
  const capabilities = Array.isArray(adapter.capabilities)
    ? [...new Set(adapter.capabilities.map(String).filter((cap) => CHANNEL_CAPABILITIES.includes(cap)))]
    : [];
  const status = VALID_STATUS.has(adapter.status) ? adapter.status : 'active';
  return {
    id,
    name: String(adapter.name ?? id).trim().slice(0, 60) || id,
    version: String(adapter.version ?? '0.1.0').trim().slice(0, 32),
    protocolVersion: String(adapter.protocolVersion ?? EXTERNAL_CHANNEL_PROTOCOL_VERSION).trim(),
    status,
    builtin: adapter.builtin === true,
    owner: String(adapter.owner ?? (adapter.builtin ? 'builtin' : 'extension')),
    capabilities,
    statusFn: typeof adapter.statusFn === 'function'
      ? adapter.statusFn
      : (typeof adapter.status === 'function' ? adapter.status : null),
    sendOutbound: typeof adapter.sendOutbound === 'function' ? adapter.sendOutbound : null,
    streamChunk: typeof adapter.streamChunk === 'function' ? adapter.streamChunk : null,
    requestApproval: typeof adapter.requestApproval === 'function' ? adapter.requestApproval : null,
    readMemory: typeof adapter.readMemory === 'function' ? adapter.readMemory : null,
    writeMemory: typeof adapter.writeMemory === 'function' ? adapter.writeMemory : null,
    promptBlock: typeof adapter.promptBlock === 'function' ? adapter.promptBlock : null,
    actions: adapter.actions && typeof adapter.actions === 'object' ? adapter.actions : {},
    dispose: typeof adapter.dispose === 'function' ? adapter.dispose : null,
  };
}

/**
 * 归一化外部入站消息信封，供 Connector Core 会话与记忆层统一消费。
 */
export function normalizeInboundEnvelope(raw = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Inbound envelope must be an object');
  }
  const channelId = String(raw.channelId ?? raw.platform ?? '').trim().toLowerCase();
  if (!CHANNEL_ID_RE.test(channelId)) {
    throw new Error(`Invalid inbound channelId: "${channelId}"`);
  }
  const sessionKey = String(raw.sessionKey ?? raw.conversationKey ?? raw.conversationId ?? '').trim();
  if (!sessionKey) {
    throw new Error('Inbound envelope requires sessionKey');
  }
  const ts = typeof raw.timestamp === 'number' ? raw.timestamp : Date.parse(String(raw.timestamp ?? ''));
  const timestamp = Number.isFinite(ts) ? new Date(ts).toISOString() : new Date().toISOString();
  const content = deepWellFormed({
    text: String(raw.text ?? raw.content?.text ?? '').trim(),
    plainText: String(raw.plainText ?? raw.content?.plainText ?? raw.text ?? '').trim(),
    media: Array.isArray(raw.media ?? raw.content?.media) ? (raw.media ?? raw.content.media) : [],
    replyToId: String(raw.replyToId ?? raw.content?.replyToId ?? ''),
  });
  return {
    envelopeVersion: EXTERNAL_CHANNEL_PROTOCOL_VERSION,
    eventId: String(raw.eventId ?? '').trim(),
    channelId,
    sessionKey,
    agentId: String(raw.agentId ?? 'default').trim() || 'default',
    scope: String(raw.scope ?? channelId).trim(),
    timestamp,
    sender: {
      id: String(raw.sender?.id ?? raw.senderId ?? ''),
      name: String(raw.sender?.name ?? raw.senderName ?? '').slice(0, 80),
      isOwner: Boolean(raw.sender?.isOwner ?? raw.isOwner),
    },
    direct: Boolean(raw.direct),
    content,
    metadata: raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
      ? deepWellFormed(raw.metadata)
      : {},
  };
}

/**
 * 归一化 Connector Core 发往外部通道的出站载荷。
 */
export function normalizeOutboundEnvelope(raw = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Outbound envelope must be an object');
  }
  const channelId = String(raw.channelId ?? '').trim().toLowerCase();
  const targetKey = String(raw.targetKey ?? raw.sessionKey ?? raw.conversationId ?? '').trim();
  if (!CHANNEL_ID_RE.test(channelId)) {
    throw new Error(`Invalid outbound channelId: "${channelId}"`);
  }
  if (!targetKey) {
    throw new Error('Outbound envelope requires targetKey');
  }
  return deepWellFormed({
    envelopeVersion: EXTERNAL_CHANNEL_PROTOCOL_VERSION,
    channelId,
    targetKey,
    modality: ['text', 'voice', 'media', 'stream'].includes(raw.modality) ? raw.modality : 'text',
    text: String(raw.text ?? ''),
    replyToId: String(raw.replyToId ?? ''),
    metadata: raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata) ? raw.metadata : {},
  });
}
