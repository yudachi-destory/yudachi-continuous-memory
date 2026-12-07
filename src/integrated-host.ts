import type { createMemory, EvidenceInput } from './memory.js';

type Memory = ReturnType<typeof createMemory>;
type Session = ReturnType<Memory['session']>;
type Judge = (input: NonNullable<ReturnType<Session['startFactAssessment']>>['candidate'], sessionId: string, signal?: AbortSignal) => Promise<unknown>;

export type Consolidation = {
  id: string;
  version: number;
  issuer: string;
  agentId: string;
  sourcePolicyId: string;
  sourcePolicyEpoch: number;
  principalId: string;
  evidenceTypes: readonly EvidenceInput['type'][];
  revoked: boolean;
  expiresAt?: number;
};

/** Attach one trusted fact ingress and audience-scoped projection to the isolated memory core. */
export function createIntegratedHost(memory: Memory, options: {
  now: () => number;
  currentGrant: (sessionId: string, evidence: EvidenceInput) => Consolidation | undefined;
  relationshipRules: Readonly<Record<string, readonly string[]>>;
  relationAllowed?: (id: string) => boolean;
  judge: Judge;
  reflect?: (request: import('./model.js').ReflectionRequest, context: { sessionId: string; signal?: AbortSignal }) => Promise<unknown>;
}) {
  const prepared = new WeakMap<object, {
    relationId: string; readerId: string; audienceId: string; value: string;
  }>();
  const read = (relationId: string, readerId: string, audienceId: string) =>
    memory.session(readerId).readRelation(relationId, audienceId,
      options.relationAllowed?.(relationId) === false ? [] : options.relationshipRules[relationId] ?? []);

  function usableGrant(writerId: string, evidence: EvidenceInput) {
    const grant = options.currentGrant(writerId, evidence);
    const binding = memory.binding(writerId);
    if (!grant || !binding || grant.revoked || !grant.issuer || grant.agentId !== memory.agentId ||
        grant.principalId !== binding.principalId || grant.sourcePolicyId !== evidence.policyId ||
        grant.sourcePolicyEpoch !== evidence.policyEpoch || !grant.evidenceTypes.includes(evidence.type) ||
        (grant.expiresAt !== undefined && options.now() >= grant.expiresAt)) return;
    return grant;
  }

  async function assess(writerId: string, writer: Session, evidence: EvidenceInput,
    signal?: AbortSignal, trigger: 'intake' | 'related' | 'due' = 'intake') {
    const { id: evidenceId, attestation: { episodeId, revision } } = evidence;
    const granted = usableGrant(writerId, evidence);
    if (!granted) return 'not-preauthorized' as const;
    if (signal?.aborted) return 'cancelled' as const;
    const { id, version } = granted;
    const assessment = writer.startFactAssessment(episodeId, revision, evidenceId, trigger);
    if (!assessment) return 'not-assessed' as const;

    try {
      const recommendation = assessment.candidate.retentionPriority === 'high'
        ? { decision: 'retain', evidenceId, reason: '可信来源的高优先级经历经宿主预授权保留' }
        : await options.judge(assessment.candidate, writerId, signal);
      if (signal?.aborted) return 'cancelled' as const;
      const current = usableGrant(writerId, evidence);
      if (current?.id !== id || current.version !== version) return 'preauthorization-ended' as const;
      if (!assessment.stillBound()) return 'stale' as const;
      return writer.finishFactAssessment(episodeId, revision, evidenceId, recommendation);
    } finally {
      assessment.release();
    }
  }

  return {
    async reflectOnce(sessionIds: readonly string[], signal?: AbortSignal) {
      if (!options.reflect || signal?.aborted) return;
      for (const sessionId of sessionIds) {
        const grants = new Map<string, Consolidation>();
        const cluster = memory.prepareReflection(sessionId, (writerId, evidence) => {
          const grant = usableGrant(writerId, evidence);
          if (grant) grants.set(evidence.id, grant);
          return Boolean(grant);
        });
        if (!cluster) continue;
        const output = await options.reflect({ kind: 'reflection', concept: cluster.concept, sources: cluster.sources }, { sessionId, signal });
        if (signal?.aborted || output === undefined) return;
        return memory.commitReflection(sessionId, cluster, output, (writerId, evidence) => {
          const current = usableGrant(writerId, evidence);
          const original = grants.get(evidence.id);
          return Boolean(current && original && current.id === original.id && current.version === original.version);
        });
      }
    },
    async reassessDue(writerIds: string | readonly string[], signal?: AbortSignal, limit = 2) {
      const results: Array<{ evidenceId: string; status: Awaited<ReturnType<typeof assess>> }> = [];
      const budget = Math.min(2, Math.floor(limit));
      if (!(budget > 0) || signal?.aborted) return results;
      memory.refreshLifecycle();
      const sessions = new Set(typeof writerIds === 'string' ? [writerIds] : writerIds);
      const due = memory.dueAssessments(sessions, budget, (id, evidence) => Boolean(usableGrant(id, evidence)));
      for (const { writerId, evidence } of due) {
        if (signal?.aborted) break;
        if (!memory.binding(writerId)) continue;
        const status = await assess(writerId, memory.session(writerId), evidence, signal, 'due');
        results.push({ evidenceId: evidence.id, status });
      }
      return results;
    },
    async accept(writerId: string, evidence: EvidenceInput, classification: 'ordinary-self' | 'requires-review', signal?: AbortSignal) {
      const relation = evidence.attestation.relation;
      if (!memory.binding(writerId) ||
          (relation && !options.relationshipRules[relation.id]?.includes(evidence.policyId))) {
        return { source: 'denied', fact: null, retention: 'not-eligible' };
      }
      const writer = memory.session(writerId);
      const { id: evidenceId, policyId, policyEpoch, attestation } = evidence;
      const { revision } = attestation;
      const source = writer.ingestEvidence(evidence);
      if (source !== 'accepted' && source !== 'unchanged') return { source, fact: null, retention: 'source-unavailable' };
      const fact = writer.ingestEvent({ operation: revision === 1 ? 'record' : 'correct',
        evidenceId, policyId, policyEpoch, attestation });
      if (fact !== 'accepted' && fact !== 'unchanged') return { source, fact, retention: 'fact-unavailable' };
      if (classification !== 'ordinary-self') return { source, fact, retention: 'manual-review' };
      const retention = await assess(writerId, writer, evidence, signal);
      if (fact === 'accepted' && retention === 'accepted' && !signal?.aborted) {
        const related = writer.relatedDeferredEvidence(attestation);
        if (related) await assess(writerId, writer, related, signal, 'related');
      }
      return { source, fact, retention };
    },
    read,
    prepare(relationId: string, readerId: string, audienceId: string) {
      const view = read(relationId, readerId, audienceId);
      const ticket = {};
      prepared.set(ticket, { relationId, readerId, audienceId, value: JSON.stringify(view) });
      return { ticket, view };
    },
    use(ticket: object, readerId: string, audienceId: string) {
      const entry = prepared.get(ticket);
      if (!entry || entry.readerId !== readerId || entry.audienceId !== audienceId) return;
      const current = read(entry.relationId, readerId, audienceId);
      if (JSON.stringify(current) === entry.value) return current;
    },
  };
}
