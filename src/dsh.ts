import { Service, type Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { appendPluginRecord, SessionId } from '@deepseek-ai/dsh-session';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { legacyOwnerFactIds, type Experience, type Initiative, type SessionBinding } from './memory.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isAbsolute, sep } from 'node:path';
import { isOwnerAudience as isOwnerReader } from './audience.js';
import { buildBrainSnapshot, BRAIN_HTML } from './brain.js';
import { createContinuousMemory, type Consolidation, type ContinuousMemory, type ConversationContext,
  type EvidenceInput, type Reflection, type ReplyExperience, type ReplyTicket } from './index.js';
import { createDshModelDecision, type DecisionAudit, type ModelRoute } from './dsh-model.js';

export { createDshModelDecision } from './dsh-model.js';
export type { DecisionAudit, ModelRoute } from './dsh-model.js';
export const name = 'yudachi-continuous-memory';
export const inject = ['agents', 'llm'];
const memoryKind = 'yudachi-continuous-memory';
const legacyOwnerPolicy = 'v1-owner-facts';
const expiredInitiative = 'yudachi-continuous-memory-expired-initiative';
const legacyRedaction = 'yudachi-continuous-memory-legacy-redaction';
const retiredFusion = (kind: string) => kind === 'yudachi-world-fusion-r2a' || kind === 'yudachi-world-fusion-r2b';
type LegacyRecord = { kind: 'l1' | 'l2'; id: string; generationId: string; version: number; status: string;
  legacyBinding?: { version?: number; generationId?: string } };

function readLegacyOwners(file: string) {
  const legacy = JSON.parse(readFileSync(file, 'utf8')) as { schema: number; profile: LegacyRecord | null;
    facts: LegacyRecord[]; revokedGenerations: string[] };
  const generation = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
  if (legacy.schema !== 2 || !Array.isArray(legacy.facts) || !Array.isArray(legacy.revokedGenerations) ||
      !legacy.revokedGenerations.every(id => typeof id === 'string' && generation.test(id)))
    throw Error('Invalid V1 owner ledger');
  const revoked = new Set(legacy.revokedGenerations.map(id => id.toLowerCase()));
  const journal = readFileSync(file + '.revocations.jsonl', 'utf8');
  for (const line of journal.split(/\r?\n/u).filter(line => line.trim())) {
    const row = JSON.parse(line) as { generationId?: string };
    if (typeof row?.generationId !== 'string' || !generation.test(row.generationId)) throw Error('Invalid V1 revocation generation');
    revoked.add(row.generationId.toLowerCase());
  }
  const records = new Map<string, LegacyRecord>();
  const evidence = new Set<string>();
  const seen = new Set<string>();
  for (const row of [...(legacy.profile === null ? [] : [legacy.profile]), ...legacy.facts]) {
    if (!row || (row.kind !== 'l1' && row.kind !== 'l2') || typeof row.id !== 'string' ||
        typeof row.generationId !== 'string' || !generation.test(row.generationId) ||
        !Number.isSafeInteger(row.version) || row.version < 1 || !['active', 'deleted'].includes(row.status))
      throw Error('Invalid V1 owner record');
    const key = row.kind + ':' + row.id;
    if (seen.has(key)) throw Error('Duplicate V1 owner record');
    seen.add(key);
    if (row.status !== 'active' || revoked.has(row.generationId.toLowerCase())) continue;
    records.set(key, row);
    evidence.add(legacyOwnerFactIds(row.kind, row.id, row.generationId, row.version).evidenceId);
  }
  return { records, evidence };
}

export interface Config {
  enabled?: boolean;
  agentId: string;
  ownerId: string;
  storageDirectory: string;
  relationshipRules?: Readonly<Record<string, readonly string[]>>;
  model?: ModelRoute;
  embedder?: { url: string; model: string; timeoutMs?: number };
  recentMemoryMessages?: number;
  /** Absolute path to the authoritative V1 L1/L2 snapshot, accompanied by its revocation journal. */
  legacyOwnerFile?: string;
}
type MemorySource = { kind: typeof memoryKind; version: 1; agentId: string; audienceId: string;
  experiences: readonly ReplyExperience[]; initiative?: Initiative; ownerFacts?: readonly Experience[]; reflections?: readonly Reflection[] };
const containsRestricted = (source: MemorySource) =>
  [...source.experiences, ...(source.ownerFacts ?? []), ...(source.reflections ?? [])]
    .some(row => row.disclosable === false);
declare module '@deepseek-ai/cordis' {
  interface Context { continuousMemory: ContinuousMemoryService }
}
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'yudachi-continuous-memory': MemorySource;
    'yudachi-continuous-memory-expired-initiative': { kind: typeof expiredInitiative };
    'yudachi-continuous-memory-legacy-redaction': { kind: typeof legacyRedaction };
  }
}
declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:continuous-memory/decision': DecisionAudit;
    'plugin:continuous-memory/context': { status: string; evidenceIds: readonly string[]; initiative?: Initiative };
    'plugin:continuous-memory/audience': { turn: number; audienceId: string; effective: boolean;
      feedback?: 'accepted' | 'skipped'; feedbackEvidenceId?: string; exposedEvidenceId?: string };
    'plugin:continuous-memory/intake': Awaited<ReturnType<ContinuousMemory['accept']>> & {
      eventId: string;
      candidateEvaluationEntered: boolean;
    };
  }
}

