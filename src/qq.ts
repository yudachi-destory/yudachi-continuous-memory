import { ownerObservation } from './model.js';
import { createHash } from 'node:crypto';
import type { ContinuousMemory, EvidenceInput, Grant } from './index.js';

const qqId = /^[1-9]\d*$/u;
const targetId = /^(group|private):[1-9]\d*$/u;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const time = (value: number) => Number.isSafeInteger(value) && value >= 0;
const hash = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const withRead = ['retrieve', 'use', 'disclose', 'cite'] as const;

export interface QqScope {
  target: string;
  accountId: string;
  topic: string;
  writerSessionId: string;
  relationId?: string;
  ownerQq?: string;
}
export interface QqCurrentAuthority {
  accountId: string;
  agentId: string;
  epoch: number;
  verifiedOrder?: number;
}
type Base = { version: 1; accountId: string; agentId: string; target: string; epoch: number;
  connectionId: string; observedAt: number };
export type QqSource =
  | Base & { kind: 'send'; sessionId: string; actionId: string; producer: 'dsh-turn' | 'dsh-session-tool';
      receiptId: string; legacyEventId: string; initiatedAt: number; media: 'text' | 'voice' | 'sticker' }
  | Base & { kind: 'membership'; state: 'member' | 'not-member'; occurredAt: number | null }
  | Base & { kind: 'owner-group-message'; ownerQq: string; messageId: string; legacyEventId: string; plain: string }
  | Base & { kind: 'revocation' };

/** Policy identity scopes OneBot receipt IDs to account and destination. */
export const qqSourcePolicy = (agentId: string, accountId: string, target: string) =>
  'qq-source-' + hash(agentId, accountId, target);

/** Owner group statements have disclosure grants independent of send and membership sources. */
export const qqOwnerGroupSourcePolicy = (agentId: string, accountId: string, target: string) =>
  'qq-source-' + hash('owner-group-message', agentId, accountId, target);

/** Derive portable canonical IDs from a committed QQ receipt scope. */
export function qqSendIds(accountId: string, target: string, receiptId: string) {
  const key = hash(accountId, target, receiptId);
  return { key, evidenceId: 'qq-evidence-' + key, episodeId: 'qq-event-' + key };
}

/**
 * Attach journal admission to the shared memory instance. All authority callbacks
 * belong to the trusted host. The adapter holds no account credentials or transport.
 */
