import { ownerObservation } from './model.js';
import type { Attestation, SessionBinding, StoredMemory } from './memory.js';

const hour = 3_600_000;
export const scoredSharedLimit = 8;
const levels = ['stranger', 'acquaintance', 'familiar', 'confidant'] as const;
export const initiativeCadence = {
  stranger: { lexical: 0.34, cosine: 0.78, cooldownMs: 72 * hour },
  acquaintance: { lexical: 0.27, cosine: 0.70, cooldownMs: 48 * hour },
  familiar: { lexical: 0.22, cosine: 0.64, cooldownMs: 24 * hour },
  confidant: { lexical: 0.17, cosine: 0.60, cooldownMs: 12 * hour },
} as const;

export interface AudienceSignals {
  turns: number;
  accepted: number;
  skipped: number;
  lastInteractionAt: number;
  ownerBaseline: boolean;
}
export type AudienceLedger = { version: 1; agentId: string; ownerId: string; entries: [string, AudienceSignals][] };

export function isOwnerAudience(binding: Pick<SessionBinding, 'principalId' | 'platform' | 'audienceId'>, ownerId: string) {
  return binding.principalId === ownerId &&
    ((binding.platform === 'desktop' && binding.audienceId === 'desktop-owner') ||
     (binding.platform === 'qq' && /^private:[1-9]\d*$/u.test(binding.audienceId)) ||
     (binding.platform === 'mcp' && (binding.audienceId === 'desktop-owner' || binding.audienceId === 'mcp-default')));
}

export function audienceProfile(signals: AudienceSignals | undefined, sharedExperiences: number, at: number, owner = false) {
  const { turns = 0, accepted = 0, skipped = 0, lastInteractionAt = 0, ownerBaseline = owner } = signals ?? {};
  const recent = turns > 0 && at - lastInteractionAt <= 30 * 24 * hour;
  const score = Math.max(0, Math.min(turns, 30) + 2 * Math.min(sharedExperiences, scoredSharedLimit) +
    Math.max(-3, Math.min(4, accepted - skipped)) + (recent ? 2 : 0));
  const observed = score >= 36 && turns >= 24 && sharedExperiences >= 6 && accepted > skipped ? 3 :
    score >= 18 && turns >= 10 && sharedExperiences >= 2 ? 2 : score >= 6 && turns >= 3 ? 1 : 0;
  const level = levels[Math.max(observed, owner || ownerBaseline ? 2 : 0)];
  return { level, score, turns, sharedExperiences, accepted, skipped, lastInteractionAt, ownerBaseline: owner || ownerBaseline,
    ...initiativeCadence[level] };
}

export function isOpenPlan(attestation: Attestation) {
  return attestation.scene?.status === 'planned' ||
    (attestation.phase === 'planned' && attestation.scene?.status !== 'completed');
}

type SourceRecord = StoredMemory['sources'][number];
type EpisodeHead = Extract<StoredMemory['heads'][number][1], { attestation: Attestation }>;
type Versions = ReadonlyMap<string, StoredMemory['policyVersions'][number][1]>;

export function currentSource(head: EpisodeHead, source: SourceRecord | undefined, versions: Versions, at: number): SourceRecord | undefined {
  const owner = versions.get(head.policyId);
  const evidence = source && versions.get(source.input.policyId);
  return source && owner?.epoch === head.policyEpoch && evidence?.epoch === source.input.policyEpoch &&
    (owner.expiresAt === undefined || owner.expiresAt > at) &&
    (evidence.expiresAt === undefined || evidence.expiresAt > at) ? source : undefined;
}

/** Count one live, observed experience for its origin audience only. */
export function sharedExperienceAudience(head: EpisodeHead, source: SourceRecord | undefined, versions: Versions, at: number,
  classifiedPrivacy?: ReturnType<typeof ownerObservation>['privacy']) {
  if (head.attestation.kind !== 'self' || head.attestation.phase === 'unknown' || isOpenPlan(head.attestation) ||
      head.retention === 'rejected' || head.metaTest) return;
  const record = currentSource(head, source, versions, at);
  if (!record || (record.input.type !== 'observed' && record.input.type !== 'receipt')) return;
  const { origin } = record;
  const level = classifiedPrivacy ?? ownerObservation(head.attestation.summary).privacy;
  if (head.attestation.privacy === 'confidential' || level === 'confidential' ||
      (origin.platform === 'qq' && /^group[:-]/u.test(origin.audienceId) &&
        (head.attestation.privacy !== 'public-safe' || level !== 'public-safe'))) return;
  return origin.audienceId;
}
