import { mkdirSync } from 'node:fs';
import { createMemory, type AudienceOffers, type EvidenceInput, type Purpose, type SessionBinding } from './memory.js';
import { createIntegratedHost, type Consolidation } from './integrated-host.js';
import { selectReply, type ConversationContext } from './conversation.js';
import type { ModelDecision, ReflectionRequest } from './model.js';

export type { Attestation, EvidenceInput, EvidenceType, Experience, ExperienceReference, ExperienceSelection,
  Grant, Kind, Reflection, Operation, Phase, Policy, Purpose, QueryResult, ReplyTicket, SessionBinding, WriteResult } from './memory.js';
export type { Consolidation } from './integrated-host.js';
export type { ConversationContext, ReplyStatus } from './conversation.js';
export type { ModelDecision, ModelDecisionRequest, ReplyExperience } from './model.js';

export interface ContinuousMemoryOptions {
  agentId: string;
  ownerId: string;
  now?: () => number;
  storageDirectory?: URL;
  readOnlySnapshot?: string;
  snapshotFormat?: 'g2-v1';
  currentGrant: (sessionId: string, evidence: EvidenceInput) => Consolidation | undefined;
  relationshipRules?: Readonly<Record<string, readonly string[]>>;
  decide?: ModelDecision;
  reflect?: (request: ReflectionRequest, context: Parameters<ModelDecision>[1]) => Promise<unknown>;
  embedder?: Parameters<typeof createMemory>[0]['embedder'];
  embedderTimeoutMs?: number;
  embedPublicOnly?: boolean;
  /** Preserve pending audience feedback in memory when the host reloads storage. */
  audienceOffers?: AudienceOffers;
  onModelUnavailable?: (error: unknown) => void;
}

/** Create one host-owned memory instance. Supplying a storage directory enables snapshots. */
export function createContinuousMemory(options: ContinuousMemoryOptions) {
  if (options.readOnlySnapshot !== undefined && options.storageDirectory) throw Error('Read-only snapshots cannot open a writable directory');
  if (options.snapshotFormat && options.readOnlySnapshot === undefined) throw Error('Compatibility format requires a read-only snapshot');
  if (options.storageDirectory) mkdirSync(options.storageDirectory, { recursive: true });
  const now = options.now ?? Date.now;
  const sourceGuards = new Map<string, (epoch: number) => boolean>();
  const readGuards = new Map<string, (epoch: number, evidenceId: string, sessionId: string, purpose: Purpose) => boolean>();
  const relationGuards = new Map<string, () => boolean>();
  const engine = createMemory({ agentId: options.agentId, ownerId: options.ownerId, bindings: [], now,
    embedder: options.embedder, embedderTimeoutMs: options.embedderTimeoutMs, embedPublicOnly: options.embedPublicOnly,
    audienceOffers: options.audienceOffers,
    persistent: options.storageDirectory !== undefined, storageDirectory: options.storageDirectory,
    readOnlySnapshot: options.readOnlySnapshot, snapshotFormat: options.snapshotFormat === 'g2-v1' ? undefined : 'g4-v2',
    sourceReadable: (id, epoch, evidenceId, sessionId, purpose) => readGuards.get(id)?.(epoch, evidenceId, sessionId, purpose) ?? true,
    sourceAllowed: (id, epoch) => sourceGuards.get(id)?.(epoch) ?? !(id.startsWith('qq-source-') || id.startsWith('migration-source-') || id === 'v1-owner-facts') });
  let decision = options.decide;
  // A provider failure is contained at the model boundary, leaving fact operations usable.
  const decide: ModelDecision = async (request, context) => {
    try {
      return await decision?.(request, context);
    } catch (error) {
      options.onModelUnavailable?.(error);
      return undefined;
    }
  };
  const host = createIntegratedHost(engine, { now, currentGrant: options.currentGrant,
    relationshipRules: options.relationshipRules ?? {}, reflect: options.reflect,
    relationAllowed: id => relationGuards.get(id)?.() ?? true,
    judge: (candidate, sessionId, signal) => decide({ kind: 'candidate', candidate }, { sessionId, signal }) });
  return {
    agentId: engine.agentId,
    /** Wait for scheduled derived-vector writes before releasing a host-held storage lock. */
    settleEmbeddings: engine.settleEmbeddings,
    guardSourcePolicy(id: string, allowed: (epoch: number) => boolean,
      readable?: (epoch: number, evidenceId: string, sessionId: string, purpose: Purpose) => boolean) {
      sourceGuards.set(id, allowed);
      if (readable) readGuards.set(id, readable);
    },
    guardRelation(id: string, allowed: () => boolean) { relationGuards.set(id, allowed); },
    bindSession(request: { agentId: string; binding: SessionBinding }) {
      return request.agentId === engine.agentId ? engine.bindSession(request.binding) : 'denied' as const;
    },
    unbindSession: engine.unbindSession,
    binding: engine.binding,
    replacePolicy: engine.governance.replacePolicy,
    setSessionGrants: engine.governance.setSessionGrants,
    accept: host.accept,
    reassessDue: host.reassessDue,
    reflectOnce: host.reflectOnce,
    governance: engine.governance,
    setModelDecision(value: ModelDecision | undefined) { decision = value; },
    session(sessionId: string) {
      const port = engine.session(sessionId);
      return {
        queryFacts: port.query,
        prepareFollowUp: port.prepareFollowUp,
        scopeStatus: port.scopeStatus,
        revisionSource: port.revisionSource,
        eraseOwnEvidence: port.eraseOwnEvidence,
        audienceStatus: port.audienceStatus,
        observeAudienceTurn: port.observeAudienceTurn,
        queryOwnerFacts: port.queryOwnerFacts,
        prepareReply: (topic: string) => port.prepareReply(topic, undefined, true),
        useForReply: port.useForReply,
        reviewReferences: port.reviewReferences,
        reflectionsForReply: port.reflectionsForReply,
        reviewReflections: port.reviewReflections,
        queryLongTerm(topic: string) {
          const bound = engine.binding(sessionId);
          if (!bound) throw Error('Unbound Session');
          const prepared = port.prepareReply(topic, undefined, true);
          return prepared.status === 'prepared' ? port.useForReply(prepared.ticket, bound.audienceId) : prepared;
        },
        readRelation: (relationId: string, audienceId: string) => host.read(relationId, sessionId, audienceId),
        prepareRelation: (relationId: string, audienceId: string) => host.prepare(relationId, sessionId, audienceId),
        useRelation: (ticket: object, audienceId: string) => host.use(ticket, sessionId, audienceId),
        assembleReplyContext: (userText: string, situation: ConversationContext, signal?: AbortSignal) =>
          selectReply(port, sessionId, userText, situation, decide, signal),
      };
    },
  };
}
export type ContinuousMemory = ReturnType<typeof createContinuousMemory>;
