
import { ownerObservation, classifyUtterance, deriveQueryViews, extractEntityAnchors, associations, parseReflection, type Associations, type ReflectionOutput, type ReflectionSource } from './model.js';
import { audienceProfile, isOpenPlan, isOwnerAudience, scoredSharedLimit, sharedExperienceAudience, type AudienceLedger, type AudienceSignals } from './audience.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { clearTimeout, setTimeout } from 'node:timers';

export const contractVersion = 1;

const defaultStorageDirectory = new URL('./', import.meta.url);

export type Phase = 'planned' | 'occurred' | 'completed' | 'unknown';
export type Kind = 'self' | 'owner-fact' | 'third-party' | 'inference';
export type EvidenceType = 'reported' | 'observed' | 'receipt' | 'inferred';
export type Purpose = 'recall' | 'reply';
export type Operation = 'save' | 'retrieve' | 'use' | 'disclose' | 'cite' | 'evaluate';

export interface Scope {
  platform: string;
  channelId: string;
}

export interface SessionBinding extends Scope {
  sessionId: string;
  platformAccountId: string;
  audienceId: string;
  principalId: string;
  allowedEvidence: readonly EvidenceType[];
}

export interface Grant {
  operation: Operation;
  purpose: Purpose | 'capture';
  sessionId: string;
}

export interface Policy {
  id: string;
  epoch: number;
  grants: readonly Grant[];
  expiresAt?: number;
}

type MemberState = 'member' | 'not-member';
type Relation = { id: string; generation: number; state: MemberState | 'activity' };
type Retention = 'assessing' | 'retain' | 'defer' | 'ignore' | 'rejected';
type RetentionFilter = boolean | 'conversation' | 'owner-fact';
type RetentionMode = 'static' | 'act-r' | 'fsrs' | 'hybrid';
type MemoryState = 'active' | 'dormant' | 'archived';
type Activation = 'explicit-recall' | 'share' | 'corroborate' | 'skip';

export interface Attestation {
  scene?: { refs: string[]; object?: string; status: 'observed' | 'planned' | 'completed' };
  privacy?: 'confidential' | 'private-locked' | 'public-safe' | 'source-local';
  retentionPriority?: 'high';
  relation?: Relation;
  eventTargetAt?: number;
  episodeId: string;
  revision: number;
  kind: Kind;
  subjectId: string;
  topic: string;
  phase: Phase;
  summary: string;
}

export interface EvidenceInput {
  id: string;
  policyId: string;
  policyEpoch: number;
  type: EvidenceType;
  sourceRef: string;
  occurredAt: number | null;
  observedAt: number;
  attestation: Attestation;
}

export type EventInput =
  | { operation: 'record' | 'correct'; evidenceId: string; policyId: string; policyEpoch: number; attestation: Attestation }
  | { operation: 'withdraw' | 'delete'; episodeId: string; revision: number };

export interface Experience {
  readonly kind?: 'owner-fact';
  readonly disclosable?: false;
  episodeId: string;
  revision: number;
  topic: string;
  phase: Phase;
  summary: string;
  occurredAt: number | null;
  observedAt: number;
  evidenceId: string;
  evidenceType: EvidenceType;
  readonly associationRefs?: readonly { episodeId: string; revision: number; evidenceId: string }[];
  readonly concepts?: readonly string[];
  readonly originContext?: Readonly<Scope & { sameAudience: boolean }>;
}

type ReflectionRef = Pick<Experience, 'episodeId' | 'revision' | 'evidenceId'>;
type Proposal = { readonly concept: string; readonly sources: readonly ReflectionSource[] };
type ReflectionGrant = (writerId: string, input: EvidenceInput) => boolean;
export type Reflection = ReflectionOutput & {
  id: string; kind: 'reflection'; evidenceType: 'inferred'; concept: string;
  privacy: 'public-safe' | 'private-locked'; derivedFrom: ReflectionRef[]; disclosable?: false;
};

/** Keep V1 generations independent even when a legacy record ID is reused. */
export function legacyOwnerFactIds(kind: string, id: string, generation: string, version: number) {
  const anchor = createHash('sha256').update([kind, id, generation.toLowerCase()].join(':')).digest('hex');
  return { episodeId: 'v1-' + anchor,
    evidenceId: 'v1-' + createHash('sha256').update(anchor + ':' + version).digest('hex') };
}

const reflectionId = (refs: readonly ReflectionRef[]) => 'reflection-' + createHash('sha256')
  .update(JSON.stringify([...refs].sort((a, b) => a.episodeId < b.episodeId ? -1 : 1)
    .map(r => [r.episodeId, r.revision, r.evidenceId]))).digest('hex');

export type ExperienceReference = Pick<Experience, 'episodeId' | 'revision' | 'phase' | 'summary' | 'evidenceId' | 'disclosable' | 'associationRefs' | 'kind'>;

export type QueryResult =
  | { status: 'supported'; experiences: readonly Experience[] }
  | { status: 'insufficient-evidence' };

export interface ExperienceSelection {
  subjectId?: string;
  occurredBetween?: { from?: number; to?: number };
  queryText?: string;
  topicQueryText?: string;
  recentEvidenceIds?: readonly string[];
  maxItems?: number;
  maxTokenBudget?: number;
  explicitRecall?: boolean;
  minScore?: number;
  proactive?: boolean;
}

const replyTicket = Symbol('reply-ticket');
export type ReplyTicket = { readonly [replyTicket]: true };
export type Initiative = 'proactive' | 'follow-up';
export type ReplyFeedback = 'initiative' | 'skip' | 'explicit-recall' | { evidenceId: string; kind?: 'share' | 'explicit-recall' }
  | { kind: 'share' | 'explicit-recall'; selectedIds: readonly string[] };
type NoExperience = { status: 'insufficient-evidence'; reason?: 'recently-mentioned' };
type ExperienceSearchResult = Extract<QueryResult, { status: 'supported' }> | NoExperience;
export type ReplyPreparation =
  | { status: 'prepared'; ticket: ReplyTicket }
  | NoExperience;

export type WriteResult = 'accepted' | 'unchanged' | 'stale' | 'denied' | 'conflict';

export interface ExperienceCandidate {
  episodeId: string;
  revision: number;
  evidenceId: string;
  evidenceType: 'observed' | 'receipt';
  phase: 'occurred' | 'completed';
  occurredAt: number | null;
  observedAt: number;
  proposedAt: number;
}

export type DiscoveryResult =
  | { status: 'pending'; candidate: ExperienceCandidate }
  | { status: 'duplicate' | 'planned' | 'ineligible' | 'stale' | 'denied' | 'conflict' };

export interface CandidateRecommendation {
  decision: 'retain' | 'defer' | 'ignore';
  reason: string;
  evidenceId: string;
}

type CandidateEntry = {
  candidate: ExperienceCandidate;
  status: 'pending' | 'rejected' | 'consolidated';
  recommendation?: CandidateRecommendation;
};

type Assessment = Omit<CandidateRecommendation, 'reason'> & {
  reason?: string; concepts?: unknown; relations?: unknown; metaTest?: unknown;
};
function validAssessment(value: unknown, evidenceId: string): value is Assessment {
  return typeof value === 'object' && value !== null && 'decision' in value &&
    (value.decision === 'retain' || value.decision === 'defer' || value.decision === 'ignore') &&
    'evidenceId' in value && value.evidenceId === evidenceId &&
    (!('reason' in value) || (typeof value.reason === 'string' && value.reason.trim().length > 0 &&
      value.reason.length <= 160 && !/[\r\n]/u.test(value.reason)));
}
function validRecommendation(value: unknown, evidenceId: string): value is CandidateRecommendation {
  return validAssessment(value, evidenceId) && value.reason !== undefined;
}

interface EvidenceRecord {
  /** Older private-locked snapshots also covered absolute secrets. */
  groupUseOnly?: true;
  input: EvidenceInput;
  origin: Pick<SessionBinding, 'sessionId' | 'platform' | 'channelId' | 'platformAccountId' | 'principalId' | 'audienceId'>;
  recordedAt: number;
}

interface RetentionMeta {
  importance: number;
  stabilityDays: number;
  difficulty: number;
  memoryState: MemoryState;
  lastActivatedAt: number;
  activationHistory: number[];
  dormantSince?: number;
}

interface Snapshot {
  conceptGraph?: Associations;
  metaTest?: true;
  retention?: Retention;
  retentionMeta?: RetentionMeta;
  deferCount?: number;
  nextReviewAt?: number;
  reviewFailures?: number;
  shareCount?: number;
  skipCount?: number;
  lastSharedAt?: number;
  initiative?: [string, { at: number; count: number; revision: number; proactiveCount?: number; proactiveAt?: number }][];
  operation: 'record' | 'correct';
  attestation: Attestation;
  policyId: string;
  policyEpoch: number;
  evidenceId: string;
  updatedAt: number;
}

interface Terminal {
  relation?: Pick<Relation, 'id' | 'generation'>;
  operation: 'withdraw' | 'delete';
  revision: number;
  updatedAt: number;
}

type PolicyVersion = Pick<Policy, 'epoch' | 'expiresAt'>;

export interface StoredMemory {
  version: number;
  agentId: string;
  ownerId: string;
  policyVersions: [string, PolicyVersion][];
  sources: EvidenceRecord[];
  heads: [string, Snapshot | Terminal][];
  erasedSources: string[];
  candidates: CandidateEntry[];
}

const knownPhases: readonly Phase[] = ['planned', 'occurred', 'completed', 'unknown'];
const knownKinds: readonly Kind[] = ['self', 'owner-fact', 'third-party', 'inference'];
const positiveRevision = (value: number) => Number.isSafeInteger(value) && value > 0;
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/u.test(value);
const timestamp = (value: number) => Number.isSafeInteger(value) && value >= 0;
const nonempty = (text: string, limit: number) =>
  typeof text === 'string' && text.length <= limit && text.trim().length > 0;
const dayMs = 86_400_000;
const reviewDelay = (count: number) => dayMs * 2 ** Math.min(Math.max(count - 1, 0), 7);
const deferInterval = (head: Snapshot) => reviewDelay((head.deferCount ?? 1) + (head.reviewFailures ?? 0));

function dualCosine(input: Float32Array, fact: Float32Array, query: Float32Array) {
  let a = 0, b = 0;
  for (let i = 0; i < input.length; i++) {
    a += input[i] * fact[i];
    b += input[i] * query[i];
  }
  return Math.max(a, 0.85 * b);
}

function lexicalTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const word of text.normalize('NFKC').toLowerCase().matchAll(/\p{Script=Han}+|[\p{Script=Latin}\p{Nd}]+/gu)) {
    if (/^\p{Script=Han}/u.test(word[0])) {
      const chars = Array.from(word[0]);
      for (let i = 1; i < chars.length; i++) terms.add(chars[i - 1] + chars[i]);
    } else {
      terms.add(word[0]);
    }
  }
  return terms;
}
function conversationPlatform(text: string) {
  const desktop = /桌面|电脑|\bdesktop\b/iu.test(text);
  const qq = /\bqq\b|群里|群聊|群中|私聊/iu.test(text);
  return desktop === qq ? undefined : desktop ? 'desktop' : 'qq';
}

const sameOrigin = (origin: EvidenceRecord['origin'], binding: SessionBinding) =>
  origin.sessionId === binding.sessionId && origin.platform === binding.platform &&
  origin.channelId === binding.channelId && origin.platformAccountId === binding.platformAccountId &&
  origin.principalId === binding.principalId && origin.audienceId === binding.audienceId;
const sameAttestation = (left: Attestation, right: Attestation) =>
  left.episodeId === right.episodeId && left.revision === right.revision &&
  left.kind === right.kind && left.subjectId === right.subjectId && left.topic === right.topic &&
  left.phase === right.phase && left.summary === right.summary &&
  left.privacy === right.privacy && left.retentionPriority === right.retentionPriority &&
  left.eventTargetAt === right.eventTargetAt && JSON.stringify(left.scene) === JSON.stringify(right.scene) &&
  left.relation?.id === right.relation?.id && left.relation?.generation === right.relation?.generation &&
  left.relation?.state === right.relation?.state;

function validAttestation(attestation: Attestation, agentId: string, ownerId: string): boolean {
  const scene = attestation.scene;
  if (scene !== undefined && (!scene || !Array.isArray(scene.refs) || !scene.refs.every(ref => nonempty(ref, 240)) ||
      !['observed', 'planned', 'completed'].includes(scene.status))) return false;
  if (!identifier(attestation.episodeId) || !positiveRevision(attestation.revision) ||
      !knownKinds.includes(attestation.kind) || !knownPhases.includes(attestation.phase) ||
      !identifier(attestation.subjectId) || !identifier(attestation.topic) || !nonempty(attestation.summary, 240) ||
      (attestation.privacy !== undefined && !['public-safe', 'source-local', 'private-locked', 'confidential'].includes(attestation.privacy)) ||
      (attestation.retentionPriority !== undefined && attestation.retentionPriority !== 'high') ||
      (attestation.eventTargetAt !== undefined && !timestamp(attestation.eventTargetAt))) return false;
  const relation = attestation.relation;
  if (relation !== undefined && (!relation || !identifier(relation.id) ||
      (relation.state === 'activity' ? relation.generation !== 0 : !positiveRevision(relation.generation) ||
        (relation.state !== 'member' && relation.state !== 'not-member')) || attestation.kind !== 'self' ||
      (attestation.phase !== 'occurred' && attestation.phase !== 'completed'))) return false;
  if (attestation.kind === 'self') return attestation.subjectId === agentId;
  if (attestation.kind === 'owner-fact') return attestation.subjectId === ownerId;
  if (attestation.kind === 'third-party') return attestation.subjectId !== agentId && attestation.subjectId !== ownerId;
  return attestation.phase === 'unknown';
}

function supportsPhase(type: EvidenceType, attestation: Attestation): boolean {
  if (type === 'inferred') return attestation.kind === 'inference' && attestation.phase === 'unknown';
  if (attestation.kind === 'inference') return false;
  if (attestation.phase === 'occurred' || attestation.phase === 'completed') {
    return type === 'observed' || type === 'receipt';
  }
  return true;
}

/** Unconsumed feedback cues kept by a trusted host across store reloads. */
export type AudienceOffers = Map<string, { mode: Initiative; reference: ExperienceReference; at: number; terms: Set<string> }>;

/**
 * Compose one logical Agent. The host authenticates a channel before handing it
 * a bound Session port. Neither the bootstrap nor governance is a model tool.
 */