export function createQqSourceAdapter(memory: ContinuousMemory, options: {
  scopes: readonly QqScope[];
  currentAuthority: (scope: QqScope) => QqCurrentAuthority | undefined;
  verifyAction: (scope: QqScope, source: Extract<QqSource, { kind: 'send' }>) => boolean;
  sharedReader?: (sessionId: string) => boolean;
  verifyOrder?: (scope: QqScope, source: Extract<QqSource, { kind: 'membership' }>) => number | undefined;
}) {
  const scopes = new Map(options.scopes.map(scope => [scope.target, { ...scope }]));
  const relationIds = options.scopes.flatMap(scope => scope.relationId ? [scope.relationId] : []);
  if (scopes.size !== options.scopes.length || new Set(relationIds).size !== relationIds.length ||
      options.scopes.some(scope => !targetId.test(scope.target) || !qqId.test(scope.accountId) ||
        ((scope.relationId || scope.ownerQq !== undefined) && !scope.target.startsWith('group:')) ||
        (scope.ownerQq !== undefined && !qqId.test(scope.ownerQq)))) throw Error('Invalid QQ memory scopes');
  const lastOrder = new Map<string, number>();
  const writerGrants: Omit<Grant, 'sessionId'>[] = [
    { operation: 'save', purpose: 'capture' }, { operation: 'evaluate', purpose: 'capture' },
  ];
  const current = (scope: QqScope) => {
    const proof = options.currentAuthority(scope);
    return proof?.agentId === memory.agentId && proof.accountId === scope.accountId && positive(proof.epoch)
      ? proof : undefined;
  };
  function ownerGroupReader(scope: QqScope, sessionId: string) {
    const binding = memory.binding(sessionId);
    if (scope.ownerQq && binding && options.sharedReader?.(sessionId)) return true;
    return scope.ownerQq !== undefined && binding?.platform === 'qq' && binding.platformAccountId === scope.accountId &&
      (binding.channelId === scope.target.replace(':', '-') || binding.channelId === 'private-' + scope.ownerQq);
  }
  for (const scope of scopes.values()) {
    const policyId = qqSourcePolicy(memory.agentId, scope.accountId, scope.target);
    memory.guardSourcePolicy(policyId, epoch => current(scope)?.epoch === epoch);
    if (scope.ownerQq !== undefined) {
      memory.guardSourcePolicy(qqOwnerGroupSourcePolicy(memory.agentId, scope.accountId, scope.target),
        epoch => current(scope)?.epoch === epoch, (_epoch, _evidenceId, sessionId) => ownerGroupReader(scope, sessionId));
    }
    if (scope.relationId) memory.guardRelation(scope.relationId, () => {
      const expected = current(scope)?.verifiedOrder;
      return expected !== undefined && lastOrder.get(scope.target) === expected;
    });
  }

  return {
    /** Set a reader's explicit rights. The identity binding lives in the host's control plane. */
    authorizeReader(target: string, sessionId: string, permission: 'disclose' | 'use-only' | 'none',
      sourceKind?: 'owner-group-message') {
      const scope = scopes.get(target);
      const proof = scope && current(scope);
      if (!scope || !proof) return 'denied' as const;
      const ownerGroup = sourceKind === 'owner-group-message';
      if (ownerGroup && !ownerGroupReader(scope, sessionId)) return 'denied' as const;
      const operations = permission === 'none' ? [] : permission === 'disclose' ? withRead : ['retrieve', 'use', 'cite'] as const;
      const policyId = (ownerGroup ? qqOwnerGroupSourcePolicy : qqSourcePolicy)(memory.agentId, scope.accountId, target);
      const writer = ownerGroup && memory.binding(scope.writerSessionId);
      const add = memory.replacePolicy({ id: policyId, epoch: proof.epoch,
        grants: writer ? writerGrants.map(grant => ({ ...grant, sessionId: writer.sessionId })) : [] });
      if (add !== 'accepted' && add !== 'stale') return add;
      const grants: Omit<Grant, 'sessionId'>[] =
        (['recall', 'reply'] as const).flatMap(purpose => operations.map(operation => ({ operation, purpose })));
      if (ownerGroup && sessionId === scope.writerSessionId) grants.push(...writerGrants);
      return memory.setSessionGrants(policyId, proof.epoch, sessionId, grants);
    },

    /** Apply one committed Bridge source frame through the public core. */
    async ingest(source: QqSource) {
      const scope = scopes.get(source?.target);
      if (!scope || source.version !== 1 || source.agentId !== memory.agentId || source.accountId !== scope.accountId ||
          !source.connectionId || !positive(source.epoch) || !time(source.observedAt)) return { status: 'denied' as const };
      const ownerGroup = source.kind === 'owner-group-message';
      const policyId = (ownerGroup ? qqOwnerGroupSourcePolicy : qqSourcePolicy)(memory.agentId, scope.accountId, scope.target);
      const proof = current(scope);
      if (source.kind === 'revocation') {
        if (proof && proof.epoch > source.epoch) return { status: 'stale' as const };
        lastOrder.delete(scope.target);
        // The new generation writes a durable floor. Its actual grants still come from the host.
        const status = memory.replacePolicy({ id: policyId, epoch: source.epoch + 1, grants: [] });
        if (scope.ownerQq !== undefined) {
          const groupState = memory.replacePolicy({ id: qqOwnerGroupSourcePolicy(memory.agentId, scope.accountId, scope.target),
            epoch: source.epoch + 1, grants: [] });
          if (groupState === 'accepted') return { status: groupState };
        }
        return { status };
      }
      if (proof?.epoch !== source.epoch) return { status: 'denied' as const };
      const writer = memory.binding(scope.writerSessionId);
      if (!writer || writer.platform !== 'qq' || writer.platformAccountId !== scope.accountId ||
          writer.channelId !== scope.target.replace(':', '-')) return { status: 'denied' as const };
      let key: string;
      let summary: string;
      let occurredAt: number | null = null;
      let relation: EvidenceInput['attestation']['relation'];
      let traits: ReturnType<typeof ownerObservation> | undefined;
      let verifiedOrder: number | undefined;
      if (source.kind === 'send') {
        if (!/^-?[1-9]\d*$/u.test(source.receiptId) || !/^[a-f0-9]{64}$/u.test(source.legacyEventId) ||
            !source.actionId || !source.sessionId || !['dsh-turn', 'dsh-session-tool'].includes(source.producer) ||
            !time(source.initiatedAt) || source.initiatedAt > source.observedAt ||
            !['text', 'voice', 'sticker'].includes(source.media) || !options.verifyAction(scope, source)) {
          return { status: 'denied' as const };
        }
        key = qqSendIds(source.accountId, source.target, source.receiptId).key;
        summary = '夕立在获准的 QQ ' + (scope.target.startsWith('group:') ? '群聊' : '私聊') + '中完成了一次' +
          ({ text: '文字', voice: '语音', sticker: '表情' }[source.media]) + '发送。';
        if (scope.relationId) relation = { id: scope.relationId, generation: 0, state: 'activity' };
      } else if (source.kind === 'owner-group-message' && scope.ownerQq === source.ownerQq &&
          scope.ownerQq !== undefined && /^-?[1-9]\d*$/u.test(source.messageId) &&
          /^[a-f0-9]{64}$/u.test(source.legacyEventId) && typeof source.plain === 'string' &&
          source.plain.length <= 200 && source.plain.trim()) {
        if (options.sharedReader) {
          traits = ownerObservation(source.plain);
          if (traits.value === 'trivial') return { status: 'ignored' as const };
        }
        occurredAt = source.observedAt;
        key = hash(source.accountId, source.target, source.kind, source.ownerQq, source.messageId);
        summary = '在获准 QQ 群中看到主人提到：' + source.plain.trim();
      } else if (source.kind === 'membership' && scope.relationId &&
          (source.state === 'member' || source.state === 'not-member') &&
          (source.occurredAt === null || (time(source.occurredAt) && source.occurredAt <= source.observedAt))) {
        occurredAt = source.occurredAt;
        const order = options.verifyOrder?.(scope, source);
        if (order !== undefined && positive(order)) {
          verifiedOrder = order;
          relation = { id: scope.relationId, generation: order, state: source.state };
        } else {
          lastOrder.delete(scope.target);
        }
        key = hash(source.accountId, source.target, 'membership', source.state, source.occurredAt ?? source.observedAt);
        summary = source.state === 'member' ? 'QQ 平台通知观察到夕立加入该群。' : 'QQ 平台通知观察到夕立退出该群。';
      } else return { status: 'denied' as const };

      const add = memory.replacePolicy({ id: policyId, epoch: source.epoch,
        grants: ownerGroup ? writerGrants.map(grant => ({ ...grant, sessionId: scope.writerSessionId })) : [] });
      if (add !== 'accepted' && add !== 'stale') return { status: add };
      if (!ownerGroup) {
        const granted = memory.setSessionGrants(policyId, source.epoch, scope.writerSessionId, writerGrants);
        if (granted !== 'accepted' && granted !== 'unchanged') return { status: granted };
      }
      const evidenceId = 'qq-evidence-' + key;
      const episodeId = 'qq-event-' + key;
      const result = await memory.accept(scope.writerSessionId, {
        id: evidenceId, policyId, policyEpoch: source.epoch, type: source.kind === 'send' ? 'receipt' : 'observed',
        sourceRef: source.kind === 'membership' ? 'qq-source:' + key : 'qq-journal:' + source.legacyEventId,
        occurredAt, observedAt: source.observedAt,
        attestation: { episodeId, revision: 1, subjectId: memory.agentId, kind: 'self',
          topic: scope.topic, summary, ...(traits && { privacy: traits.privacy }),
          ...(traits?.value === 'high' && { retentionPriority: 'high' as const }), phase: 'completed', ...(relation && { relation }) },
      }, source.kind === 'membership' ? 'requires-review' : 'ordinary-self');
      if (verifiedOrder !== undefined && (result.fact === 'accepted' || result.fact === 'unchanged') &&
          current(scope)?.verifiedOrder === verifiedOrder) lastOrder.set(scope.target, verifiedOrder);
      return { status: result.fact ?? result.source, result, evidenceId, episodeId,
        legacyEventId: source.kind === 'membership' ? undefined : source.legacyEventId };
    },
  };
}