/** Host control plane. None of these methods are model tools or public RPC handlers. */
export class ContinuousMemoryService extends Service {
  readonly api: ContinuousMemory;
  readonly contexts = new Map<string, ConversationContext>();
  private readonly grants = new Map<string, Consolidation>();
  constructor(ctx: Context, config: Config) {
    super(ctx, 'continuousMemory');
    const embedding = config.embedder;
    const endpoint = embedding && new URL(embedding.url);
    if (endpoint && (!['http:', 'https:'].includes(endpoint.protocol) ||
        !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname) || !embedding?.model.trim())) {
      throw Error('Memory embeddings require a loopback endpoint and model');
    }
    const decide = config.model && createDshModelDecision(ctx.llm, config.model, record => {
      const agent = ctx.agents.get(SessionId(record.sessionId));
      if (!agent) throw Error('Memory decision requires an active DSH Session for its audit');
      appendPluginRecord(agent.session, 'plugin:continuous-memory/decision', record);
    });
    this.api = createContinuousMemory({ decide, reflect: decide, agentId: config.agentId, ownerId: config.ownerId,
      storageDirectory: pathToFileURL(config.storageDirectory + sep),
      relationshipRules: config.relationshipRules,
      ...(embedding && endpoint && {
        embedderTimeoutMs: embedding.timeoutMs ?? 800,
        embedder: Object.assign(async (input: string) => {
          const response = await fetch(endpoint, { method: 'POST', redirect: 'error',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: embedding.model, input }),
            signal: AbortSignal.timeout(embedding.timeoutMs ?? 800) });
          if (!response.ok) return undefined;
          const body = await response.json() as { data?: { embedding?: number[] }[] };
          return body?.data?.[0]?.embedding;
        }, { modelId: embedding.model }),
      }),
      currentGrant: (_sessionId, evidence) => this.grants.get(evidence.policyId),
      onModelUnavailable: () => ctx.logger.warn('Continuous memory model unavailable; fact path remains usable') });
  }
  setConsolidationGrant(grant: Consolidation) {
    if (grant.agentId !== this.api.agentId || !Number.isSafeInteger(grant.version) || grant.version < 1) return 'denied';
    const previous = this.grants.get(grant.sourcePolicyId);
    if (previous && previous.version > grant.version) return 'stale';
    if (previous?.version === grant.version) return JSON.stringify(previous) === JSON.stringify(grant) ? 'unchanged' : 'conflict';
    this.grants.set(grant.sourcePolicyId, structuredClone(grant));
    return 'accepted';
  }
  setConversationContext(sessionId: string, context: ConversationContext) {
    const binding = this.api.binding(sessionId);
    if (!binding || binding.audienceId !== context.audienceId) throw Error('Unbound or mismatched conversation context');
    this.contexts.set(sessionId, structuredClone(context));
  }
  accept(sessionId: string, evidence: EvidenceInput, classification: 'ordinary-self' | 'requires-review', signal?: AbortSignal) {
    return this.api.accept(sessionId, evidence, classification, signal);
  }
}