export function createMemory(options: {
  agentId: string;
  ownerId: string;
  bindings: readonly SessionBinding[];
  now: () => number;
  persistent?: boolean;
  storageDirectory?: URL;
  snapshotFormat?: 'g4-v2';
  readOnlySnapshot?: string;
  maxDeferCount?: number;
  embedder?: ((text: string) => Promise<Float32Array | number[] | undefined>) & { modelId?: string };
  embedderTimeoutMs?: number;
  embedPublicOnly?: boolean;
  audienceOffers?: AudienceOffers;
  minSemanticCosine?: number;
  rrfK?: number;
  rrfAlpha?: number;
  retentionMode?: RetentionMode;
  onVectorCompare?: () => void;
  sourceAllowed?: (policyId: string, epoch: number) => boolean;
  sourceReadable?: (policyId: string, epoch: number, evidenceId: string, sessionId: string, purpose: Purpose) => boolean;
}) {
  const { agentId, ownerId, now, embedder } = options;
  const retentionMode = options.retentionMode ?? 'hybrid';
  const actr = retentionMode === 'act-r' || retentionMode === 'hybrid';
  const fsrs = retentionMode === 'fsrs' || retentionMode === 'hybrid';
  const maxDeferCount = options.maxDeferCount ?? 3;
  if (!positiveRevision(maxDeferCount)) throw new Error('Invalid maxDeferCount');
  const { embedderTimeoutMs = 5_000, minSemanticCosine = 0.35, rrfK = 60, rrfAlpha = 0.5 } = options;
  if (embedder && (!positiveRevision(embedderTimeoutMs) || !Number.isFinite(rrfK) || rrfK <= 0 ||
      !Number.isFinite(minSemanticCosine) || minSemanticCosine < 0 || minSemanticCosine > 1 ||
      !Number.isFinite(rrfAlpha) || rrfAlpha < 0 || rrfAlpha > 1)) throw new Error('Invalid semantic search options');
  const storageVersion = options.snapshotFormat === 'g4-v2' ? 2 : 1;
  const storageDirectory = options.storageDirectory ?? defaultStorageDirectory;
  const reflectionFile = new URL('memory.reflections.v1.json', storageDirectory);
  const reflections = new Map<string, Reflection>();
  const skippedClusters = new Set<string>();
  const proposals = new WeakMap<Proposal, SessionBinding>();
  let dirtyReflections = false;
  function saveReflections(cards?: Reflection[], skipped = [...skippedClusters]) {
    if ((!dirtyReflections && !cards) || !options.persistent || options.readOnlySnapshot !== undefined) return;
    const tmp = new URL('memory.reflections.v1.tmp', storageDirectory);
    writeFileSync(tmp, JSON.stringify({ version: 1, agentId, ownerId, cards: cards ?? [...reflections.values()], skipped }) + '\n', { flush: true });
    renameSync(tmp, reflectionFile);
    dirtyReflections = false;
  }

  function dropReflections(episodeId: string) {
    for (const [id, card] of reflections) if (card.derivedFrom.some(ref => ref.episodeId === episodeId)) {
      reflections.delete(id);
      dirtyReflections = true;
    }
  }

  const stateFile = new URL('memory.v2.json', storageDirectory);
  const stagingFile = new URL('memory.v2.json.tmp', storageDirectory);
  if (!identifier(agentId) || !identifier(ownerId) || agentId === ownerId) throw new Error('Invalid logical identities');
  const bindings = new Map<string, SessionBinding>();
  function bindSession(binding: SessionBinding): WriteResult {
    if (![binding.sessionId, binding.platform, binding.channelId, binding.platformAccountId,
      binding.audienceId, binding.principalId].every(identifier) || !Array.isArray(binding.allowedEvidence) ||
      !binding.allowedEvidence.every(type => ['reported', 'observed', 'receipt', 'inferred'].includes(type))) {
      return 'denied';
    }
    const prior = bindings.get(binding.sessionId);
    if (prior) return sameOrigin(prior, binding) &&
      JSON.stringify(prior.allowedEvidence) === JSON.stringify(binding.allowedEvidence) ? 'unchanged' : 'conflict';
    bindings.set(binding.sessionId, structuredClone(binding));
    return 'accepted';
  }
  for (const binding of options.bindings) {
    if (bindSession(binding) !== 'accepted') throw Error('Invalid or duplicate Session binding');
  }

  const policies = new Map<string, Policy>();
  const policyVersions = new Map<string, PolicyVersion>();
  const sources = new Map<string, EvidenceRecord>();
  const erasedSources = new Set<string>();
  const episodes = new Map<string, Snapshot | Terminal>();
  const plannedIds = new Set<string>();
  const sharedByAudience = new Map<string, Set<string>>();
  const episodeAudience = new Map<string, string>();
  const audienceFile = new URL('memory.audiences.v1.json', storageDirectory);
  const audienceSignals = new Map<string, AudienceSignals>();
  const offeredClues: AudienceOffers = options.audienceOffers ?? new Map();
  if (options.persistent && existsSync(audienceFile)) {
    const stored: AudienceLedger = JSON.parse(readFileSync(audienceFile, 'utf8'));
    if (stored.version !== 1 || stored.agentId !== agentId || stored.ownerId !== ownerId || !Array.isArray(stored.entries))
      throw Error('Invalid audience ledger');
    for (const [id, data] of stored.entries) {
      if (!identifier(id) || audienceSignals.has(id) || ![data.turns, data.accepted, data.skipped, data.lastInteractionAt].every(timestamp) ||
          data.accepted + data.skipped > data.turns || typeof data.ownerBaseline !== 'boolean') throw Error('Invalid audience signals');
      audienceSignals.set(id, data);
    }
  }

  function audienceStatus(binding: SessionBinding, at: number, limit = scoredSharedLimit) {
    const audience = binding.audienceId;
    let count = 0;
    for (const id of sharedByAudience.get(audience) ?? []) {
      const head = episodes.get(id) as Snapshot;
      const source = sources.get(head.evidenceId);
      if (source && sharedExperienceAudience(head, source, policyVersions, at, traitsById.get(id)?.privacy) &&
          (options.sourceAllowed?.(head.policyId, head.policyEpoch) ?? true) &&
          (options.sourceAllowed?.(source.input.policyId, source.input.policyEpoch) ?? true) && ++count >= limit) break;
    }
    return audienceProfile(audienceSignals.get(audience), count, at, isOwnerAudience(binding, ownerId));
  }
  const byTopic = new Map<string, Set<string>>();
  const termIndex = new Map<string, Set<string>>();
  // Each edge belongs to its supporting episode, including when several episodes share a node.
  const conceptGraph = new Map<string, Map<string, string[]>>();
  const indexedTerms = new Map<string, { terms: Set<string>; keyTerms: Set<string>; nodes?: string[] }>();
  const activeConversationIds = new Set<string>();
  const ownerFactIds = new Set<string>();
  const deadlines = new Map<string, number>();
  const traitsById = new Map<string, ReturnType<typeof ownerObservation>>();
  type Vectors = { revision: number; evidenceId: string; fact: Float32Array; query: Float32Array };
  const vectorIndex = new Map<string, Vectors>();
  const modelId = embedder?.modelId;
  const cacheFile = new URL('memory.vectors.v1.json', storageDirectory);
  const cacheEnabled = !!(modelId && options.persistent && options.readOnlySnapshot === undefined);
  let restoring = true, dirtyVectors = false;
  const pending = new Map<string, Promise<void>>();
  let tail = Promise.resolve();

  function saveVectors() {
    if (!cacheEnabled || !dirtyVectors) return;
    const entries = Array.from(vectorIndex, ([id, v]) => [id, v.revision, v.evidenceId, [...v.fact], [...v.query]]);
    const tmp = new URL('memory.vectors.v1.tmp', storageDirectory);
    try {
      writeFileSync(tmp, JSON.stringify({ modelId, entries }));
      renameSync(tmp, cacheFile);
      dirtyVectors = false;
    } catch { /* Derived cache only. The authoritative snapshot remains usable. */ }
  }

  function invalidate(id: string) {
    pending.delete(id);
    if (vectorIndex.delete(id)) dirtyVectors = true;
  }

  function vectorAllowed(id: string, head: Snapshot) {
    return !options.embedPublicOnly || (head.attestation.privacy === 'public-safe' && traitsById.get(id)?.privacy === 'public-safe');
  }

  function precompute(id: string) {
    const head = episodes.get(id);
    if (!embedder || !head || !('attestation' in head) || !vectorAllowed(id, head) || vectorIndex.has(id)) return;
    if (pending.has(id)) return pending.get(id);
    const source = sources.get(head.evidenceId)!.input;
    const current = () => episodes.get(id) === head && pending.get(id) === job &&
      policyVersions.get(head.policyId)?.epoch === head.policyEpoch &&
      policyVersions.get(source.policyId)?.epoch === source.policyEpoch && activeConversationIds.has(id);
    const job: Promise<void> = tail.then(async () => {
      if (!current()) return;
      const { topic, summary, relation, revision } = head.attestation;
      const fact = await embed([topic, summary, relation?.id].filter(Boolean).join('\n'));
      if (!fact || !current()) return;
      const nodes = indexedTerms.get(id)?.nodes;
      const query = await embed(nodes?.length ? nodes.join('、') : deriveQueryViews(summary));
      if (!query || query.length !== fact.length || !current()) return;
      vectorIndex.set(id, { revision, evidenceId: head.evidenceId, fact, query });
      dirtyVectors = true;
    }).finally(() => {
      if (pending.get(id) === job) pending.delete(id);
      if (!pending.size) saveVectors();
    });
    pending.set(id, job);
    tail = job;
    return job;
  }
  const candidates = new Map<string, CandidateEntry>();
  const assessments = new Set<string>();
  const preparedReplies = new WeakMap<ReplyTicket, {
    sessionId: string;
    binding: SessionBinding;
    retentionFilter: RetentionFilter;
    initiative?: Initiative;
    selection: readonly (Pick<Experience, 'episodeId' | 'revision' | 'evidenceId' | 'associationRefs'> & { canWake: boolean })[];
  }>();

  let storageFailed = false;
  let lifecycleDirty = false;

  function write<T extends string | { status: string }>(change: () => T): T {
    if (storageFailed) throw new Error('Memory unavailable after snapshot write failure');
    const result = change();
    const status = typeof result === 'string' ? result : result.status;
    if (!options.persistent || !['accepted', 'pending', 'rejected', 'consolidated'].includes(status)) return result;
    const state: StoredMemory = {
      version: storageVersion, agentId, ownerId, policyVersions: [...policyVersions],
      sources: [...sources.values()], heads: [...episodes], erasedSources: [...erasedSources],
      candidates: [...candidates.values()],
    };
    try {
      writeFileSync(stagingFile, JSON.stringify(state) + '\n', { encoding: 'utf8', flush: true });
      renameSync(stagingFile, stateFile);
      saveReflections();
      if (lifecycleDirty) saveVectors();
      lifecycleDirty = false;
    } catch (error) {
      storageFailed = true;
      throw error;
    }
    return result;
  }

  function authorized(sessionId: string, policyId: string, epoch: number, operation: Operation, purpose: Grant['purpose']) {
    const policy = policies.get(policyId);
    return !storageFailed && bindings.has(sessionId) && policy?.epoch === epoch && (options.sourceAllowed?.(policyId, epoch) ?? true) &&
      (policy.expiresAt === undefined || now() < policy.expiresAt) &&
      policy.grants.some(grant => grant.sessionId === sessionId &&
        grant.operation === operation && grant.purpose === purpose);
  }

  function putHead(id: string, head: Snapshot | Terminal) {
    dropReflections(id);
    invalidate(id);
    activeConversationIds.delete(id);
    deadlines.delete(id);
    traitsById.delete(id);
    const old = episodes.get(id);
    if (old && 'attestation' in old) {
      const topic = old.attestation.topic;
      const ids = byTopic.get(topic);
      ids?.delete(id);
      if (ids?.size === 0) byTopic.delete(topic);
    }
    for (const term of indexedTerms.get(id)?.terms ?? []) {
      const ids = termIndex.get(term)!;
      ids.delete(id);
      if (!ids.size) termIndex.delete(term);
    }
    for (const node of indexedTerms.get(id)?.nodes ?? []) {
      const owners = conceptGraph.get(node)!;
      owners.delete(id);
      if (!owners.size) conceptGraph.delete(node);
    }
    indexedTerms.delete(id);
    episodes.set(id, head);
    const original = episodeAudience.get(id);
    if (original !== undefined) {
      const owned = sharedByAudience.get(original)!;
      owned.delete(id);
      if (!owned.size) sharedByAudience.delete(original);
      episodeAudience.delete(id);
    }
    const origin = 'attestation' in head && head.attestation.kind === 'self' ? sources.get(head.evidenceId)?.origin : undefined;
    if (origin) {
      const owned = sharedByAudience.get(origin.audienceId) ?? new Set<string>();
      owned.add(id);
      sharedByAudience.set(origin.audienceId, owned);
      episodeAudience.set(id, origin.audienceId);
    }
    if ('attestation' in head && head.attestation.kind === 'self' && isOpenPlan(head.attestation)) plannedIds.add(id);
    else plannedIds.delete(id);
    if ('attestation' in head && head.attestation.kind === 'owner-fact') ownerFactIds.add(id);
    else ownerFactIds.delete(id);
    if (!restoring) saveVectors();
    if ('attestation' in head && head.attestation.kind === 'self') {
      const { topic, summary, relation, eventTargetAt } = head.attestation;
      const statement = summary.replace(/^在(?:获准 QQ 群|主人 QQ 私聊)中看到主人提到：/u, '');
      const traits = ownerObservation(statement);
      if (statement !== summary && classifyUtterance(statement) === 'query-only') traits.value = 'trivial';
      traitsById.set(id, traits);
      if (eventTargetAt !== undefined && head.retentionMeta?.memoryState !== 'archived') deadlines.set(id, eventTargetAt);
      if (!head.retentionMeta || head.retentionMeta.memoryState === 'active') {
        activeConversationIds.add(id);
        if (options.persistent && !restoring) precompute(id);
      }
      const ids = byTopic.get(topic) ?? new Set<string>();
      ids.add(id);
      byTopic.set(topic, ids);
      const keyTerms = lexicalTerms(topic + ' ' + (relation?.id ?? ''));
      const terms = new Set([...keyTerms, ...lexicalTerms(summary)]);
      if (head.attestation.scene) terms.add('@origin:' + sources.get(head.evidenceId)!.origin.platform);
      const record = sources.get(head.evidenceId)!;
      if (head.attestation.privacy === 'confidential' || traits.privacy === 'confidential' ||
          (head.attestation.privacy === 'private-locked' && !record.groupUseOnly) ||
          policyVersions.get(head.policyId)?.epoch !== head.policyEpoch ||
          policyVersions.get(record.input.policyId)?.epoch !== record.input.policyEpoch) delete head.conceptGraph;
      let nodes: string[] | undefined;
      if (head.conceptGraph) {
        const links = new Map<string, string[]>();
        for (const word of head.conceptGraph.concepts) links.set(word.normalize('NFKC').toLowerCase(), []);
        for (const [left, , right] of head.conceptGraph.relations) {
          const a = left.normalize('NFKC').toLowerCase(), b = right.normalize('NFKC').toLowerCase();
          links.set(a, [...(links.get(a) ?? []), b]);
          links.set(b, [...(links.get(b) ?? []), a]);
        }
        nodes = [...links.keys()];
        for (const [node, neighbors] of links) {
          const owners = conceptGraph.get(node) ?? new Map<string, string[]>();
          owners.set(id, neighbors);
          conceptGraph.set(node, owners);
          for (const term of lexicalTerms(node)) terms.add(term);
        }
      }
      indexedTerms.set(id, { terms, keyTerms, nodes });
      for (const term of terms) {
        const posted = termIndex.get(term) ?? new Set<string>();
        posted.add(id);
        termIndex.set(term, posted);
      }
    }
  }

  function initialRetention(head: Snapshot): RetentionMeta {
    const { input } = sources.get(head.evidenceId)!;
    const { relation, eventTargetAt } = head.attestation;
    const first = input.occurredAt ?? input.observedAt;
    const last = Math.max(first, head.lastSharedAt ?? first);
    const base = head.retention === 'retain' ? 0.55 : head.retention === 'defer' ? 0.30 : 0.15;
    const importance = Math.min(1, Math.max(base, head.attestation.retentionPriority === 'high' ? 0.85 : 0) + (eventTargetAt !== undefined && eventTargetAt > input.observedAt ? 0.30 : 0) +
      (relation ? 0.10 : 0) + (input.type === 'receipt' ? 0.05 : 0));
    return { importance, stabilityDays: 1.5 * 40 ** importance, difficulty: 10 - 6 * importance,
      memoryState: 'active', lastActivatedAt: last, activationHistory: last === first ? [first] : [first, last] };
  }

  function retrievability(meta: RetentionMeta, at: number) {
    return (1 + (19 / 81) * Math.max(0, at - meta.lastActivatedAt) / (dayMs * meta.stabilityDays)) ** -0.5;
  }

  function cognition(head: Snapshot, at: number): { state: MemoryState; factor: number } {
    if (head.retentionMeta?.memoryState === 'archived') return { state: 'archived', factor: 0 };
    if (retentionMode === 'static') return { state: 'active', factor: 1 };
    if (!head.retentionMeta) {
      head.retentionMeta = initialRetention(head);
      lifecycleDirty = true;
    }
    const meta = head.retentionMeta;
    const due = ((head.attestation.eventTargetAt ?? -1) - at) / dayMs;
    const imminent = due >= 0 && due <= 3;
    const retrievable = fsrs ? retrievability(meta, at) : 1;
    const baseline = Math.log(meta.activationHistory.reduce((sum, mark) =>
      sum + Math.max((at - mark) / dayMs, 0.05) ** -0.5, 0)) +
      1.2 * Math.log(Math.max(retrievable, 0.001)) + 1.5 * meta.importance + (imminent ? 1.2 * Math.exp(-due / 2) : 0);
    const factor = actr ? 1 / (1 + Math.exp(-(baseline + 3))) : imminent ? 1 : retrievable;
    const shortTerm = head.retention === 'ignore' || head.retention === 'defer';
    const active = imminent || ((!actr || baseline >= -1.3) && retrievable >= (shortTerm ? 0.85 : 0.30));
    if (active && meta.memoryState !== 'active') {
      meta.memoryState = 'active';
      activeConversationIds.add(head.attestation.episodeId);
      if (!restoring) precompute(head.attestation.episodeId);
      delete meta.dormantSince;
      lifecycleDirty = true;
    } else if (!active && meta.memoryState === 'active') {
      meta.memoryState = 'dormant';
      meta.dormantSince = at;
      lifecycleDirty = true;
      activeConversationIds.delete(head.attestation.episodeId);
      invalidate(head.attestation.episodeId);
    }
    if (meta.dormantSince !== undefined && at - meta.dormantSince > 90 * dayMs &&
        meta.importance < 0.35 && head.retention !== 'retain') {
      const relation = head.attestation.relation;
      const supportsCurrent = relation && relation.state !== 'activity' && ![...episodes.values()].some(other => {
        const later = 'attestation' in other ? other.attestation.relation : other.relation;
        return later?.id === relation.id && later.generation > relation.generation;
      });
      if (!supportsCurrent) {
        meta.memoryState = 'archived';
        deadlines.delete(head.attestation.episodeId);
        lifecycleDirty = true;
      }
    }
    return { state: meta.memoryState, factor };
  }

  function reinforce(head: Snapshot, signal: Activation, at: number) {
    if (retentionMode === 'static') return;
    const meta = head.retentionMeta ??= initialRetention(head);
    if (signal === 'skip') {
      if (fsrs) {
        meta.stabilityDays = Math.max(1.5, meta.stabilityDays * 0.85);
        meta.difficulty = Math.min(10, meta.difficulty + 0.35);
      }
      return;
    }
    if (fsrs) {
      const [gain, ease] = signal === 'explicit-recall' ? [0.35, 0.40] :
        signal === 'share' ? [0.25, 0.25] : [0.15, 0.10];
      meta.stabilityDays = Math.min(730, meta.stabilityDays * (1 + gain * (11 - meta.difficulty) *
        meta.stabilityDays ** -0.20 * Math.expm1(1.8 * (1 - retrievability(meta, at)))));
      meta.difficulty = Math.max(1, meta.difficulty - ease);
    }
    meta.lastActivatedAt = at;
    meta.activationHistory = [...meta.activationHistory.slice(-7), at];
    meta.memoryState = 'active';
    const id = head.attestation.episodeId;
    if (!activeConversationIds.has(id)) {
      activeConversationIds.add(id);
      precompute(id);
    }
    delete meta.dormantSince;
  }

  function persistLifecycle() {
    if (lifecycleDirty && options.persistent && options.readOnlySnapshot === undefined) write(() => 'accepted');
  }

  function refreshLifecycle() {
    if (retentionMode === 'static') return;
    const at = now();
    for (const id of indexedTerms.keys()) {
      const head = episodes.get(id) as Snapshot;
      if (head.retention === 'retain' || head.retention === 'defer' || head.retention === 'ignore') cognition(head, at);
    }
    persistLifecycle();
  }

  function setRetention(head: Snapshot, retention: Retention) {
    if (head.retention === retention) return;
    if (head.retention === 'retain') dropReflections(head.attestation.episodeId);
    head.retention = retention;
    if (head.attestation.kind === 'owner-fact') return;
    const archived = head.retentionMeta?.memoryState === 'archived';
    if (retentionMode === 'static' && !archived) return;
    if (!archived || retention === 'retain') {
      head.retentionMeta = initialRetention(head);
      activeConversationIds.add(head.attestation.episodeId);
      if (archived) putHead(head.attestation.episodeId, head);
    }
  }

  function validEvidence(input: EvidenceInput, recordedAt: number): boolean {
    return identifier(input.id) && identifier(input.policyId) && positiveRevision(input.policyEpoch) &&
      nonempty(input.sourceRef, 240) && ['reported', 'observed', 'receipt', 'inferred'].includes(input.type) &&
      validAttestation(input.attestation, agentId, ownerId) && supportsPhase(input.type, input.attestation) &&
      timestamp(recordedAt) && timestamp(input.observedAt) && input.observedAt <= recordedAt &&
      (input.occurredAt === null || (timestamp(input.occurredAt) && input.occurredAt <= input.observedAt));
  }

  function ingestEvidence(binding: SessionBinding, input: EvidenceInput): WriteResult {
    const recordedAt = now();
    if (!validEvidence(input, recordedAt) || !binding.allowedEvidence.includes(input.type) ||
        !authorized(binding.sessionId, input.policyId, input.policyEpoch, 'save', 'capture')) return 'denied';
    if (erasedSources.has(input.id)) return 'stale';
    const old = sources.get(input.id);
    if (old) {
      const item = old.input;
      return sameOrigin(old.origin, binding) && item.sourceRef === input.sourceRef &&
        item.type === input.type && item.policyId === input.policyId && item.policyEpoch === input.policyEpoch &&
        item.observedAt === input.observedAt && item.occurredAt === input.occurredAt &&
        sameAttestation(item.attestation, input.attestation) ? 'unchanged' : 'conflict';
    }
    const head = episodes.get(input.attestation.episodeId);
    if (head && !('attestation' in head)) return 'stale';
    const { sessionId, platform, channelId, platformAccountId, principalId, audienceId } = binding;
    const origin = { sessionId, platform, channelId, platformAccountId, principalId, audienceId };
    sources.set(input.id, { input: structuredClone(input), origin, recordedAt,
      ...(input.attestation.privacy === 'private-locked' && { groupUseOnly: true }) });
    return 'accepted';
  }

  function ingestEvent(binding: SessionBinding, input: Extract<EventInput, { attestation: Attestation }>): WriteResult {
    const claim = input.attestation;
    const source = sources.get(input.evidenceId);
    if (!source || !sameOrigin(source.origin, binding) ||
        !binding.allowedEvidence.includes(source.input.type) ||
        !authorized(binding.sessionId, source.input.policyId, source.input.policyEpoch, 'save', 'capture') ||
        !authorized(binding.sessionId, input.policyId, input.policyEpoch, 'save', 'capture') ||
        !sameAttestation(source.input.attestation, claim)) return 'denied';
    const old = episodes.get(claim.episodeId);
    if (old) {
      if (!('attestation' in old) || claim.revision < old.attestation.revision) return 'stale';
      if (claim.revision === old.attestation.revision) {
        return old.operation === input.operation && old.evidenceId === input.evidenceId &&
          old.policyId === input.policyId && old.policyEpoch === input.policyEpoch &&
          sameAttestation(old.attestation, claim) ? 'unchanged' : 'conflict';
      }
      if (old.attestation.kind !== claim.kind || old.attestation.subjectId !== claim.subjectId ||
          old.policyId !== input.policyId) return 'conflict';
    }
    const at = now();
    const head: Snapshot = { ...structuredClone(input), updatedAt: at,
      ...(old && 'attestation' in old && old.initiative && { initiative: old.initiative }) };
    putHead(claim.episodeId, head);
    if (retentionMode !== 'static' && claim.kind === 'self') {
      head.retentionMeta = initialRetention(head);
      if (input.operation === 'record' && (source.input.type === 'observed' || source.input.type === 'receipt') &&
          (claim.phase === 'occurred' || claim.phase === 'completed')) {
        let related: Snapshot | undefined;
        for (const [id, other] of episodes) {
          if (other === head || !('attestation' in other) ||
              (other.attestation.topic !== claim.topic && (!claim.relation || other.attestation.relation?.id !== claim.relation.id)) ||
              (related && other.updatedAt <= related.updatedAt)) continue;
          const visible = visibleExperience(binding, id, 'recall');
          if (visible && (visible.phase === 'occurred' || visible.phase === 'completed') &&
              (visible.evidenceType === 'observed' || visible.evidenceType === 'receipt') &&
              cognition(other, at).state === 'active') related = other;
        }
        if (related) reinforce(related, 'corroborate', at);
      }
    }
    return 'accepted';
  }

  function discoverExperience(binding: SessionBinding, evidenceId: string): DiscoveryResult {
    const source = sources.get(evidenceId);
    if (!source || !sameOrigin(source.origin, binding)) return { status: 'denied' };
    const { attestation, type, occurredAt, observedAt, policyId, policyEpoch } = source.input;
    if (!authorized(binding.sessionId, policyId, policyEpoch, 'save', 'capture')) return { status: 'denied' };
    if (attestation.kind !== 'self') return { status: 'ineligible' };
    if (attestation.phase === 'planned') return { status: 'planned' };
    if (attestation.phase === 'unknown' || (type !== 'observed' && type !== 'receipt')) {
      return { status: 'ineligible' };
    }

    const { episodeId, revision, phase } = attestation;
    const head = episodes.get(episodeId);
    if (head && (!('attestation' in head) || revision < head.attestation.revision)) return { status: 'stale' };
    if (head && revision === head.attestation.revision) {
      return { status: sameAttestation(head.attestation, attestation) ? 'duplicate' : 'conflict' };
    }
    if (head && (head.attestation.kind !== attestation.kind || head.policyId !== policyId)) {
      return { status: 'conflict' };
    }

    const previous = candidates.get(episodeId);
    if (previous) {
      const prior = previous.candidate;
      if (revision < prior.revision) return { status: 'stale' };
      if (revision === prior.revision) {
        const priorSource = sources.get(prior.evidenceId);
        return { status: priorSource && sameAttestation(priorSource.input.attestation, attestation) ? 'duplicate' : 'conflict' };
      }
    }
    const candidate = { episodeId, revision, evidenceId, evidenceType: type, phase, occurredAt, observedAt, proposedAt: now() };
    candidates.set(episodeId, { candidate, status: 'pending' });
    return { status: 'pending', candidate: { ...candidate } };
  }

  // Both sides of an asynchronous evaluation require a current, authorized pending candidate.
  function candidateForEvaluation(binding: SessionBinding, episodeId: string, evidenceId: string) {
    const entry = candidates.get(episodeId);
    const source = sources.get(evidenceId);
    const head = episodes.get(episodeId);
    if (!entry || entry.status !== 'pending' || entry.candidate.evidenceId !== evidenceId ||
        !source || !sameOrigin(source.origin, binding) ||
        (head && (!('attestation' in head) || head.attestation.revision >= entry.candidate.revision))) return;
    const { policyId, policyEpoch } = source.input;
    if (!authorized(binding.sessionId, policyId, policyEpoch, 'save', 'capture') ||
        !authorized(binding.sessionId, policyId, policyEpoch, 'evaluate', 'capture')) return;
    return { entry, summary: source.input.attestation.summary };
  }

  function terminate(input: Extract<EventInput, { episodeId: string }>): WriteResult {
    const { episodeId, revision, operation } = input;
    if (!identifier(episodeId) || !positiveRevision(revision)) return 'denied';
    const old = episodes.get(episodeId);
    const prior = old ? ('attestation' in old ? old.attestation.revision : old.revision) : 0;
    if (old?.operation === operation) return 'unchanged';
    if (old?.operation === 'delete') return 'stale';
    // Governance closes the episode ID regardless of delivery order.
    const relation = old && ('attestation' in old ? old.attestation.relation : old.relation);
    putHead(episodeId, { operation, revision: Math.max(revision, prior), updatedAt: now(),
      ...(relation && relation.generation > 0 ? { relation: { id: relation.id, generation: relation.generation } } : {}) });
    candidates.delete(episodeId);
    if (operation === 'delete') {
      for (const [id, source] of sources) {
        if (source.input.attestation.episodeId === episodeId) {
          sources.delete(id);
          erasedSources.add(id);
        }
      }
    }
    return 'accepted';
  }

  function eraseEvidence(id: string): WriteResult {
    if (!identifier(id)) return 'denied';
    if (erasedSources.has(id)) return 'unchanged';
    return write(() => {
      erasedSources.add(id);
      const source = sources.get(id);
      sources.delete(id);
      if (source) {
        const episodeId = source.input.attestation.episodeId;
        if (candidates.get(episodeId)?.candidate.evidenceId === id) candidates.delete(episodeId);
        const head = episodes.get(episodeId);
        if (head && 'attestation' in head && (head.evidenceId === id || head.attestation.scene?.refs.includes('evidence:' + id))) {
          return terminate({ operation: 'delete', episodeId, revision: head.attestation.revision });
        }
      }
      return 'accepted';
    });
  }

  function retainableFact(episodeId: string, revision: number, evidenceId: string, ownerConfirmed = false) {
    const head = episodes.get(episodeId);
    const source = sources.get(evidenceId);
    if (!head || !('attestation' in head) || head.attestation.revision !== revision || head.evidenceId !== evidenceId || !source) return;
    const { kind, phase } = head.attestation;
    const eligible = kind === 'owner-fact'
      ? ownerConfirmed && source.input.type === 'reported' && source.origin.principalId === ownerId
      : kind === 'self' && (phase === 'occurred' || phase === 'completed') &&
        (source.input.type === 'observed' || source.input.type === 'receipt');
    if (!eligible ||
        !authorized(source.origin.sessionId, source.input.policyId, source.input.policyEpoch, 'save', 'capture') ||
        !authorized(source.origin.sessionId, head.policyId, head.policyEpoch, 'save', 'capture')) return;
    return { head, source };
  }

  function visibleExperience(binding: SessionBinding, id: string, purpose: Purpose, retentionFilter: RetentionFilter = false, rights?: Map<string, number>): Experience | undefined {
    const head = episodes.get(id);
    const ownerFact = retentionFilter === 'owner-fact';
    if (!head || !('attestation' in head) || ((retentionFilter === true || ownerFact) && head.retention !== 'retain')) return;
    const { attestation, policyId, policyEpoch, evidenceId } = head;
    const ordinaryReply = retentionFilter === 'conversation' && head.retention !== 'retain';
    if (ordinaryReply && head.retention !== 'ignore' && head.retention !== 'defer') return;
    if (ownerFact ? attestation.kind !== 'owner-fact' : attestation.kind !== 'self' || attestation.phase === 'unknown') return;
    // Cache only policy operations for this synchronous reader scan. Evidence guards remain per item.
    let access = rights?.get(policyId);
    if (access === undefined) {
      access = !authorized(binding.sessionId, policyId, policyEpoch, 'retrieve', purpose) ||
        !authorized(binding.sessionId, policyId, policyEpoch, 'use', purpose) ? 0 :
        !authorized(binding.sessionId, policyId, policyEpoch, 'disclose', purpose) ? 1 :
        authorized(binding.sessionId, policyId, policyEpoch, 'cite', purpose) ? 3 : 2;
      if (policies.get(policyId)?.epoch === policyEpoch) rights?.set(policyId, access);
    } else if (policies.get(policyId)?.epoch !== policyEpoch) return;
    if (!access) return;
    const record = sources.get(evidenceId);
    if (!record) return;
    const { input: source, origin } = record;
    let useOnly = false;
    const groupReader = binding.platform === 'qq' && /^group[:-]/u.test(binding.audienceId);
    const classifiedSource = ownerFact || ordinaryReply || attestation.privacy !== undefined || attestation.topic === 'qq-owner-pilot' ||
      policyId === 'desktop-deliverables' || policyId === 'qq-owner-private';
    if (classifiedSource || groupReader) {
      const traits = traitsById.get(id) ?? ownerObservation(attestation.summary);
      if (retentionFilter === 'conversation' && traits.value === 'trivial') return;
      const stored = attestation.privacy ?? (classifiedSource ? 'source-local' : traits.privacy);
      const level = stored === 'confidential' || traits.privacy === 'confidential' ||
          (stored === 'private-locked' && !record.groupUseOnly) ? 'confidential' :
        stored === 'private-locked' || (stored === 'public-safe' && traits.privacy === 'private-locked') ? 'private-locked' : stored;
      const ownerReader = isOwnerAudience(binding, ownerId);
      useOnly = groupReader && level === 'private-locked' && (ownerFact || retentionFilter === 'conversation') && purpose === 'reply';
      if (groupReader && level !== 'public-safe' && !useOnly) return;
      if (!ownerReader && !useOnly && level !== 'public-safe' &&
          (level !== 'source-local' || origin.platform !== binding.platform || origin.audienceId !== binding.audienceId)) return;
    }
    if (options.sourceReadable?.(source.policyId, source.policyEpoch, evidenceId, binding.sessionId, purpose) === false) return;
    const distinct = source.policyId !== policyId || source.policyEpoch !== policyEpoch;
    if (distinct && (!authorized(binding.sessionId, source.policyId, source.policyEpoch, 'retrieve', purpose) ||
        !authorized(binding.sessionId, source.policyId, source.policyEpoch, 'use', purpose))) return;
    if (!useOnly && (distinct ? access < 2 ||
        !authorized(binding.sessionId, source.policyId, source.policyEpoch, 'cite', purpose) ||
        !authorized(binding.sessionId, source.policyId, source.policyEpoch, 'disclose', purpose) : access < 3)) return;
    const nodes = retentionFilter === 'conversation' && !useOnly ? indexedTerms.get(id)?.nodes : undefined;
    return {
      ...(ownerFact && { kind: 'owner-fact' as const }),
      ...(useOnly && { disclosable: false as const }),
      ...(nodes && { concepts: [...nodes] }),
      episodeId: id, revision: attestation.revision, topic: attestation.topic, phase: attestation.phase,
      summary: attestation.summary, occurredAt: source.occurredAt, observedAt: source.observedAt,
      evidenceId, evidenceType: source.type,
      ...(retentionMode !== 'static' && { originContext: {
        platform: origin.platform,
        channelId: /(?:^|[_.-])group(?:$|[_.-])/iu.test(origin.channelId) ? 'group' :
          /(?:^|[_.-])(?:private|dm)(?:$|[_.-])/iu.test(origin.channelId) ? 'private' : 'channel',
        sameAudience: origin.audienceId === binding.audienceId,
      } }),
    };
  }

  function initiativeExperience(binding: SessionBinding, id: string, mode: Initiative, at: number,
    checkCooldown: boolean, rights?: Map<string, number>, cooldownMs?: number) {
    if (options.readOnlySnapshot !== undefined) return;
    const row = visibleExperience(binding, id, 'reply', mode === 'proactive' ? 'conversation' : false, rights);
    if (!row || row.disclosable === false || (row.evidenceType !== 'observed' && row.evidenceType !== 'receipt')) return;
    const head = episodes.get(id) as Snapshot;
    const traits = traitsById.get(id)!;
    if (head.metaTest || head.retention === 'rejected' || traits.value === 'trivial') return;
    if (binding.platform === 'qq' && /^group[:-]/u.test(binding.audienceId)) {
      const { origin } = sources.get(row.evidenceId)!;
      if (head.attestation.privacy !== 'public-safe' || traits.privacy !== 'public-safe' ||
          (origin.platform === 'qq' && /^private[:-]/u.test(origin.audienceId))) return;
    }
    const last = checkCooldown ? head.initiative?.find(([audience]) => audience === binding.audienceId)?.[1] : undefined;
    if (mode === 'proactive') {
      const proactiveAt = last?.proactiveAt ?? (last?.proactiveCount === undefined ? last?.at : undefined);
      if (plannedIds.has(id) || (proactiveAt !== undefined && at - proactiveAt < (cooldownMs ?? audienceStatus(binding, at).cooldownMs)) ||
          cognition(head, at).state !== 'active') return;
      return row;
    }
    const owner = isOwnerAudience(binding, ownerId);
    const age = at - (head.attestation.eventTargetAt ?? row.observedAt);
    if (!owner || !plannedIds.has(id) || age < dayMs / 2 || age > 3 * dayMs ||
        last?.revision === row.revision || cognition(head, at).state !== 'active') return;
    return { ...row, phase: 'planned' as const };
  }

  // Only retained observations with the original source generation can support an inference.
  function reflectionSource(id: string) {
    const head = episodes.get(id);
    if (!head || !('attestation' in head) || head.retention !== 'retain' || head.metaTest ||
        head.attestation.kind !== 'self') return;
    const record = sources.get(head.evidenceId);
    if (!record || record.input.type !== 'observed' ||
        (head.attestation.phase !== 'completed' && head.attestation.phase !== 'occurred')) return;
    for (const source of [head, record.input]) {
      const policy = policyVersions.get(source.policyId);
      if (policy?.epoch !== source.policyEpoch || (policy.expiresAt !== undefined && now() >= policy.expiresAt)) return;
    }
    const level = head.attestation.privacy, traits = traitsById.get(id)!.privacy;
    if ((level !== 'public-safe' && level !== 'private-locked') || traits === 'confidential' ||
        (level === 'private-locked' && !record.groupUseOnly)) return;
    const privacy = level === 'private-locked' || traits === 'private-locked' ? 'private-locked' as const : 'public-safe' as const;
    return { head, record, privacy };
  }

  function reflectionInput(binding: SessionBinding, id: string, granted: ReflectionGrant) {
    const src = reflectionSource(id);
    if (!src) return;
    const { head, record } = src;
    const writerId = record.origin.sessionId, writer = bindings.get(writerId);
    if (!writer || !sameOrigin(record.origin, writer) || !writer.allowedEvidence.includes(record.input.type) ||
        !authorized(writerId, record.input.policyId, record.input.policyEpoch, 'evaluate', 'capture') ||
        !granted(writerId, record.input)) return;
    const row = visibleExperience(binding, id, 'reply', 'conversation');
    if (!row || row.disclosable === false || cognition(head, now()).state !== 'active') return;
    return { privacy: src.privacy, source: { episodeId: id, revision: row.revision, evidenceId: row.evidenceId, summary: row.summary, phase: row.phase } };
  }

  function visibleReflection(binding: SessionBinding, card: Reflection): Reflection | undefined {
    let restricted = card.privacy === 'private-locked' && binding.platform === 'qq' && /^group[:-]/u.test(binding.audienceId);
    for (const ref of card.derivedFrom) {
      const row = visibleExperience(binding, ref.episodeId, 'reply', 'conversation');
      if (!row || row.revision !== ref.revision || row.evidenceId !== ref.evidenceId) return;
      restricted ||= row.disclosable === false;
    }
    return structuredClone(restricted ? { ...card, disclosable: false } : card);
  }

  function linksVisible(binding: SessionBinding, refs: Experience['associationRefs']) {
    return !refs || refs.every(ref => {
      const row = visibleExperience(binding, ref.episodeId, 'reply', 'conversation');
      return row?.evidenceId === ref.evidenceId && row.revision === ref.revision && row.disclosable !== false;
    });
  }

  function validQuery(topic: string | undefined, purpose: Purpose, selection?: ExperienceSelection): boolean {
    const { queryText, topicQueryText, maxItems, maxTokenBudget, minScore, subjectId } = selection ?? {};
    return (topic === undefined ? typeof queryText === 'string' : identifier(topic)) &&
      (purpose === 'recall' || purpose === 'reply') && (subjectId === undefined || subjectId === agentId) &&
      (queryText === undefined || typeof queryText === 'string') &&
      (topicQueryText === undefined || typeof topicQueryText === 'string') &&
      (maxItems === undefined || (Number.isSafeInteger(maxItems) && maxItems >= 0)) &&
      (maxTokenBudget === undefined || (Number.isSafeInteger(maxTokenBudget) && maxTokenBudget >= 0)) &&
      (minScore === undefined || (Number.isFinite(minScore) && minScore >= 0));
  }

  function visibleExperiences(binding: SessionBinding, ids: Iterable<string>, purpose: Purpose,
    selection: ExperienceSelection | undefined, retentionFilter: RetentionFilter): Experience[] {
    const interval = selection?.occurredBetween;
    const experiences: Experience[] = [];
    for (const id of ids) {
      const experience = visibleExperience(binding, id, purpose, retentionFilter);
      if (!experience) continue;
      if (selection && (experience.phase === 'planned' || experience.evidenceType === 'reported' ||
          experience.evidenceType === 'inferred')) continue;
      if (interval && (experience.occurredAt === null ||
          !(experience.occurredAt >= (interval.from ?? 0) && experience.occurredAt <= (interval.to ?? Infinity)))) continue;
      experiences.push(experience);
    }
    return experiences;
  }

  function scoreTerms(experiences: readonly Experience[], terms: ReadonlySet<string>) {
    const docs = experiences.map(({ episodeId }) => ({ episodeId, ...indexedTerms.get(episodeId)! }));
    const frequency = new Map<string, number>();
    let length = 0;
    for (const doc of docs) {
      length += doc.terms.size;
      for (const term of terms) {
        if (doc.terms.has(term)) frequency.set(term, (frequency.get(term) ?? 0) + 1);
      }
    }
    const averageLength = length / docs.length || 1;
    const idf = new Map([...frequency].map(([term, df]) => [term, Math.log1p((docs.length - df + 0.5) / (df + 0.5))]));
    return new Map(docs.map(doc => {
      let weight = 0, overlap = 0, keyMatch = 0;
      for (const term of terms) {
        if (!doc.terms.has(term)) continue;
        weight += idf.get(term)!;
        overlap++;
        if (doc.keyTerms.has(term)) keyMatch++;
      }
      const bm25 = (weight * 2.2) / (1 + 1.2 * (0.25 + 0.75 * doc.terms.size / averageLength));
      return [doc.episodeId, { overlap, keyMatch: keyMatch / terms.size,
        lexical: (bm25 / (1 + bm25)) * overlap / terms.size }];
    }));
  }

  function rankExperiences(binding: SessionBinding, topic: string | undefined, purpose: Purpose,
    selection: ExperienceSelection | undefined, retentionFilter: RetentionFilter,
    semantic?: { text: string; vectorRanks: ReadonlyMap<string, number>; similarities: ReadonlyMap<string, number>; pool: Experience[] }): ExperienceSearchResult {
    const { queryText, topicQueryText, maxItems, maxTokenBudget, minScore, explicitRecall, recentEvidenceIds } = selection ?? {};
    const rankText = semantic?.text ?? queryText ?? topicQueryText;
    const terms = rankText === undefined ? undefined : lexicalTerms(rankText);
    const currentTime = now();
    const platform = retentionFilter === 'conversation' && rankText ? conversationPlatform(rankText) : undefined;
    const lookup = platform ? [...(terms ?? []), '@origin:' + platform] : terms;
    const supplied = semantic?.pool ?? visibleExperiences(binding, topic === undefined
      ? new Set([...(lookup ?? [])].flatMap(term => [...(termIndex.get(term) ?? [])]))
      : byTopic.get(topic) ?? [], purpose, selection, retentionFilter);
    const tuning = selection?.proactive ? audienceStatus(binding, currentTime) : undefined;
    const proactive = tuning !== undefined;
    const eligibleForInitiative = (row: Experience) =>
      !tuning || initiativeExperience(binding, row.episodeId, 'proactive', currentTime, true, undefined, tuning.cooldownMs) !== undefined;
    const pool = proactive ? supplied.filter(eligibleForInitiative) : supplied;
    type Path = NonNullable<Experience['associationRefs']>;
    const paths = new Map<string, Path>();
    if (retentionFilter === 'conversation' && rankText && conceptGraph.size) {
      const query = rankText.normalize('NFKC').toLowerCase();
      const queue = new Map<string, Path>();
      for (let i = 0; i < query.length; i++) {
        for (let end = i + 1; end <= Math.min(i + 32, query.length); end++) {
          const node = query.slice(i, end);
          if (conceptGraph.has(node)) queue.set(node, []);
        }
      }
      const present = new Set(pool.map(row => row.episodeId));
      for (const [node, path] of queue) {
        const owners = conceptGraph.get(node);
        if (!owners) continue;
        // An inaccessible edge must not help find another, otherwise visible, episode.
        for (const row of visibleExperiences(binding, owners.keys(), purpose, selection, 'conversation')) {
          const id = row.episodeId;
          const head = episodes.get(id) as Snapshot;
          if (!eligibleForInitiative(row) || row.disclosable === false || (head.metaTest && !explicitRecall) ||
              cognition(head, currentTime).state !== 'active') continue;
          if (path.length < 2) for (const next of owners.get(id)!) {
            if (!queue.has(next)) queue.set(next, [...path, { episodeId: id, revision: row.revision, evidenceId: row.evidenceId }]);
          }
          if (topic !== undefined && row.topic !== topic) continue;
          if (!paths.has(id)) paths.set(id, path);
          if (!present.has(id)) { pool.push(row); present.add(id); }
        }
      }
    }
    if (!semantic && queryText !== undefined && !terms?.size && !paths.size) return { status: 'insufficient-evidence' };
    const visible = pool
      .filter(row => retentionFilter !== 'conversation' || explicitRecall || !(episodes.get(row.episodeId) as Snapshot).metaTest)
      .map(experience => ({ experience, ...cognition(episodes.get(experience.episodeId) as Snapshot, currentTime) }))
      .filter(row => row.state !== 'archived' && (row.state === 'active' || explicitRecall || retentionFilter !== 'conversation' ||
        (episodes.get(row.experience.episodeId) as Snapshot).retention === 'retain'));
    let cueScores: ReturnType<typeof scoreTerms> | undefined;
    const eligible = visible.filter(({ experience, state }) => {
      if (state === 'active') return true;
      if (topic !== undefined && (explicitRecall ||
          (selection?.occurredBetween?.from !== undefined && selection.occurredBetween.to !== undefined))) return true;
      if (!terms?.size) return false;
      const doc = indexedTerms.get(experience.episodeId)!;
      if (explicitRecall) return [...terms].some(term => doc.terms.has(term));
      if (![...terms].some(term => doc.keyTerms.has(term))) return false;
      cueScores ??= scoreTerms(visible.map(row => row.experience), terms);
      return cueScores.get(experience.episodeId)!.lexical >= 0.45;
    });
    const experiences = eligible.map(row => row.experience);
    if (!experiences.length) return { status: 'insufficient-evidence' };
    const byTime = (left: Experience, right: Experience) => {
      const leftTime = selection ? left.occurredAt ?? left.observedAt : left.observedAt;
      const rightTime = selection ? right.occurredAt ?? right.observedAt : right.observedAt;
      if (retentionFilter === 'conversation') {
        const priority = Number((episodes.get(right.episodeId) as Snapshot).retention === 'retain') -
          Number((episodes.get(left.episodeId) as Snapshot).retention === 'retain');
        if (priority) return priority;
      }
      return rightTime - leftTime || left.episodeId.localeCompare(right.episodeId);
    };
    const recent = new Set(explicitRecall ? [] : recentEvidenceIds);
    // In a platform-only recap, repeated words like “说了什么” carry no topic information.
    const recap = platform && /^(?:我|你|我们|刚才|刚刚|最近|之前|上次|还记得|在|桌面|电脑|desktop|qq|群里|群聊|群中|私聊|端|上|的|都)*(?:[说聊讲谈发提][了过到]?些?(?:什么|啥|哪些)|那[些句]话|消息|对话)(?:内容|话|呀|啊|呢|吗)*$/iu
      .test(rankText!.replace(/[\s\p{P}]/gu, ''));
    const origins = platform && termIndex.get('@origin:' + platform);
    const platformScenes = !proactive && origins ? new Set(eligible
      .filter(({ experience, state }) => state === 'active' && origins.has(experience.episodeId))
      .map(row => row.experience)) : undefined;
    let latest: Experience | undefined;
    if (recap && platformScenes) {
      for (const experience of platformScenes) {
        if (experience.disclosable === false || recent.has(experience.evidenceId)) continue;
        if (!latest || (experience.occurredAt ?? experience.observedAt) > (latest.occurredAt ?? latest.observedAt)) latest = experience;
      }
    }
    const feedbackActive = purpose === 'reply' && selection !== undefined &&
      experiences.some(({ episodeId }) => {
        const head = episodes.get(episodeId) as Snapshot;
        return head.shareCount || head.skipCount;
      });
    if (!semantic && !paths.size && !terms?.size && !recent.size && !feedbackActive &&
        maxItems === undefined && maxTokenBudget === undefined && minScore === undefined) {
      return { status: 'supported', experiences: experiences.sort(byTime).slice(0, 3) };
    }

    const scores = terms?.size ? scoreTerms(experiences, terms) : undefined;
    const threshold = minScore ?? (queryText === undefined && !semantic ? 0.5 : 0.1);
    let recentlySuppressed = false;
    const anchors = extractEntityAnchors(rankText ?? '');
    const ranked: { experience: Experience; score: number; reserveOnly: boolean }[] = [];
    const fusion: { experience: Experience; lexical: number; weight: number; sourceBonus: number; association: number }[] = [];
    function addRank(experience: Experience, score: number, recentWeight: number, reserveOnly = false) {
      const summary = experience.summary;
      if (anchors.names.some(name => summary.includes(name) || experience.concepts?.includes(name))) score += 0.35;
      else if (anchors.names.length && !paths.has(experience.episodeId) && !scores?.get(experience.episodeId)?.overlap)
        score *= Math.max(0.1, (semantic?.similarities.get(experience.episodeId) ?? 0) ** 2);
      if (anchors.time) {
        const other = extractEntityAnchors(summary).time;
        if (other && other.replace('星期', '周') !== anchors.time.replace('星期', '周')) score *= 0.15;
      }
      if ((episodes.get(experience.episodeId) as Snapshot).attestation.scene) score *= 1.15;
      const adjusted = recent.has(experience.evidenceId) ? score * recentWeight : score;
      if (score < threshold) return;
      if (adjusted < threshold && !platformScenes?.has(experience)) {
        recentlySuppressed = true;
        return;
      }
      ranked.push({ experience, score: adjusted, reserveOnly: reserveOnly || adjusted < threshold });
    }
    for (const { experience, state, factor } of eligible) {
      const head = episodes.get(experience.episodeId) as Snapshot;
      const path = paths.get(experience.episodeId);
      const association = path ? 1 / (1 + path.length) : 0;
      const matchesPlatform = platformScenes?.has(experience);
      const sourceBonus = experience === latest ? 3 : matchesPlatform ? 1 : 0;
      let relevance = 1;
      let keyMatch = 0;
      let lexical = 0;
      const signal = scores?.get(experience.episodeId);
      if (tuning) {
        const cosine = semantic?.similarities.get(experience.episodeId) ?? 0;
        const entity = anchors.names.some(name => experience.summary.includes(name) || experience.concepts?.includes(name));
        const lexical = signal?.lexical ?? 0;
        if (lexical + (entity ? 0.24 : 0) < tuning.lexical &&
            !(cosine >= tuning.cosine && (lexical >= 0.10 || association > 0))) continue;
      }
      if (signal) {
        const { overlap } = signal;
        if (!semantic && !overlap && !association && !matchesPlatform && queryText !== undefined) continue;
        lexical = signal.lexical;
        relevance = queryText === undefined ? 1 + 0.75 * lexical : lexical;
        keyMatch = signal.keyMatch;
      }
      const days = head.retention === 'retain' ? 180 : 14;
      const age = Math.max(0, currentTime - (experience.occurredAt ?? experience.observedAt));
      const shares = head.shareCount ?? 0, skips = head.skipCount ?? 0;
      const strength = (1 + 0.15 * (shares - skips) / (4 + shares + skips)) *
        (retentionFilter === 'conversation' && head.retention !== 'retain' ? 0.95 : 1);
      const freshness = retentionMode === 'static' ? 0.75 + 0.25 * Math.exp(-age / (days * dayMs)) :
        state === 'dormant' ? 1 : factor;
      if (semantic) {
        const lexicalScore = lexical + 0.2 * keyMatch;
        fusion.push({ experience, lexical: state === 'dormant' ? Math.max(lexicalScore, threshold, Number.EPSILON) : lexicalScore,
          weight: freshness * strength, sourceBonus, association });
      } else {
        const score = ((relevance + sourceBonus + association) * freshness + 0.2 * keyMatch) * strength;
        addRank(experience, state === 'dormant' && explicitRecall ? Math.max(score, threshold) : score, 0.1,
          !!matchesPlatform && !association && !recap && queryText !== undefined && !signal?.overlap);
      }
    }
    if (semantic) {
      const lexRanks = new Map(fusion.filter(row => row.lexical >= threshold && row.lexical > 0)
        .sort((a, b) => b.lexical - a.lexical || byTime(a.experience, b.experience))
        .map(({ experience }, index) => [experience.episodeId, index + 1]));
      const coarse = fusion.map(({ experience, weight, sourceBonus, association }) => {
        const lexRank = lexRanks.get(experience.episodeId) ?? Infinity;
        const vecRank = semantic.vectorRanks.get(experience.episodeId) ?? Infinity;
        const rrf = rrfAlpha / (rrfK + lexRank) + (1 - rrfAlpha) / (rrfK + vecRank);
        // Scale rank-one agreement to 1 so minScore remains usable.
        return { experience, weight, sourceBonus, score: rrf * (rrfK + 1) + association + (rrf || association || recap ? sourceBonus : 0) };
      }).sort((a, b) => b.score - a.score || byTime(a.experience, b.experience));
      for (const [index, { experience, weight, score, sourceBonus }] of coarse.entries()) {
        // Only the reserved slot may draw from outside the ordinary shortlist.
        if (index >= 12 && !platformScenes?.size) break;
        const reserveOnly = index >= 12 || !score;
        if (reserveOnly && !platformScenes?.has(experience)) continue;
        addRank(experience, (score || sourceBonus) * weight, 0.05, reserveOnly);
      }
    }
    ranked.sort((left, right) => right.score - left.score || byTime(left.experience, right.experience));
    const limit = maxItems ?? 3;
    let remaining = maxTokenBudget ?? Infinity;
    function cost(experience: Experience) {
      if (maxTokenBudget === undefined) return 0;
      const json = JSON.stringify(experience);
      const han = json.match(/\p{Script=Han}/gu)?.length ?? 0;
      return han + Math.ceil((json.length - han) / 4);
    }
    // Reserve both space and tokens, preserving score order in the returned list.
    let reserved = limit && platformScenes
      ? ranked.find(row => platformScenes.has(row.experience) && cost(row.experience) <= remaining)?.experience
      : undefined;
    if (reserved) remaining -= cost(reserved);
    const packed: Experience[] = [];
    for (const { experience, reserveOnly } of ranked) {
      if (experience === reserved) {
        packed.push(experience);
        reserved = undefined;
        continue;
      }
      if (reserved && packed.length === 2) {
        packed.push(reserved);
        reserved = undefined;
      }
      if (packed.length >= limit - (reserved ? 1 : 0)) break;
      if (reserveOnly || packed.includes(experience)) continue;
      const estimate = cost(experience);
      if (estimate > remaining) continue;
      remaining -= estimate;
      packed.push(experience);
    }
    if (reserved) packed.push(reserved);
    if (packed.length) return { status: 'supported', experiences: packed.map(row => {
      const path = paths.get(row.episodeId);
      return path?.length ? { ...row, associationRefs: path } : row;
    }) };
    return !ranked.length && recentlySuppressed
      ? { status: 'insufficient-evidence', reason: 'recently-mentioned' }
      : { status: 'insufficient-evidence' };
  }

  async function embed(text: string): Promise<Float32Array | undefined> {
    let cancelDeadline: (() => void) | undefined;
    const deadline = new Promise<undefined>(resolve => {
      const timer = setTimeout(resolve, embedderTimeoutMs);
      cancelDeadline = () => clearTimeout(timer);
    });
    let result: Float32Array | number[] | undefined;
    try {
      result = await Promise.race([embedder!(text), deadline]);
    } catch {
      return;
    } finally {
      cancelDeadline?.();
    }
    if (!(result instanceof Float32Array || Array.isArray(result)) || !result.length) return;
    let squares = 0;
    for (const value of result) {
      if (!Number.isFinite(value)) return;
      squares += value * value;
    }
    const norm = Math.sqrt(squares);
    if (norm > 0 && Number.isFinite(norm)) return Float32Array.from(result, value => value / norm);
  }

  async function semanticReply(binding: SessionBinding, topic: string | undefined, selection: ExperienceSelection,
    userText: string): Promise<ExperienceSearchResult> {
    const text = (selection.queryText ?? selection.topicQueryText ?? userText).trim();
    const lexical = (): ExperienceSearchResult => bindings.get(binding.sessionId) === binding
      ? rankExperiences(binding, topic, 'reply', selection, 'conversation')
      : { status: 'insufficient-evidence' };
    const at = now();
    for (const [id, target] of deadlines) {
      if (target < at) deadlines.delete(id);
      else if (target - at <= 3 * dayMs) activeConversationIds.add(id);
    }
    if (!text || !activeConversationIds.size) return lexical();
    const query = await embed(text);
    if (!query || bindings.get(binding.sessionId) !== binding) return lexical();
    const terms = lexicalTerms(text);
    const platform = conversationPlatform(text);
    if (platform) terms.add('@origin:' + platform);
    const lexicalIds = new Set<string>();
    for (const term of terms) for (const id of termIndex.get(term) ?? []) {
      if (activeConversationIds.has(id) || selection.explicitRecall || indexedTerms.get(id)?.keyTerms.has(term)) lexicalIds.add(id);
    }
    const pool = new Map<string, Experience>();
    const matches: { row: Experience; score: number }[] = [];
    const rights = new Map<string, number>();
    let yielded = false;
    const interval = selection.occurredBetween;
    const tuning = selection.proactive ? audienceStatus(binding, at) : undefined;
    for (const id of activeConversationIds) {
      const head = episodes.get(id) as Snapshot;
      if (head.metaTest && !selection.explicitRecall) continue;
      if (!head.retention || head.retention === 'rejected' || head.retention === 'assessing') continue;
      if (topic !== undefined && head.attestation.topic !== topic) continue;
      let row = tuning ? initiativeExperience(binding, id, 'proactive', at, true, rights, tuning.cooldownMs) :
        visibleExperience(binding, id, 'reply', 'conversation', rights);
      if (!row || row.phase === 'planned' || row.evidenceType === 'reported' || row.evidenceType === 'inferred' || (interval && (row.occurredAt === null ||
          row.occurredAt < (interval.from ?? 0) || row.occurredAt > (interval.to ?? Infinity)))) continue;
      if (cognition(head, at).state !== 'active') continue;
      if (!vectorAllowed(id, head)) {
        if (lexicalIds.delete(id) || topic !== undefined) pool.set(id, row);
        continue;
      }
      let pair = vectorIndex.get(id);
      if (!pair) {
        yielded = true;
        await precompute(id);
        rights.clear();
        if (bindings.get(binding.sessionId) !== binding) return lexical();
        row = tuning ? initiativeExperience(binding, id, 'proactive', now(), true, undefined, tuning.cooldownMs) :
          visibleExperience(binding, id, 'reply', 'conversation');
        if (!row || row.evidenceId !== head.evidenceId) continue;
        pair = vectorIndex.get(id);
      }
      if (!pair || pair.fact.length !== query.length) return lexical();
      if (lexicalIds.delete(id) || topic !== undefined) pool.set(id, row);
      options.onVectorCompare?.();
      const score = dualCosine(query, pair.fact, pair.query);
      if (score >= minSemanticCosine && score > 0) matches.push({ row, score });
    }
    if (!matches.length) return lexical();
    const dormant = topic === undefined ? [...lexicalIds].filter(id => !activeConversationIds.has(id)) : [...(byTopic.get(topic) ?? [])].filter(id => !activeConversationIds.has(id));
    for (const row of visibleExperiences(binding, dormant, 'reply', selection, 'conversation')) pool.set(row.episodeId, row);
    const vectorRanks = new Map<string, number>();
    const similarities = new Map<string, number>();
    // Keep lexical hits in the vector ranking even below its first twelve.
    const ordered = matches.sort((a, b) => b.score - a.score);
    for (const [index, { row, score }] of ordered.entries()) {
      if (index >= 12 && !pool.has(row.episodeId)) continue;
      vectorRanks.set(row.episodeId, index + 1);
      similarities.set(row.episodeId, score);
      pool.set(row.episodeId, row);
    }
    if (yielded) {
      for (const [id, row] of pool) {
        const current = visibleExperience(binding, id, 'reply', 'conversation');
        if (current?.evidenceId !== row.evidenceId || current.revision !== row.revision) pool.delete(id);
        else pool.set(id, current);
      }
    }
    return rankExperiences(binding, topic, 'reply', selection, 'conversation', { text, vectorRanks, similarities, pool: [...pool.values()] });
  }

  function prepareTicket(binding: SessionBinding, result: ExperienceSearchResult, retentionFilter: RetentionFilter,
    initiative?: Initiative): ReplyPreparation {
    persistLifecycle();
    if (result.status === 'insufficient-evidence') return result;
    const ticket: ReplyTicket = { [replyTicket]: true };
    preparedReplies.set(ticket, {
      sessionId: binding.sessionId,
      binding,
      retentionFilter,
      initiative,
      selection: result.experiences.map(({ episodeId, revision, evidenceId, associationRefs }) => ({
        episodeId, revision, evidenceId, associationRefs, canWake: (episodes.get(episodeId) as Snapshot).retentionMeta?.memoryState === 'dormant',
      })),
    });
    return { status: 'prepared', ticket };
  }

  if (options.persistent || options.readOnlySnapshot !== undefined) {
    let content = options.readOnlySnapshot;
    if (content === undefined) try {
      content = readFileSync(stateFile, 'utf8');
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    if (content !== undefined) {
      const state: StoredMemory = JSON.parse(content);
      if (state?.version !== storageVersion || state.agentId !== agentId || state.ownerId !== ownerId ||
          ![state.policyVersions, state.sources, state.heads, state.erasedSources, state.candidates].every(Array.isArray)) {
        throw new Error('Unsupported memory snapshot or mismatched identity');
      }
      for (const [id, version] of state.policyVersions) {
        if (!identifier(id) || !positiveRevision(version.epoch) || policyVersions.has(id) ||
            (version.expiresAt !== undefined && !timestamp(version.expiresAt))) throw new Error('Invalid stored policy version');
        policyVersions.set(id, { epoch: version.epoch, expiresAt: version.expiresAt });
      }
      for (const id of state.erasedSources) {
        if (!identifier(id)) throw new Error('Invalid erased evidence ID');
        erasedSources.add(id);
      }
      for (const source of state.sources) {
        const { input, origin, recordedAt } = source;
        if (![origin.sessionId, origin.platform, origin.channelId, origin.platformAccountId,
          origin.principalId, origin.audienceId].every(identifier) || !validEvidence(input, recordedAt) ||
            input.policyEpoch > (policyVersions.get(input.policyId)?.epoch ?? 0) ||
            sources.has(input.id) || erasedSources.has(input.id)) throw new Error('Invalid stored evidence');
        sources.set(input.id, source);
      }
      for (const [id, head] of state.heads) {
        if (!identifier(id) || episodes.has(id) || !timestamp(head.updatedAt)) throw new Error('Invalid stored episode');
        if (head.operation === 'record' || head.operation === 'correct') {
          if (head.retention !== undefined && !['assessing', 'retain', 'defer', 'ignore', 'rejected'].includes(head.retention)) {
            throw new Error('Invalid fact retention state');
          }
          if (![head.deferCount, head.nextReviewAt, head.reviewFailures, head.shareCount, head.skipCount, head.lastSharedAt]
            .every(value => value === undefined || timestamp(value))) throw new Error('Invalid fact review or feedback metadata');
          if (head.initiative !== undefined && (!Array.isArray(head.initiative) ||
              !head.initiative.every(([audience, entry]) => identifier(audience) && timestamp(entry?.at) &&
                positiveRevision(entry.count) && positiveRevision(entry.revision) &&
                (entry.proactiveCount === undefined || timestamp(entry.proactiveCount) && entry.proactiveCount <= entry.count) &&
                (entry.proactiveAt === undefined || timestamp(entry.proactiveAt))))) throw Error('Invalid initiative history');
          const meta = head.retentionMeta;
          if (meta !== undefined && (!meta || ![meta.importance, meta.stabilityDays, meta.difficulty].every(Number.isFinite) ||
              meta.importance < 0.1 || meta.importance > 1 || meta.stabilityDays < 1.5 || meta.stabilityDays > 730 ||
              meta.difficulty < 1 || meta.difficulty > 10 || !['active', 'dormant', 'archived'].includes(meta.memoryState) ||
              !timestamp(meta.lastActivatedAt) || !Array.isArray(meta.activationHistory) || meta.activationHistory.length < 1 ||
              meta.activationHistory.length > 8 || !Array.from(meta.activationHistory).every(timestamp) ||
              (meta.dormantSince !== undefined && !timestamp(meta.dormantSince)))) throw new Error('Invalid retention metadata');
          const source = sources.get(head.evidenceId)?.input;
          if (head.attestation.episodeId !== id || !source || !sameAttestation(source.attestation, head.attestation) ||
              !positiveRevision(head.policyEpoch) || head.policyEpoch > (policyVersions.get(head.policyId)?.epoch ?? 0)) {
            throw new Error('Invalid episode evidence or policy');
          }
        } else if ((head.operation !== 'withdraw' && head.operation !== 'delete') || !positiveRevision(head.revision)) {
          throw new Error('Invalid episode tombstone');
        }
        if (!('attestation' in head) && head.relation !== undefined &&
            (!head.relation || !identifier(head.relation.id) || !positiveRevision(head.relation.generation))) {
          throw new Error('Invalid relationship tombstone');
        }
        if ('attestation' in head && head.conceptGraph) head.conceptGraph = associations(head.conceptGraph);
        putHead(id, head);
      }
      for (const entry of state.candidates) {
        const candidate = entry.candidate;
        const source = sources.get(candidate.evidenceId)?.input;
        const head = episodes.get(candidate.episodeId);
        if (!source || candidates.has(candidate.episodeId) || (head && !('attestation' in head)) ||
            !['pending', 'rejected', 'consolidated'].includes(entry.status) ||
            source.attestation.kind !== 'self' || candidate.episodeId !== source.attestation.episodeId ||
            candidate.revision !== source.attestation.revision || candidate.phase !== source.attestation.phase ||
            (candidate.phase !== 'occurred' && candidate.phase !== 'completed') ||
            candidate.evidenceType !== source.type || candidate.occurredAt !== source.occurredAt ||
            candidate.observedAt !== source.observedAt || !timestamp(candidate.proposedAt) ||
            (entry.recommendation !== undefined && !validRecommendation(entry.recommendation, candidate.evidenceId))) {
          throw new Error('Invalid stored candidate');
        }
        candidates.set(candidate.episodeId, entry);
      }
    }
  }

  if (options.persistent && options.readOnlySnapshot === undefined && existsSync(reflectionFile)) {
    const stored = JSON.parse(readFileSync(reflectionFile, 'utf8'));
    if (stored.version !== 1 || stored.agentId !== agentId || stored.ownerId !== ownerId || !Array.isArray(stored.cards))
      throw Error('Invalid reflection store or identity');
    if (stored.skipped !== undefined) {
      if (!Array.isArray(stored.skipped) || !stored.skipped.every((id: unknown) =>
        typeof id === 'string' && /^reflection-[a-f0-9]{64}$/u.test(id))) throw Error('Invalid skipped reflection fingerprints');
      for (const id of stored.skipped) skippedClusters.add(id);
    }
    for (const card of stored.cards as Reflection[]) {
      const refs = card.derivedFrom;
      if (card.kind !== 'reflection' || card.evidenceType !== 'inferred' || !parseReflection(card) ||
          typeof card.concept !== 'string' || !card.concept || card.concept.length > 32 ||
          ownerObservation(card.concept).privacy !== 'public-safe' ||
          !Array.isArray(refs) || refs.length < 3 || refs.length > 6 || refs.some(r => !r || !identifier(r.episodeId) ||
            !positiveRevision(r.revision) || !identifier(r.evidenceId)) || new Set(refs.map(r => r.episodeId)).size !== refs.length ||
          card.id !== reflectionId(refs) || !['public-safe', 'private-locked'].includes(card.privacy))
        throw Error('Invalid stored reflection');
      if (refs.every(ref => {
        const src = reflectionSource(ref.episodeId);
        return src?.head.evidenceId === ref.evidenceId && src.head.attestation.revision === ref.revision &&
          (src.privacy !== 'private-locked' || card.privacy === 'private-locked');
      })) reflections.set(card.id, card);
      else dirtyReflections = true;
    }
    saveReflections();
  }
  refreshLifecycle();
  if (cacheEnabled) {
    try {
      const cache = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (cache.modelId === modelId) for (const [id, revision, evidenceId, fact, query] of cache.entries) {
        const head = episodes.get(id);
        if (!head || !('attestation' in head) || head.attestation.revision !== revision || head.evidenceId !== evidenceId ||
            policyVersions.get(head.policyId)?.epoch !== head.policyEpoch || !activeConversationIds.has(id) ||
            !Array.isArray(fact) || !fact.length || !Array.isArray(query) || fact.length !== query.length ||
            !fact.every(Number.isFinite) || !query.every(Number.isFinite)) continue;
        vectorIndex.set(id, { revision, evidenceId, fact: Float32Array.from(fact), query: Float32Array.from(query) });
      }
      dirtyVectors = cache.modelId !== modelId || vectorIndex.size !== cache.entries.length;
      saveVectors();
    } catch { /* Missing or invalid derived data is rebuilt from current evidence. */ }
  }
  restoring = false;

  return {
    agentId,
    refreshLifecycle,
    settleEmbeddings: () => tail,
    bindSession,
    binding: (sessionId: string) => {
      const binding = bindings.get(sessionId);
      return binding && structuredClone(binding);
    },
    unbindSession(sessionId: string): WriteResult {
      if (!bindings.delete(sessionId)) return 'unchanged';
      for (const [id, policy] of policies) {
        policies.set(id, { ...policy, grants: policy.grants.filter(grant => grant.sessionId !== sessionId) });
      }
      return 'accepted';
    },
    prepareReflection(sessionId: string, granted: ReflectionGrant): Proposal | undefined {
      const binding = bindings.get(sessionId);
      if (options.readOnlySnapshot !== undefined || !binding || binding.principalId !== ownerId ||
          !((binding.platform === 'desktop' && binding.audienceId === 'desktop-owner') ||
            (binding.platform === 'qq' && /^private:[1-9]\d*$/u.test(binding.audienceId)))) return;
      const covered = new Set([...reflections.values()].map(card => card.concept));
      const eligible = new Map<string, ReflectionSource | undefined>();
      const publicConcept = (concept: string) => ownerObservation(concept).privacy === 'public-safe';
      const collect = (owners: Iterable<string>, into = new Map<string, ReflectionSource>()) => {
        for (const id of owners) {
          if (into.size === 6) break;
          if (!eligible.has(id)) eligible.set(id, reflectionInput(binding, id, granted)?.source);
          const row = eligible.get(id);
          if (row) into.set(id, row);
        }
        return into;
      };
      const propose = (concept: string, members: Map<string, ReflectionSource>) => {
        if (members.size < 3) return;
        const inputs = [...members.values()];
        const fingerprint = reflectionId(inputs);
        if (reflections.has(fingerprint) || skippedClusters.has(fingerprint)) return;
        const proposal = Object.freeze({ concept, sources: Object.freeze(inputs.map(row => Object.freeze(row))) });
        proposals.set(proposal, binding);
        return proposal;
      };
      for (const [concept, owners] of conceptGraph) {
        if (owners.size < 3 || covered.has(concept) || !publicConcept(concept)) continue;
        const proposal = propose(concept, collect([...owners.keys()].reverse()));
        if (proposal) return proposal;
      }

      const nodes = new Map<string, Map<string, ReflectionSource>>();
      for (const [concept, owners] of conceptGraph) {
        if (!publicConcept(concept)) continue;
        const members = collect([...owners.keys()].reverse());
        if (members.size) nodes.set(concept, members);
      }
      const roots = new Map<string, Set<string>>();
      const anchored = new Set(nodes.keys());
      for (const node of nodes.keys()) {
        for (const word of node.match(/\p{Script=Han}{2,}/gu) ?? []) {
          for (let start = 0; start < word.length - 1; start++) {
            for (let length = 2; length <= 4 && start + length <= word.length; length++) {
              const root = word.slice(start, start + length);
              if (start === 0 || start + length === word.length) anchored.add(root);
              const labels = roots.get(root) ?? new Set<string>();
              labels.add(node);
              roots.set(root, labels);
            }
          }
        }
      }
      for (const concept of anchored) {
        const exact = nodes.get(concept);
        const labels = roots.get(concept);
        if (covered.has(concept) || (exact?.size ?? 0) >= 3 ||
            (!exact && (labels?.size ?? 0) < 3) || !publicConcept(concept)) continue;
        const members = new Map(exact);
        for (const label of labels ?? []) collect(nodes.get(label)!.keys(), members);
        // Keep the source that supplied each edge in the card's provenance.
        for (const id of exact?.keys() ?? []) {
          for (const neighbor of conceptGraph.get(concept)!.get(id)!) {
            const targets = nodes.get(neighbor);
            if (targets) collect(targets.keys(), members);
          }
        }
        const proposal = propose(concept, members);
        if (proposal) return proposal;
      }
    },
    commitReflection(sessionId: string, proposal: Proposal, output: unknown, granted: ReflectionGrant) {
      const binding = proposals.get(proposal);
      proposals.delete(proposal);
      if (!binding || binding.sessionId !== sessionId || bindings.get(sessionId) !== binding) return 'stale' as const;
      const result = parseReflection(output);
      const skip = typeof output === 'object' && output !== null && 'decision' in output &&
        output.decision === 'skip' && Object.keys(output).length === 1;
      if (!result && !skip) return 'invalid-decision' as const;
      const outputPrivacy = result ? ownerObservation([result.summary, ...result.conditions, ...result.counterexamples].join('。')).privacy : 'public-safe';
      if (outputPrivacy === 'confidential') return 'invalid-decision' as const;
      let privacy = outputPrivacy;
      const derivedFrom: ReflectionRef[] = [];
      for (const ref of proposal.sources) {
        const row = reflectionInput(binding, ref.episodeId, granted);
        if (!row || row.source.revision !== ref.revision || row.source.evidenceId !== ref.evidenceId) return 'stale' as const;
        if (row.privacy === 'private-locked') privacy = 'private-locked';
        derivedFrom.push({ episodeId: ref.episodeId, revision: ref.revision, evidenceId: ref.evidenceId });
      }
      const id = reflectionId(derivedFrom);
      if (reflections.has(id) || skippedClusters.has(id)) return 'unchanged' as const;
      if (!result) {
        saveReflections([...reflections.values()], [...skippedClusters, id]);
        skippedClusters.add(id);
        return 'skipped' as const;
      }
      const card: Reflection = { id, kind: 'reflection', evidenceType: 'inferred', concept: proposal.concept,
        ...result, derivedFrom, privacy };
      saveReflections([...reflections.values(), card]);
      reflections.set(id, card);
      return 'accepted' as const;
    },
    dueAssessments(writerIds: ReadonlySet<string>, limit: number, granted: (writerId: string, evidence: EvidenceInput) => boolean) {
      const due: Array<{ at: number; writerId: string; evidence: EvidenceInput }> = [];
      if (options.readOnlySnapshot !== undefined) return due;
      const at = now();
      for (const id of activeConversationIds) {
        const head = episodes.get(id);
        if (!head || !('attestation' in head) || head.retention !== 'defer' || assessments.has(head.evidenceId)) continue;
        const reviewAt = head.nextReviewAt ?? head.updatedAt + deferInterval(head);
        if (reviewAt > at) continue;
        const fact = retainableFact(id, head.attestation.revision, head.evidenceId);
        if (!fact) continue;
        const { origin, input } = fact.source;
        const binding = bindings.get(origin.sessionId);
        if (!writerIds.has(origin.sessionId) || !binding || !sameOrigin(origin, binding) ||
            !binding.allowedEvidence.includes(input.type) || !authorized(origin.sessionId, input.policyId, input.policyEpoch, 'evaluate', 'capture') ||
            !granted(origin.sessionId, input)) continue;
        due.push({ at: reviewAt, writerId: origin.sessionId, evidence: input });
      }
      return structuredClone(due.sort((a, b) => a.at - b.at).slice(0, limit));
    },
    // The trusted host binds this port after authenticating Session and platform account.
    session(sessionId: string) {
      const binding = bindings.get(sessionId);
      if (!binding) throw new Error('Unbound Session');
      const ownedSource = (id: string) => {
        const record = sources.get(id);
        if (record && sameOrigin(record.origin, binding) &&
            authorized(sessionId, record.input.policyId, record.input.policyEpoch, 'save', 'capture')) return record.input;
      };
      const port = {
        revisionSource(evidenceId: string): EvidenceInput | undefined {
          const source = ownedSource(evidenceId);
          const head = source && episodes.get(source.attestation.episodeId);
          if (source && head && 'attestation' in head && head.evidenceId === evidenceId) return structuredClone(source);
        },
        eraseOwnEvidence(evidenceId: string): WriteResult {
          return ownedSource(evidenceId) ? eraseEvidence(evidenceId) : 'denied';
        },
        ingestEvidence: (input: EvidenceInput) => write(() => ingestEvidence(binding, input)),
        discoverExperience: (evidenceId: string) => write(() => discoverExperience(binding, evidenceId)),
        candidateForModel(episodeId: string, evidenceId: string) {
          const current = candidateForEvaluation(binding, episodeId, evidenceId);
          if (!current) return;
          const { phase, occurredAt } = current.entry.candidate;
          return { evidenceId, phase, occurredAt, summary: current.summary };
        },
        recordCandidateRecommendation(episodeId: string, evidenceId: string, output: unknown) {
          const current = candidateForEvaluation(binding, episodeId, evidenceId);
          if (!current) return { status: 'candidate-unavailable' } as const;
          if (!validRecommendation(output, evidenceId)) return { status: 'invalid-decision' } as const;
          const { decision, reason } = output;
          const recommendation = { decision, reason: reason.trim(), evidenceId };
          write(() => {
            current.entry.recommendation = recommendation;
            return 'accepted';
          });
          return { status: 'recorded', recommendation: { ...recommendation } } as const;
        },
        relatedDeferredEvidence(attestation: Attestation) {
          for (const head of episodes.values()) {
            if (!('attestation' in head) || head.retention !== 'defer' || head.retentionMeta?.memoryState === 'archived' ||
                head.attestation.episodeId === attestation.episodeId ||
                (head.attestation.topic !== attestation.topic &&
                  (!attestation.relation || head.attestation.relation?.id !== attestation.relation.id))) continue;
            const source = sources.get(head.evidenceId)!;
            if (sameOrigin(source.origin, binding)) return structuredClone(source.input);
          }
        },
        startFactAssessment(episodeId: string, revision: number, evidenceId: string, trigger: 'intake' | 'related' | 'due' = 'intake') {
          const fact = retainableFact(episodeId, revision, evidenceId);
          if (!fact || assessments.has(evidenceId) ||
              fact.head.retentionMeta?.memoryState === 'archived' ||
              (fact.head.retention !== undefined && fact.head.retention !== 'assessing' && fact.head.retention !== 'defer') ||
              !sameOrigin(fact.source.origin, binding) || !binding.allowedEvidence.includes(fact.source.input.type) ||
              !authorized(sessionId, fact.source.input.policyId, fact.source.input.policyEpoch, 'evaluate', 'capture')) return;
          if (trigger === 'due' && fact.head.retention !== 'defer') return;
          let review;
          if (fact.head.retention === 'defer') {
            const count = fact.head.deferCount ?? 1;
            const delay = deferInterval(fact.head);
            const reviewAt = fact.head.nextReviewAt ?? fact.head.updatedAt + delay;
            const at = now();
            // Backoff records when the last assessment finished or the current attempt started.
            // An explicit resubmission may retry a failed first assessment immediately.
            if ((trigger !== 'intake' || count > 0 || fact.head.reviewFailures) &&
                at < (trigger === 'related' && !fact.head.reviewFailures ? reviewAt - delay + 600_000 : reviewAt)) return;
            if (trigger !== 'intake' && cognition(fact.head, at).state !== 'active') {
              persistLifecycle();
              return;
            }
            review = { shareCount: fact.head.shareCount ?? 0, skipCount: fact.head.skipCount ?? 0,
              deferCount: count, ageDays: Math.max(0, Math.floor((at - fact.source.recordedAt) / dayMs)) };
            write(() => {
              fact.head.nextReviewAt = at + delay;
              return 'accepted';
            });
          }
          assessments.add(evidenceId);
          const { phase, summary } = fact.head.attestation;
          return { candidate: { evidenceId, phase, summary, ...(review && { review }), ...(fact.head.attestation.retentionPriority &&
            { retentionPriority: fact.head.attestation.retentionPriority }), occurredAt: fact.source.input.occurredAt },
            stillBound: () => bindings.get(sessionId) === binding,
            release: () => { assessments.delete(evidenceId); } };
        },
        finishFactAssessment(episodeId: string, revision: number, evidenceId: string, output: unknown) {
          const fact = retainableFact(episodeId, revision, evidenceId);
          if (!fact || !assessments.has(evidenceId) ||
              (fact.head.retention !== undefined && fact.head.retention !== 'assessing' && fact.head.retention !== 'defer') ||
              !sameOrigin(fact.source.origin, binding) ||
              !authorized(sessionId, fact.source.input.policyId, fact.source.input.policyEpoch, 'evaluate', 'capture')) return 'stale';
          if (output === undefined) {
            write(() => {
              if (fact.head.retention === 'defer') fact.head.reviewFailures = Math.min((fact.head.reviewFailures ?? 0) + 1, 8);
              fact.head.deferCount ??= fact.head.retention === 'defer' ? 1 : 0;
              setRetention(fact.head, 'defer');
              fact.head.nextReviewAt = now() + deferInterval(fact.head);
              return 'accepted';
            });
            return 'model-unavailable';
          }
          if (!validAssessment(output, evidenceId)) return 'invalid-decision';
          return write(() => {
            const head = fact.head;
            delete head.reviewFailures;
            if (output.metaTest === true) head.metaTest = true;
            else if (output.metaTest === false) delete head.metaTest;
            const hints = associations(output);
            if (hints || head.conceptGraph) {
              head.conceptGraph = hints;
              putHead(episodeId, head);
            }
            if (output.decision === 'defer') {
              const count = (head.deferCount ?? (head.retention === 'defer' ? 1 : 0)) + 1;
              head.deferCount = Math.min(count, maxDeferCount);
              if (count <= maxDeferCount) {
                setRetention(head, 'defer');
                head.nextReviewAt = now() + reviewDelay(count);
                return 'accepted';
              }
            }
            setRetention(head, output.decision === 'defer' ? 'ignore' : output.decision);
            delete head.nextReviewAt;
            return 'accepted';
          });
        },
        readRelation(relationId: string, audienceId: string, scopePolicies: readonly string[]) {
          const history: Array<Experience & { retained: boolean }> = [];
          let generation = 0;
          let current: Array<{ state: MemberState; experience?: Experience }> = [];
          if (audienceId === binding.audienceId) {
            for (const [id, head] of episodes) {
              const active = 'attestation' in head;
              const claim = active ? head.attestation.relation : undefined;
              const relation = active ? claim : head.relation;
              if (relation?.id !== relationId) continue;
              const experience = visibleExperience(binding, id, 'reply');
              if (experience && 'attestation' in head && head.retentionMeta?.memoryState !== 'archived') {
                history.push({ ...experience, retained: head.retention === 'retain' });
              }
              if (relation.generation === 0 || relation.generation < generation) continue;
              if (relation.generation > generation) {
                generation = relation.generation;
                current = [];
              }
              if (claim && claim.state !== 'activity') current.push({ state: claim.state, experience });
            }
          }
          const complete = audienceId === binding.audienceId && scopePolicies.length > 0 && scopePolicies.every(id => {
            const epoch = policies.get(id)?.epoch;
            return epoch !== undefined && (['retrieve', 'use', 'disclose', 'cite'] as const).every(operation =>
              authorized(sessionId, id, epoch, operation, 'reply'));
          }) && current.every(row => row.experience !== undefined);
          const state = complete && current.length && current.every(row => row.state === current[0].state)
            ? current[0].state : 'unknown';
          history.sort((a, b) => (b.occurredAt ?? b.observedAt) - (a.occurredAt ?? a.observedAt) ||
            a.episodeId.localeCompare(b.episodeId));
          return { state, support: state === 'unknown' ? [] : current.map(row => row.experience!.evidenceId).sort().slice(0, 3),
            history: history.slice(0, 6) };
        },
        ingestEvent: (input: Extract<EventInput, { attestation: Attestation }>) => write(() => ingestEvent(binding, input)),
        retentionState(episodeId: string, purpose: Purpose = 'reply'): MemoryState | undefined {
          if (!visibleExperience(binding, episodeId, purpose)) return;
          const { state } = cognition(episodes.get(episodeId) as Snapshot, now());
          persistLifecycle();
          return state;
        },
        reflectionsForReply(text: string, audienceId: string, selectedEvidenceIds: readonly string[]): Reflection[] {
          if (binding.audienceId !== audienceId || !selectedEvidenceIds.length) return [];
          const query = text.normalize('NFKC').toLowerCase();
          let best: Reflection | undefined, score = 0;
          for (const card of reflections.values()) {
            const hits = card.derivedFrom.filter(ref => selectedEvidenceIds.includes(ref.evidenceId)).length;
            if (!hits) continue;
            const rank = hits + (query.includes(card.concept) ? 8 : 0);
            if (rank <= score) continue;
            const visible = visibleReflection(binding, card);
            if (visible) { best = visible; score = rank; }
          }
          return best ? [best] : [];
        },
        reviewReflections(rows: readonly Reflection[], audienceId: string): boolean {
          return binding.audienceId === audienceId && rows.every(row => {
            const card = reflections.get(row.id);
            const visible = card && visibleReflection(binding, card);
            if (!visible || (visible.disclosable === false && row.disclosable !== false)) return false;
            return visible.kind === row.kind && visible.evidenceType === row.evidenceType && visible.privacy === row.privacy &&
              visible.concept === row.concept && visible.summary === row.summary &&
              JSON.stringify(visible.conditions) === JSON.stringify(row.conditions) &&
              JSON.stringify(visible.counterexamples) === JSON.stringify(row.counterexamples) &&
              JSON.stringify(visible.derivedFrom) === JSON.stringify(row.derivedFrom);
          });
        },
        reviewReferences(references: readonly ExperienceReference[], audienceId: string, retentionFilter: RetentionFilter = true) {
          if (binding.audienceId !== audienceId) return false;
          return references.every(reference => {
            const current = visibleExperience(binding, reference.episodeId, 'reply', retentionFilter);
            return current !== undefined && current.revision >= reference.revision && current.kind === reference.kind &&
              linksVisible(binding, reference.associationRefs) &&
              (current.disclosable !== false || reference.disclosable === false);
          });
        },
        /** Read retained owner facts without entering experience ranking, reinforcement or reflection. */
        queryOwnerFacts({ text, includeProfile, exclude = [], limit = 3 }:
          { text?: string; includeProfile?: boolean; exclude?: readonly string[]; limit?: number } = {}): Experience[] {
          const terms = text === undefined ? undefined : lexicalTerms(text);
          const rows: Array<{ fact: Experience; score: number }> = [];
          for (const id of ownerFactIds) {
            const fact = visibleExperience(binding, id, 'reply', 'owner-fact');
            if (!fact || exclude.includes(fact.evidenceId)) continue;
            const profile = includeProfile && fact.topic === 'owner-profile';
            const score = profile ? Infinity : terms === undefined ? 1 :
              [...lexicalTerms(fact.summary)].filter(term => terms.has(term)).length;
            if (score > 0) rows.push({ fact, score });
          }
          return rows.sort((a, b) => b.score - a.score || b.fact.observedAt - a.fact.observedAt)
            .slice(0, limit).map(({ fact }) => fact);
        },
        query(request: { topic?: string; purpose: Purpose }, selection?: ExperienceSelection): QueryResult {
          if (!validQuery(request.topic, request.purpose, selection)) return { status: 'insufficient-evidence' };
          const result = rankExperiences(binding, request.topic, request.purpose, selection, false);
          if (retentionMode !== 'static' && options.readOnlySnapshot === undefined && result.status === 'supported') {
            const waking = result.experiences.map(row => episodes.get(row.episodeId) as Snapshot)
              .filter(head => head.retentionMeta?.memoryState === 'dormant');
            if (waking.length) write(() => {
              for (const head of waking) reinforce(head, 'explicit-recall', now());
              return 'accepted';
            });
          }
          persistLifecycle();
          return result;
        },
        prepareReply(topic: string | undefined, selection?: ExperienceSelection, retentionFilter: RetentionFilter = false): ReplyPreparation {
          return validQuery(topic, 'reply', selection)
            ? prepareTicket(binding, rankExperiences(binding, topic, 'reply', selection, retentionFilter), retentionFilter,
              selection?.proactive ? 'proactive' : undefined)
            : { status: 'insufficient-evidence' };
        },
        ...(embedder && {
          async prepareSemanticReply(topic: string | undefined, selection: ExperienceSelection, userText: string,
            audienceId: string): Promise<ReplyPreparation> {
            if (binding.audienceId !== audienceId || !validQuery(topic, 'reply', selection)) {
              return { status: 'insufficient-evidence' };
            }
            const result = await semanticReply(binding, topic, selection, userText);
            return bindings.get(sessionId) === binding
              ? prepareTicket(binding, result, 'conversation', selection.proactive ? 'proactive' : undefined)
              : { status: 'insufficient-evidence' };
          },
        }),
        audienceStatus() { return audienceStatus(binding, now(), Infinity); },
        scopeStatus() {
          const at = now(), audience = audienceStatus(binding, at, Infinity);
          const states = { active: 0, dormant: 0, archived: 0 };
          let coolingDown = 0, nextAvailableAt: number | undefined, followUpsDue = 0, reflectionCount = 0;
          for (const [id, head] of episodes) {
            if (!('attestation' in head)) continue;
            const row = visibleExperience(binding, id, 'reply',
              head.attestation.kind === 'owner-fact' ? 'owner-fact' : false);
            if (!row || row.disclosable === false) continue;
            states[cognition(head, at).state]++;
            if (plannedIds.has(id) && initiativeExperience(binding, id, 'follow-up', at, true)) followUpsDue++;
            const last = head.initiative?.find(([audienceId]) => audienceId === binding.audienceId)?.[1];
            const offered = last?.proactiveAt ?? (last?.proactiveCount === undefined ? last?.at : undefined);
            if (offered === undefined || offered + audience.cooldownMs <= at) continue;
            coolingDown++;
            nextAvailableAt = Math.min(nextAvailableAt ?? Infinity, offered + audience.cooldownMs);
          }
          for (const card of reflections.values()) {
            const visible = visibleReflection(binding, card);
            if (visible && visible.disclosable !== false) reflectionCount++;
          }
          states.active += reflectionCount;
          persistLifecycle();
          return { nodes: states.active + states.dormant + states.archived, states, reflectionCount,
            followUpsDue, audience, cooldown: { episodes: coolingDown, nextAvailableAt: nextAvailableAt ?? null } };
        },
        /** Observe a completed exchange attributed by the trusted host. */
        observeAudienceTurn(userText: string, replyText: string, clue?: { mode: Initiative; reference: ExperienceReference; spoken: string }) {
          if (options.readOnlySnapshot !== undefined || storageFailed || !replyText.trim()) return;
          const at = now(), audience = binding.audienceId;
          const effective = classifyUtterance(userText) !== 'chatter-noise';
          const previous = effective ? offeredClues.get(audience) : undefined;
          let feedback: 'accepted' | 'skipped' | undefined;
          if (previous) {
            offeredClues.delete(audience);
            const { reference, mode } = previous;
            if (at - previous.at <= dayMs) {
              const terms = lexicalTerms(userText);
              const continuation = [...previous.terms].filter(term => terms.has(term)).length >= 2 ||
                (mode === 'follow-up' && /^(?:我|已经|刚刚|刚)?(?:完成了|做完了|取消了|改期了)(?:[。！!\s]|$)/u.test(userText));
              const decline = /(?:不用|别|不要)(?:再)?(?:提|聊|问|说)|换个话题/u.test(userText);
              const current = initiativeExperience(binding, reference.episodeId, mode, at, false);
              if (current?.revision === reference.revision && current.evidenceId === reference.evidenceId)
                feedback = continuation && !decline ? 'accepted' : 'skipped';
              else if (mode === 'follow-up' && continuation && !decline && isOwnerAudience(binding, ownerId)) {
                // Intake may have closed the plan before the turn-end observer runs.
                const completed = visibleExperience(binding, reference.episodeId, 'reply');
                const prior = sources.get(reference.evidenceId)?.input;
                const revised = completed && sources.get(completed.evidenceId)?.input;
                if (completed?.phase === 'completed' && completed.revision > reference.revision && prior && revised &&
                    prior.policyId === revised.policyId && prior.policyEpoch === revised.policyEpoch &&
                    (options.sourceReadable?.(prior.policyId, prior.policyEpoch, prior.id, binding.sessionId, 'reply') ?? true))
                  feedback = 'accepted';
              }
            }
          }
          let exposedEvidenceId: string | undefined;
          if (clue) {
            const { reference, mode } = clue;
            const current = initiativeExperience(binding, reference.episodeId, mode, at, false);
            if (current?.revision === reference.revision && current.evidenceId === reference.evidenceId) {
              const said = lexicalTerms(clue.spoken);
              const terms = new Set([...lexicalTerms(current.summary)].filter(term => said.has(term)));
              if (terms.size >= 2) {
                offeredClues.set(audience, { mode, reference, terms, at });
                exposedEvidenceId = current.evidenceId;
              }
            }
          }
          if (!effective && !exposedEvidenceId) return;
          const data = audienceSignals.get(audience) ??
            { turns: 0, accepted: 0, skipped: 0, lastInteractionAt: 0, ownerBaseline: isOwnerAudience(binding, ownerId) };
          if (effective) {
            data.turns++;
            data.lastInteractionAt = at;
            data.accepted += Number(feedback === 'accepted');
            data.skipped += Number(feedback === 'skipped');
            audienceSignals.set(audience, data);
            if (options.persistent) {
              const tmp = new URL('memory.audiences.v1.tmp', storageDirectory);
              const ledger: AudienceLedger = { version: 1, agentId, ownerId, entries: [...audienceSignals] };
              writeFileSync(tmp, JSON.stringify(ledger) + '\n', { flush: true });
              renameSync(tmp, audienceFile);
            }
          }
          return { effective, ...(feedback && { feedback, feedbackEvidenceId: previous!.reference.evidenceId }),
            ...(exposedEvidenceId && { exposedEvidenceId }) };
        },
        prepareFollowUp(): ReplyPreparation {
          const at = now();
          let best: Experience | undefined;
          for (const id of plannedIds) {
            const row = initiativeExperience(binding, id, 'follow-up', at, true);
            if (row && (!best || row.observedAt > best.observedAt)) best = row;
          }
          return best ? prepareTicket(binding, { status: 'supported', experiences: [best] }, false, 'follow-up')
            : { status: 'insufficient-evidence' };
        },
        useForReply(ticket: ReplyTicket, currentAudienceId: string, feedback?: ReplyFeedback): QueryResult {
          const prepared = preparedReplies.get(ticket);
          if (!prepared || prepared.sessionId !== sessionId || prepared.binding !== binding || currentAudienceId !== binding.audienceId) {
            return { status: 'insufficient-evidence' };
          }
          const experiences: Experience[] = [];
          for (const selected of prepared.selection) {
            const current = prepared.initiative
              ? initiativeExperience(binding, selected.episodeId, prepared.initiative, now(), feedback === 'initiative')
              : visibleExperience(binding, selected.episodeId, 'reply', prepared.retentionFilter);
            if (current?.revision === selected.revision && current.evidenceId === selected.evidenceId &&
                linksVisible(binding, selected.associationRefs)) {
              const { state } = cognition(episodes.get(selected.episodeId) as Snapshot, now());
              if (state === 'active' || (state === 'dormant' && selected.canWake))
                experiences.push(selected.associationRefs ? { ...current, associationRefs: structuredClone(selected.associationRefs) } : current);
            }
          }
          if (feedback === 'initiative') {
            const first = experiences[0];
            if (!prepared.initiative || !first) return { status: 'insufficient-evidence' };
            write(() => {
              const head = episodes.get(first.episodeId) as Snapshot;
              const history = new Map(head.initiative);
              const prior = history.get(currentAudienceId);
              history.set(currentAudienceId, { at: now(), revision: first.revision, count: (prior?.count ?? 0) + 1,
                proactiveCount: (prior?.proactiveCount ?? 0) + Number(prepared.initiative === 'proactive'),
                ...(prepared.initiative === 'proactive' ? { proactiveAt: now() } :
                  prior?.proactiveAt !== undefined ? { proactiveAt: prior.proactiveAt } : {}) });
              head.initiative = [...history];
              return 'accepted';
            });
            return { status: 'supported', experiences: [first] };
          }
          const signal = typeof feedback === 'string' ? feedback : feedback?.kind ?? 'share';
          if (feedback && options.readOnlySnapshot === undefined && (retentionMode !== 'static' || signal !== 'explicit-recall')) {
            const targets = experiences.filter(row => (row.disclosable !== false || signal === 'explicit-recall') && (typeof feedback === 'string' ||
              ('selectedIds' in feedback ? feedback.selectedIds.includes(row.evidenceId) : row.evidenceId === feedback.evidenceId)));
            if (targets.length) write(() => {
              const at = now();
              for (const { episodeId } of targets) {
                const head = episodes.get(episodeId) as Snapshot;
                if (signal === 'skip') head.skipCount = (head.skipCount ?? 0) + 1;
                else if (signal === 'share') {
                  head.shareCount = (head.shareCount ?? 0) + 1;
                  head.lastSharedAt = at;
                }
                reinforce(head, signal, at);
              }
              return 'accepted';
            });
          }
          persistLifecycle();
          return experiences.length ? { status: 'supported', experiences } : { status: 'insufficient-evidence' };
        },
      };
      return new Proxy(port, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            if (bindings.get(sessionId) !== binding) throw Error('Session binding revoked');
            return Reflect.apply(value, target, args);
          };
        },
      });
    },
    governance: {
      // Only the trusted writer may link a new receipt to an observation in the same policy generation.
      relatedScene(sessionId: string, policyId: string, epoch: number, refs: string[], object?: string): { evidenceId: string; attestation: Attestation } | undefined {
        if (!authorized(sessionId, policyId, epoch, 'save', 'capture')) return;
        const plans: Snapshot[] = [];
        for (const head of episodes.values()) {
          if (!('attestation' in head) || head.policyId !== policyId || head.policyEpoch !== epoch) continue;
          const scene = head.attestation.scene;
          if (!scene) continue;
          if (scene.refs.some(ref => refs.includes(ref))) return structuredClone(head);
          if (object && scene.object === object && scene.status === 'planned') plans.push(head);
        }
        if (plans.length === 1) return structuredClone(plans[0]);
      },
      /** Replace only one currently bound Session's rights without changing the source generation. */
      setSessionGrants(policyId: string, epoch: number, sessionId: string, grants: readonly Omit<Grant, 'sessionId'>[]): WriteResult {
        const policy = policies.get(policyId);
        if (!bindings.has(sessionId) || !policy || policy.epoch !== epoch) return 'denied';
        const replacement = grants.map(grant => ({ ...grant, sessionId }));
        const current = policy.grants.filter(grant => grant.sessionId === sessionId);
        if (JSON.stringify(current) === JSON.stringify(replacement)) return 'unchanged';
        policies.set(policyId, { ...policy, grants: [...policy.grants.filter(grant => grant.sessionId !== sessionId), ...replacement] });
        return 'accepted';
      },
      replacePolicy(policy: Policy): WriteResult {
        if (!identifier(policy.id) || !positiveRevision(policy.epoch) ||
            policy.grants.some(grant => !bindings.has(grant.sessionId))) return 'denied';
        if (policy.expiresAt !== undefined && !timestamp(policy.expiresAt)) return 'denied';
        const version = policyVersions.get(policy.id);
        if (version && (policy.epoch < version.epoch ||
            (policy.epoch === version.epoch && (policies.has(policy.id) || policy.expiresAt !== version.expiresAt)))) {
          return 'stale';
        }
        return write(() => {
          policyVersions.set(policy.id, { epoch: policy.epoch, expiresAt: policy.expiresAt });
          policies.set(policy.id, structuredClone(policy));
          if (version && version.epoch !== policy.epoch) {
            for (const [id, head] of episodes) {
              if (!('attestation' in head) || (head.policyId !== policy.id &&
                  sources.get(head.evidenceId)?.input.policyId !== policy.id)) continue;
              if (head.conceptGraph) putHead(id, head);
              else invalidate(id);
            }
            saveVectors();
          }
          return 'accepted';
        });
      },
      terminate: (input: Extract<EventInput, { episodeId: string }>) => write(() => terminate(input)),
      /** Confirm and consolidate the selected source, or reject it, through the trusted governance port. */
      decideExperienceCandidate(episodeId: string, evidenceId: string, decision: 'confirm' | 'reject'):
        WriteResult | 'consolidated' | 'rejected' {
        const entry = candidates.get(episodeId);
        if (!entry || entry.candidate.evidenceId !== evidenceId) return 'stale';
        if (entry.status !== 'pending') {
          return (decision === 'confirm' && entry.status === 'consolidated') ||
            (decision === 'reject' && entry.status === 'rejected') ? 'unchanged' : 'conflict';
        }
        return write(() => {
          if (decision === 'reject') {
            entry.status = 'rejected';
            return 'rejected';
          }
          const source = sources.get(evidenceId);
          const origin = source && bindings.get(source.origin.sessionId);
          if (!source || !origin) return 'stale';
          const { attestation, policyId, policyEpoch } = source.input;
          const result = ingestEvent(origin, { operation: 'record', evidenceId, policyId, policyEpoch, attestation });
          if (result !== 'accepted' && result !== 'unchanged') return result;
          entry.status = 'consolidated';
          return 'consolidated';
        });
      },
      decideFactRetention(episodeId: string, revision: number, evidenceId: string, decision: 'confirm' | 'reject') {
        const fact = retainableFact(episodeId, revision, evidenceId, true);
        if (!fact) return 'stale';
        if (fact.head.attestation.kind === 'owner-fact' &&
          fact.head.retention === (decision === 'confirm' ? 'retain' : 'rejected')) return 'unchanged';
        return write(() => {
          setRetention(fact.head, decision === 'confirm' ? 'retain' : 'rejected');
          delete fact.head.nextReviewAt;
          return 'accepted';
        });
      },
      eraseEvidence,
    },
  };
}