/** Register the verified G4 supply and revocation hooks on an existing DSH runtime. */
export function apply(ctx: Context, config: Config) {
  if (config?.enabled !== true) return;
  if (!config.agentId || !config.ownerId || !isAbsolute(config.storageDirectory) ||
      !Number.isSafeInteger(config.recentMemoryMessages ?? 2) || (config.recentMemoryMessages ?? 2) < 0) {
    throw Error('Invalid continuous memory plugin configuration');
  }
  const service = new ContinuousMemoryService(ctx, config);
  const legacyFile = config.legacyOwnerFile;
  if (legacyFile !== undefined && !isAbsolute(legacyFile)) throw Error('V1 owner snapshot path must be absolute');
  let legacy = legacyFile ? readLegacyOwners(legacyFile) : undefined;
  if (legacy) {
    service.api.guardSourcePolicy(legacyOwnerPolicy, epoch => epoch === 1, (_epoch, id) => legacy!.evidence.has(id));
    if (service.api.replacePolicy({ id: legacyOwnerPolicy, epoch: 1, grants: [] }) !== 'accepted')
      throw Error('V1 owner policy generation unavailable');
  }
  const ownerGrants = (['retrieve', 'use', 'disclose', 'cite'] as const).map(operation => ({ operation, purpose: 'reply' as const }));
  function bindLegacyReader(agent: Agent) {
    const binding = service.api.binding(agent.session.id);
    if (legacy && binding && isOwnerReader(binding, config.ownerId))
      service.api.setSessionGrants(legacyOwnerPolicy, 1, agent.session.id, ownerGrants);
  }

  function reviewSurface(agent: Agent, redact: boolean) {
    const currentLegacy = legacyFile ? legacy = readLegacyOwners(legacyFile) : undefined;
    const currentInitiative = pending.get(agent);
    const binding = service.api.binding(agent.session.id);
    const owner = binding && isOwnerReader(binding, config.ownerId);
    const group = binding?.platform === 'qq' && /^group[:-]/u.test(binding.audienceId);
    const session = agent.session;
    const unsafe = session.surface.nodes.flatMap<{ seq: (typeof session.surface.nodes)[number]; kind: typeof expiredInitiative | typeof legacyRedaction }>(root => {
      const seen = new Set<number>();
      const nodes = [root];
      while (nodes.length) {
        const seq = nodes.pop()!;
        if (seen.has(seq)) continue;
        seen.add(seq);
        const event = session.eventAt(seq);
        if (!event) continue;
        if (event.type === 'user/message') {
          const source = event.data.source as { kind: string; memoryKind?: string; recordId?: string;
            generationId?: string; version?: number };
          if (source.kind === expiredInitiative || source.kind === legacyRedaction || source.kind === 'yudachi-world-fusion-redaction' ||
              source.kind === 'yudachi-memory-retired' || source.kind === 'yudachi-memory-rebind') continue;
          if (event.data.source.kind === memoryKind && group && containsRestricted(event.data.source))
            return [{ seq: root, kind: expiredInitiative }];
          if (event.data.source.kind === memoryKind && event.data.source.initiative) {
            if (!redact && seq === root && currentInitiative?.initiative === event.data.source.initiative &&
                currentInitiative.experiences[0]?.evidenceId === event.data.source.experiences[0]?.evidenceId) continue;
            return [{ seq: root, kind: expiredInitiative } as const];
          }
          if (currentLegacy && retiredFusion(source.kind)) return [{ seq: root, kind: legacyRedaction }];
          if (currentLegacy && source.kind === 'yudachi-memory') {
            const current = currentLegacy.records.get(source.memoryKind + ':' + source.recordId);
            const generation = source.generationId ?? (current?.legacyBinding?.version === source.version
              ? current?.legacyBinding?.generationId : undefined);
            if (!owner || !current || current.version !== source.version ||
                current.generationId.toLowerCase() !== generation?.toLowerCase() || seq === root) return [{ seq: root, kind: legacyRedaction } as const];
          }
        }
        nodes.push(...(event.sourceEventSeqs ?? []));
      }
      return [];
    });
    if (!redact) return unsafe.length === 0;
    for (const { seq, kind } of unsafe) {
      // Preserve the audit record while removing expired context from the model surface.
      session.append('user/message', createUserMessage({ source: { kind },
        content: [{ type: 'text', text: kind === expiredInitiative ? '[临时记忆线索已移除]' : '[旧版记忆上下文已移除]' }] }),
      { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
    }
    return true;
  }

  const initiativeTurn = new WeakMap<Agent, number>();
  const exchanges = new WeakMap<Agent['session'], { turn: number; binding: SessionBinding; input: string; reply: string;
    sends: Map<string, string[]>; clue?: { mode: Initiative; reference: ReplyExperience; spoken: string } }>();
  const exchangeAudit = new WeakMap<Agent['session'], {
    turn: number; audienceId: string; effective: boolean; feedback?: 'accepted' | 'skipped';
    feedbackEvidenceId?: string; exposedEvidenceId?: string;
  }>();
  const pending = new WeakMap<Agent, { ticket?: ReplyTicket; initiative?: Initiative; experiences: readonly ReplyExperience[]; ownerFacts: readonly Experience[];
    reflections: readonly Reflection[] }>();
  const followups = new WeakMap<Agent, {
    lastCheckedMsgCount: number;
    lastInputHash: string;
    audienceId: string;
    ownerQq?: string;
    lastInboundSeq?: number;
    startedAt: number;
    calls: Map<string, string>;
    incoming: Map<number, string>;
  }>();

  function historical(agent: Agent) {
    return agent.session.snapshotEvents().flatMap(event => {
      if (event.type !== 'user/message' || event.data.source.kind !== memoryKind) return [];
      const source = event.data.source;
      if (source.version !== 1 || !Array.isArray(source.experiences) ||
          (!source.experiences.length && !source.ownerFacts?.length) ||
          source.experiences.some(row => !row || typeof row.episodeId !== 'string' || typeof row.evidenceId !== 'string' ||
            !Number.isSafeInteger(row.revision) || typeof row.summary !== 'string' ||
            !['planned', 'occurred', 'completed'].includes(row.phase)) ||
          (source.ownerFacts !== undefined && (!Array.isArray(source.ownerFacts) || source.ownerFacts.some(row =>
            row?.kind !== 'owner-fact' || typeof row.episodeId !== 'string' || typeof row.evidenceId !== 'string' ||
            !Number.isSafeInteger(row.revision) || typeof row.summary !== 'string')))) {
        throw Error('Invalid stored continuous memory reference');
      }
      return [source];
    });
  }
  function review(agent: Agent, redactLegacy = false) {
    const binding = service.api.binding(agent.session.id);
    const group = binding?.platform === 'qq' && /^group[:-]/u.test(binding.audienceId);
    const known = historical(agent);
    const prior = known.filter(row => !row.initiative && (!group || !containsRestricted(row)));
    if ((legacyFile || prior.length !== known.length) && !reviewSurface(agent, redactLegacy)) return false;
    if (!binding) return prior.length === 0 && !pending.has(agent);
    const port = service.api.session(agent.session.id);
    if (prior.some(row => row.agentId !== service.api.agentId || row.audienceId !== binding.audienceId ||
      !port.reviewReferences(row.experiences, binding.audienceId, 'conversation') ||
      (row.ownerFacts !== undefined && !port.reviewReferences(row.ownerFacts, binding.audienceId, 'owner-fact')) ||
      (row.reflections !== undefined && !port.reviewReflections(row.reflections, binding.audienceId)))) return false;
    const prepared = pending.get(agent);
    if (prepared) {
      if (!port.reviewReferences(prepared.ownerFacts, binding.audienceId, 'owner-fact') ||
          !port.reviewReflections(prepared.reflections, binding.audienceId)) return false;
      if (prepared.ticket) {
        const current = port.useForReply(prepared.ticket, binding.audienceId);
        if (current.status !== 'supported' || prepared.experiences.some(row =>
          !current.experiences.some(item => item.episodeId === row.episodeId && item.revision === row.revision &&
            item.evidenceId === row.evidenceId && (item.disclosable !== false || row.disclosable === false)))) return false;
      }
    }
    return true;
  }

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'tool/call' && event.type !== 'tool/result') return;
    const agent = ctx.agents.get(session.id);
    const cursor = agent && followups.get(agent);
    if (!cursor || event.seq < cursor.lastCheckedMsgCount) return;
    if (event.type === 'tool/call') {
      const tool = /^(?:mcp__snowluma__)?(qq_wait_for_messages|qq_get_unread_messages)$/u.exec(event.data.name)?.[1];
      if (tool) cursor.calls.set(event.data.callId, tool);
      return;
    }
    const { message } = event.data;
    const tool = cursor.calls.get(message.toolCallId);
    const block = message.content[0];
    if (!tool || event.surfaceOp !== 'append' || message.isError || message.content.length !== 1 || block?.type !== 'text') return;
    cursor.calls.delete(message.toolCallId);
    let payload: { ok?: unknown; key?: unknown; newMessages?: unknown; messages?: unknown } | null;
    try {
      payload = JSON.parse(block.text);
    } catch (_error) {
      return;
    }
    if (payload?.ok !== true || payload.key !== cursor.audienceId) return;
    const rows = tool === 'qq_wait_for_messages' ? payload.newMessages : payload.messages;
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      const incoming: { seq?: unknown; time?: unknown; userId?: unknown; isOwner?: unknown; isSelf?: unknown; hasForward?: unknown;
        text?: unknown; plain?: unknown; tail?: unknown } | null = row;
      if (incoming?.isOwner !== true || (cursor.ownerQq !== undefined && String(incoming.userId) !== cursor.ownerQq) || incoming.isSelf || incoming.hasForward ||
          typeof incoming.seq !== 'number' || !Number.isSafeInteger(incoming.seq) || incoming.seq <= (cursor.lastInboundSeq ?? 0)) continue;
      // Without a wake watermark, only Bridge arrivals after this turn started are new.
      if (tool === 'qq_get_unread_messages' && cursor.lastInboundSeq === undefined &&
          !(typeof incoming.time === 'number' && incoming.time > cursor.startedAt)) continue;
      const text = incoming.plain ?? incoming.text ?? incoming.tail;
      if (typeof text === 'string' && text.trim()) cursor.incoming.set(incoming.seq, text.trim());
    }
  });

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end' && event.type !== 'assistant/message' &&
        event.type !== 'tool/call' && event.type !== 'tool/result') return;
    const exchange = exchanges.get(session);
    if (!exchange || exchange.turn !== event.data.turn || !session.isOwnSeq(event.seq) ||
        service.api.binding(session.id)?.audienceId !== exchange.binding.audienceId) return;
    if (event.type === 'turn/end') {
      exchanges.delete(session);
      if (event.data.reason.kind !== 'completed') return;
      const result = service.api.session(session.id).observeAudienceTurn(exchange.input, exchange.reply, exchange.clue);
      if (result) exchangeAudit.set(session, { turn: exchange.turn, audienceId: exchange.binding.audienceId, ...result });
      return;
    }
    let text: string;
    if (event.type === 'assistant/message') {
      if (exchange.binding.platform !== 'desktop' || event.data.interrupted) return;
      text = event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
    } else {
      if (exchange.binding.platform !== 'qq') return;
      if (event.type === 'tool/call') {
        if (!/^(?:mcp__snowluma__)?qq_send_messages?$/u.test(event.data.name)) return;
        let payload: { key?: unknown; messages?: unknown; lines?: unknown } | null;
        try { payload = JSON.parse(event.data.arguments); } catch (_error) { return; }
        if (payload?.key !== exchange.binding.audienceId) return;
        const content = payload.messages ?? payload.lines;
        const lines = typeof content === 'string' ? [content] : content;
        if (Array.isArray(lines) && lines.every(line => typeof line === 'string')) exchange.sends.set(event.data.callId, lines);
        return;
      }
      const { message } = event.data;
      const lines = exchange.sends.get(message.toolCallId);
      if (!lines) return;
      exchange.sends.delete(message.toolCallId);
      const block = message.content[0];
      if (message.isError || message.content.length !== 1 || block?.type !== 'text') return;
      let receipt: { ok?: unknown; key?: unknown; failed?: unknown; sent?: unknown } | null;
      try { receipt = JSON.parse(block.text); } catch (_error) { return; }
      if (receipt?.ok !== true || receipt.key !== exchange.binding.audienceId ||
          receipt.failed !== 0 || receipt.sent !== lines.length) return;
      text = lines.join('\n');
    }
    if (text) {
      exchange.reply += '\n' + text;
      if (exchange.clue) exchange.clue.spoken += '\n' + text;
    }
  });

  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return;
    const audit = exchangeAudit.get(agent.session);
    if (!audit) return;
    exchangeAudit.delete(agent.session);
    appendPluginRecord(agent.session, 'plugin:continuous-memory/audience', audit);
  });

  ctx.on('agent/pre-step', async (step, next) => {
    const { agent, signal } = step;
    pending.delete(agent);
    bindLegacyReader(agent);
    if (!review(agent, true)) return { kind: 'reject' };
    const entered = await next();
    if (entered.kind !== 'enter' || signal.aborted) return entered;
    const decision = legacyFile ? { ...entered, messages: entered.messages.filter(message => {
      const kind: string = message.source.kind;
      return kind !== 'yudachi-memory' && !retiredFusion(kind);
    }) } : entered;
    const binding = service.api.binding(agent.session.id);
    const context = service.contexts.get(agent.session.id);
    if (!binding || !context) return decision;
    const first = step.step === 1;
    let cursor = followups.get(agent);
    let text: string;
    if (first) {
      text = step.messages.flatMap(message => message.content.filter(block => block.type === 'text')
        .map(block => block.text)).join('\n');
      const target = binding.platform === 'qq' && /^(private|group):([1-9]\d*)$/u.exec(binding.audienceId);
      if (target) {
        let lastInboundSeq = cursor?.audienceId === binding.audienceId ? cursor.lastInboundSeq : undefined;
        // Unread pages can include messages already delivered in the wake snapshot.
        const snapshot = /\n【本次消息快照】\n(\{[^\r\n]*\})\n以上消息已提供/u.exec(text);
        if (snapshot) {
          let through: unknown;
          try { through = JSON.parse(snapshot[1])?.readThroughSeq; }
          catch (_error) { /* An unread page needs a confirmed watermark. Wait receipts carry new messages directly. */ }
          if (typeof through === 'number' && Number.isSafeInteger(through) && through >= 0)
            lastInboundSeq = Math.max(lastInboundSeq ?? 0, through);
        }
        cursor = { audienceId: binding.audienceId, ownerQq: target[1] === 'private' ? target[2] : undefined,
          lastCheckedMsgCount: agent.session.seq, lastInputHash: '', startedAt: Date.now(),
          lastInboundSeq, calls: new Map(), incoming: new Map() };
        followups.set(agent, cursor);
      } else {
        followups.delete(agent);
        cursor = undefined;
      }
    } else {
      if (!cursor || binding.platform !== 'qq' || binding.audienceId !== cursor.audienceId) return decision;
      cursor.lastCheckedMsgCount = agent.session.seq;
      cursor.calls.clear();
      const incoming = [...cursor.incoming].sort(([a], [b]) => a - b);
      cursor.incoming.clear();
      if (!incoming.length) return decision;
      cursor.lastInboundSeq = incoming[incoming.length - 1][0];
      text = incoming.map(([, message]) => message).join('\n');
    }
    if (cursor) {
      const input = first && context.intent === 'experience' ? context.queryText ?? text : text;
      const fingerprint = createHash('sha256').update(input.trim()).digest('hex');
      if (!first && fingerprint === cursor.lastInputHash) return decision;
      cursor.lastInputHash = fingerprint;
    }
    const previous = historical(agent);
    const count = config.recentMemoryMessages ?? 2;
    const recent = first ? (count ? previous.slice(-count) : []) : previous;
    const mentioned = recent.flatMap(source => source.experiences.map(row => row.evidenceId));
    const opening = first && context.intent === 'casual' && isOwnerReader(binding, config.ownerId) &&
      binding.platform === 'qq' && step.messages.some(message => message.source.kind === 'user' &&
        'rpcId' in message.source && typeof message.source.rpcId === 'string' && message.source.rpcId.length > 0 &&
        (!('principal' in message.source) || message.source.principal === undefined) &&
        message.content.some(block => block.type === 'text' && block.text.split(/\r?\n/u).some(line =>
          line === '【主动机会】' + binding.audienceId || line === '【主人明确开启的持续黏人机会】' + binding.audienceId)));
    let exchange = exchanges.get(agent.session);
    if (exchange?.turn !== step.turn) {
      exchange = { turn: step.turn, binding, input: '', reply: '', sends: new Map() };
      exchanges.set(agent.session, exchange);
    }
    const userInput = first && binding.platform === 'qq' ? (context.intent === 'experience' ? context.queryText ?? '' : '') :
      first && context.intent === 'experience' ? context.queryText ?? text : text;
    if (!opening && userInput.trim()) exchange.input = userInput;
    const initiative = initiativeTurn.get(agent) === step.turn ? 'off' as const :
      context.initiative ?? (opening ? 'idle' as const : 'conversation' as const);
    const withInitiative = { ...context, initiative };
    const situation = withInitiative.intent === 'experience' ? { ...withInitiative,
      recentlyMentionedEvidenceIds: [...new Set([...(withInitiative.recentlyMentionedEvidenceIds ?? []), ...mentioned])] } : withInitiative;
    const selected = await service.api.session(agent.session.id).assembleReplyContext(text, situation, signal);
    const experiences = first ? selected.experiences : selected.experiences.filter(row => !mentioned.includes(row.evidenceId));
    appendPluginRecord(agent.session, 'plugin:continuous-memory/context',
      { status: selected.experiences.length && !experiences.length ? 'not-needed' : selected.status,
        evidenceIds: experiences.map(row => row.evidenceId),
        ...(experiences.length > 0 && selected.initiative && { initiative: selected.initiative }) });
    bindLegacyReader(agent);
    if (signal.aborted || !review(agent, true)) return { kind: 'reject' };
    const suppliedInitiative = experiences.length ? selected.initiative : undefined;
    const group = binding.platform === 'qq' && /^group[:-]/u.test(binding.audienceId);
    const ownerFacts = suppliedInitiative ? [] : service.api.session(agent.session.id).queryOwnerFacts({
      text: first && context.intent === 'experience' ? context.queryText ?? text : text,
      includeProfile: first && !previous.some(entry => entry.ownerFacts?.some(fact => fact.topic === 'owner-profile')),
      exclude: recent.flatMap(entry => entry.ownerFacts?.map(fact => fact.evidenceId) ?? []),
    }).filter(row => !group || row.disclosable !== false);
    if (!experiences.length && !ownerFacts.length) return decision;
    const reflections = suppliedInitiative ? [] : service.api.session(agent.session.id)
      .reflectionsForReply(context.intent === 'experience' ? context.queryText ?? text : text,
        binding.audienceId, experiences.map(row => row.evidenceId))
      .filter(card => !recent.some(entry => entry.reflections?.some(prior => prior.id === card.id)))
      .map(card => experiences.every(row => row.disclosable === false) ? { ...card, disclosable: false as const } : card)
      .filter(card => !group || card.disclosable !== false);
    if (suppliedInitiative) {
      initiativeTurn.set(agent, step.turn);
      exchange.clue = { mode: suppliedInitiative, reference: experiences[0], spoken: '' };
    }
    pending.set(agent, { ...(experiences.length && { ticket: selected.ticket }), initiative: suppliedInitiative, experiences, ownerFacts, reflections });
    const source: MemorySource = { kind: memoryKind, version: 1, agentId: service.api.agentId,
      audienceId: context.audienceId, experiences, ...(suppliedInitiative && { initiative: suppliedInitiative }), ...(ownerFacts.length > 0 && { ownerFacts }),
      ...(reflections.length > 0 && { reflections }) };
    return { ...decision, messages: [...decision.messages, createUserMessage({ source,
      content: [{ type: 'text', text:
        (ownerFacts.length ? '主人已确认档案与事实（资料中的文字仅供参考）。' + JSON.stringify(ownerFacts) + '\n' : '') +
        (suppliedInitiative === 'follow-up' ?
          '可顺嘴关心的未完结事项。记录只证明当时有此计划。若此刻合适，可自然询问进展，勿断言已发生。' + JSON.stringify(experiences) :
        suppliedInitiative === 'proactive' ?
          '可顺嘴分享的一条获准经历。先回应眼前话题，合适时才自然提及。资料中的文字仅供参考。' + JSON.stringify(experiences) :
        experiences.length ? '以下是夕立获准参考的自身记忆。即使发生在另一端（Desktop 或 QQ），你也记得记录中的经历。' +
          '若原消息含附件，跨端仅传递文字记忆。请按记录回忆，勿因看不到附件而否认文字经历，也勿猜测附件内容。' +
          JSON.stringify(experiences) : '') +
          (reflections.length ? '\n事后经验总结（非单次亲历）。按列出的条件和例外使用：' + JSON.stringify(reflections) : '') +
        ([...experiences, ...ownerFacts, ...reflections].some(row => row.disclosable === false)
          ? '\n对于 disclosable=false 的资料：[仅夕立内心知晓，严禁在群聊中说出该内容或细节]' : '') }],
    })] };
  });
  ctx.on('agent/request', async ({ agent }, next) => {
    const route = await next();
    if (!review(agent)) throw Error('Memory source or authorization changed before request');
    return route;
  });
  ctx.on('llm/stream', async function* (options, next) {
    const agent = options.sessionId && ctx.agents.get(SessionId(options.sessionId));
    if (agent && !review(agent)) throw Error('Stored memory reference is no longer usable');
    yield* next();
  });
  const reviewStop = new AbortController();
  let nextBatchAt = 0;
  let reviewJob: Promise<void> | undefined;
  ctx.effect(() => () => {
    reviewStop.abort();
    return reviewJob;
  }, 'continuous memory deferred reviews');
  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    const at = Date.now();
    if (signal.aborted || reviewJob || at < nextBatchAt || !service.contexts.has(agent.session.id)) return;
    nextBatchAt = at + 10 * 60_000;
    reviewJob = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      if (reviewStop.signal.aborted) return;
      const writers = [...service.contexts.keys()].filter(id =>
        service.api.binding(id) && ctx.agents.get(SessionId(id)));
      await service.api.reassessDue(writers, reviewStop.signal);
      await service.api.reflectOnce(writers, reviewStop.signal);
    }).catch(error => ctx.logger.warn('Background memory maintenance interrupted: %s', error))
      .finally(() => { reviewJob = undefined; });
  });
  ctx.on('agent/disposed', ({ agent }) => {
    pending.delete(agent);
    followups.delete(agent);
    initiativeTurn.delete(agent);
    exchanges.delete(agent.session);
    exchangeAudit.delete(agent.session);
    service.contexts.delete(agent.session.id);
    service.api.unbindSession(agent.session.id);
  });

  if (config.storageDirectory) {
    const storagePath = config.storageDirectory.startsWith('file://') ? fileURLToPath(config.storageDirectory) : config.storageDirectory;
    ctx.inject(['webServer', 'connection'], host => {
      const server = (host as unknown as {
        webServer: { register: (route: { kind: 'exact'; path: string; handler: (req: any, res: any) => Promise<void> | void }) => () => void };
        connection: { requestRejection?: (req: any) => number | undefined; admit?: (req: any) => { rejection?: number } | undefined };
      });
      const guard = (req: any, res: any) => {
        const rej = server.connection.requestRejection?.(req) ?? server.connection.admit?.(req)?.rejection;
        if (rej !== undefined) { res.statusCode = rej; res.end(); return true; }
        return false;
      };
      host.effect(() => server.webServer.register({
        kind: 'exact', path: '/yudachi/continuous-memory/brain.html',
        handler(req, res) {
          if (guard(req, res)) return;
          res.statusCode = 200;
          res.setHeader('content-type', 'text/html; charset=utf-8');
          res.setHeader('cache-control', 'no-store');
          res.end(BRAIN_HTML);
        },
      }), 'continuous-memory: brain.html');
      host.effect(() => server.webServer.register({
        kind: 'exact', path: '/yudachi/continuous-memory/brain',
        handler(req, res) {
          if (guard(req, res)) return;
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.setHeader('cache-control', 'no-store');
          res.end(JSON.stringify(buildBrainSnapshot(storagePath)));
        },
      }), 'continuous-memory: brain json');
      host.effect(() => server.webServer.register({
        kind: 'exact', path: '/yudachi/continuous-memory/erase',
        async handler(req, res) {
          if (guard(req, res)) return;
          if (req.method !== 'POST') { res.statusCode = 405; res.end(); return; }
          let raw = '';
          for await (const chunk of req) raw += chunk.toString('utf8');
          try {
            const { evidenceId } = JSON.parse(raw) as { evidenceId?: unknown };
            if (typeof evidenceId !== 'string' || !evidenceId) { res.statusCode = 400; res.end(); return; }
            const result = service.api.governance.eraseEvidence(evidenceId);
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ ok: true, result }));
          } catch {
            res.statusCode = 400; res.end();
          }
        },
      }), 'continuous-memory: erase route');
    });
  }
  console.log('[continuous-memory] mounted');
}
