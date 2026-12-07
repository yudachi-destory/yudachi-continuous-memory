import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createContinuousMemory, type ContinuousMemory, type EvidenceInput, type ExperienceReference,
  type Grant, type Purpose, type SessionBinding } from './index.js';
import type { StoredMemory } from './memory.js';
import { createQqSourceAdapter, qqSendIds, qqSourcePolicy, type QqSource, type QqScope } from './qq.js';

const snapshotName = 'memory.v2.json';
const pointerName = 'current.json';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const encode = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');
const states = ['valid', 'corrected', 'revoked', 'deleted'] as const;

export type Cursor = { segment: number; offset: number };
export type SourceRef = { archive: string; recordId: string; revision: number };
export type LegacyRecord = SourceRef & {
  kind: 'l1-fact' | 'l2-candidate' | 'fusion' | 'qq-journal' | 'dsh-summary';
  state: typeof states[number];
  eventKey?: string;
  retention?: 'retain' | 'defer' | 'ignore' | 'pending' | 'rejected';
  links?: SourceRef[];
};
type JournalRecord = LegacyRecord & {
  cursor: Cursor;
  target: string;
  receiptId: string | null;
  accepted: boolean;
  observedAt: number;
};
type QqProof = Extract<QqSource, { kind: 'send' }>;
type FusionProof = Pick<EvidenceInput, 'type' | 'occurredAt' | 'observedAt'> & {
  topic: string; summary: string; phase: 'planned' | 'occurred' | 'completed';
};
type Approval = {
  ref: SourceRef; epoch: number; retainApproved?: boolean;
} & ({ kind: 'fusion'; evidence: FusionProof } | { kind: 'qq-journal'; evidence: QqProof; topic: string });

export interface MigrationBundle {
  format: 'yudachi-synthetic-legacy-1';
  agentId: string;
  ownerId: string;
  records: LegacyRecord[];
  journal: { archive: string; start: Cursor | null; end: Cursor | null };
}
export interface MigrationAuthority {
  format: 'yudachi-synthetic-authority-1';
  agentId: string;
  approved: Approval[];
}
type Projection = {
  episodeId: string; evidenceId: string; policyId: string; epoch: number; revision: number;
};
export type Mapping = {
  source: LegacyRecord | JournalRecord;
  projection?: Projection;
  action?: { accountId: string; target: string; sessionId: string; actionId: string; receiptId: string };
  supply: 'legacy-reference' | 'plugin-fact' | 'plugin-experience' | 'inactive';
};
export interface Handoff {
  version: 1;
  agentId: string;
  ownerId: string;
  journal: MigrationBundle['journal'];
  floors: Record<string, number>;
  mappings: Mapping[];
}
type Pointer = { version: 1; generation: string; snapshotHash: string; handoffHash: string };
const refKey = ({ archive, recordId, revision }: SourceRef) => JSON.stringify([archive, recordId, revision]);
const groupKey = (row: LegacyRecord) => JSON.stringify([row.kind, row.archive, row.eventKey ?? row.recordId]);
const compareCursor = (a: Cursor | null, b: Cursor | null) =>
  (a?.segment ?? 0) - (b?.segment ?? 0) || (a?.offset ?? 0) - (b?.offset ?? 0);
const isCursor = (v: Cursor | null) => v === null ||
  (Number.isSafeInteger(v?.segment) && v.segment > 0 && Number.isSafeInteger(v.offset) && v.offset >= 0);
const label = (v: string) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(v);
const positive = (v: number) => Number.isSafeInteger(v) && v > 0;

export interface JournalReader {
  (cursor: Cursor | null, limit: number): readonly { cursor: Cursor; event: {
    eventId: string; key: string; messageId: string | null; isSelf: boolean;
    time: number; eventType: string; deliveryStatus: string | null;
  } }[];
}

function readCurrent(workspace: string) {
  if (!existsSync(join(workspace, pointerName))) return;
  const pointer: Pointer = JSON.parse(read(workspace, pointerName));
  if (pointer.version !== 1 || !/^[0-9a-f-]{36}$/u.test(pointer.generation)) throw Error('Invalid migration pointer');
  const directory = join(workspace, 'generations', pointer.generation);
  const snapshot = read(directory, snapshotName);
  const handoffText = read(directory, 'handoff.json');
  if (hash(snapshot) !== pointer.snapshotHash || hash(handoffText) !== pointer.handoffHash) {
    throw Error('Migration generation integrity check failed');
  }
  const handoff: Handoff = JSON.parse(handoffText);
  if (handoff.version !== 1) throw Error('Unsupported migration handoff version');
  return { pointer, directory, snapshot, handoff, handoffText };
}

function requireWrite(status: string) {
  if (status !== 'accepted' && status !== 'unchanged') throw Error('Migration write refused: ' + status);
}

/** Publish only complete synthetic generations. Run with the destination host stopped. */
export async function migrateLegacy(workspace: string, bundle: MigrationBundle, authority: MigrationAuthority,
  readJournal: JournalReader) {
  if (bundle?.format !== 'yudachi-synthetic-legacy-1' || authority?.format !== 'yudachi-synthetic-authority-1' ||
      !label(bundle.agentId) || !label(bundle.ownerId) || bundle.agentId !== authority.agentId ||
      !Array.isArray(bundle.records) || !Array.isArray(authority.approved) || !label(bundle.journal?.archive) ||
      !isCursor(bundle.journal.start) || !isCursor(bundle.journal.end) || compareCursor(bundle.journal.start, bundle.journal.end) > 0) {
    throw Error('Expected isolated synthetic legacy inputs and separate current authority');
  }
  const prior = readCurrent(workspace);
  if (prior && (prior.handoff.agentId !== bundle.agentId || prior.handoff.ownerId !== bundle.ownerId ||
      prior.handoff.journal.archive !== bundle.journal.archive ||
      compareCursor(prior.handoff.journal.start, bundle.journal.start) !== 0 ||
      compareCursor(prior.handoff.journal.end, bundle.journal.end) > 0)) {
    throw Error('Migration identity or Journal checkpoint mismatch');
  }
  const priorByRef = new Map((prior?.handoff.mappings ?? []).map(row => [refKey(row.source), row]));
  const rows = new Map([...priorByRef].map(([key, value]) => [key, { ...value }]));
  let cursor = prior ? prior.handoff.journal.end : bundle.journal.start;
  while (compareCursor(cursor, bundle.journal.end) < 0) {
    const batch = readJournal(cursor, 500);
    if (!batch.length) throw Error('Journal checkpoint is beyond committed frames');
    for (const frame of batch) {
      if (!isCursor(frame.cursor) || compareCursor(frame.cursor, cursor) <= 0 ||
          compareCursor(frame.cursor, bundle.journal.end) > 0) throw Error('Journal checkpoint splits or reorders a frame');
      const e = frame.event;
      if (!/^[0-9a-f]{64}$/u.test(e.eventId)) throw Error('Invalid Journal record ID');
      const source: JournalRecord = { kind: 'qq-journal', archive: bundle.journal.archive, recordId: e.eventId,
        revision: 1, state: 'valid', cursor: frame.cursor, target: e.key, receiptId: e.messageId, observedAt: e.time,
        accepted: e.isSelf && e.eventType === 'outbound' && e.deliveryStatus === 'succeeded' };
      const key = refKey(source);
      if (!rows.has(key)) rows.set(key, { source, supply: 'legacy-reference' });
      cursor = frame.cursor;
      if (compareCursor(cursor, bundle.journal.end) === 0) break;
    }
  }
  for (const row of bundle.records) {
    if (!label(row.archive) || !label(row.recordId) || !positive(row.revision) ||
        !['l1-fact', 'l2-candidate', 'fusion', 'qq-journal', 'dsh-summary'].includes(row.kind) ||
        !states.includes(row.state) || (row.eventKey !== undefined && !label(row.eventKey)) ||
        (row.retention !== undefined && !['retain', 'defer', 'ignore', 'pending', 'rejected'].includes(row.retention)) ||
        (row.links !== undefined && (!Array.isArray(row.links) ||
          !row.links.every(link => label(link.archive) && label(link.recordId) && positive(link.revision))))) {
      throw Error('Invalid legacy source metadata');
    }
    const key = refKey(row);
    const old = rows.get(key);
    if (row.kind === 'qq-journal' ? !old : old && groupKey(old.source) !== groupKey(row)) {
      throw Error('Legacy source identity does not match its prior mapping');
    }
    const state = states[Math.max(states.indexOf(row.state), old ? states.indexOf(old.source.state) : 0)];
    // Only explicit metadata fields are carried over from the old archive.
    const source = { ...old?.source, kind: row.kind, archive: row.archive, recordId: row.recordId, revision: row.revision,
      state, eventKey: row.eventKey ?? old?.source.eventKey, retention: row.retention ?? old?.source.retention,
      links: row.links?.map(({ archive, recordId, revision }) => ({ archive, recordId, revision })) ?? old?.source.links };
    rows.set(key, { ...old, source, supply: 'legacy-reference' });
  }
  const approved = new Map(authority.approved.map(item => [refKey(item.ref), item]));
  if (approved.size !== authority.approved.length || authority.approved.some(item => !positive(item.epoch))) {
    throw Error('Invalid or duplicate source approval');
  }
  const floors = { ...prior?.handoff.floors };
  const maxRevision = new Map<string, number>();
  for (const mapping of rows.values()) {
    const { source, projection } = mapping;
    const group = groupKey(source);
    maxRevision.set(group, Math.max(maxRevision.get(group) ?? 0, source.revision));
    if (source.state === 'revoked' && projection) {
      floors[projection.policyId] = Math.max(floors[projection.policyId] ?? 0, projection.epoch + 1);
    }
  }

  const generation = randomUUID();
  const directory = join(workspace, 'staging', generation);
  mkdirSync(directory, { recursive: true });
  if (prior) copyFileSync(join(prior.directory, snapshotName), join(directory, snapshotName));
  const memory = createContinuousMemory({ agentId: bundle.agentId, ownerId: bundle.ownerId,
    storageDirectory: pathToFileURL(resolve(directory) + sep), currentGrant: () => undefined });

  const bindWriter = (writer: string, platform: string, account: string, channel: string) =>
    requireWrite(memory.bindSession({ agentId: bundle.agentId, binding: { sessionId: writer, platform,
      platformAccountId: account, channelId: channel, principalId: 'legacy-migration', audienceId: writer,
      allowedEvidence: ['reported', 'observed', 'receipt'] } }));
  for (const [id, epoch] of Object.entries(floors)) {
    const status = memory.replacePolicy({ id, epoch, grants: [] });
    if (status !== 'stale') requireWrite(status);
  }
  const qqScopes = new Map<string, { scope: QqScope; epoch: number }>();
  const qqReceipts = new Map<string, QqProof>();
  for (const [key, proof] of approved) {
    const row = rows.get(key)?.source;
    if (proof.kind !== 'qq-journal' || row?.kind !== 'qq-journal' || !('accepted' in row) ||
        row.state !== 'valid' || !row.accepted) continue;
    const e = proof.evidence;
    if (e.kind !== 'send' || e.agentId !== bundle.agentId || e.legacyEventId !== row.recordId ||
        e.target !== row.target || e.receiptId !== row.receiptId || e.epoch !== proof.epoch ||
        !label(e.sessionId) || !label(e.actionId) || !label(e.connectionId)) continue;
    const { evidenceId } = qqSendIds(e.accountId, e.target, e.receiptId);
    const id = qqSourcePolicy(bundle.agentId, e.accountId, e.target);
    if (proof.epoch < (floors[id] ?? 0)) continue;
    const scoped = qqScopes.get(e.target);
    if (scoped && (scoped.scope.accountId !== e.accountId || scoped.scope.topic !== proof.topic || scoped.epoch !== proof.epoch)) {
      throw Error('Conflicting trusted QQ scope');
    }
    if (!scoped) {
      const writerSessionId = 'qq-migration-' + hash(e.target);
      bindWriter(writerSessionId, 'qq', e.accountId, e.target.replace(':', '-'));
      qqScopes.set(e.target, { scope: { writerSessionId, target: e.target, accountId: e.accountId, topic: proof.topic }, epoch: proof.epoch });
    }
    const known = qqReceipts.get(evidenceId);
    if (known && known.legacyEventId !== e.legacyEventId) throw Error('One QQ receipt has conflicting legacy claims');
    qqReceipts.set(evidenceId, e);
  }
  const qq = createQqSourceAdapter(memory, { scopes: [...qqScopes.values()].map(entry => entry.scope),
    currentAuthority: scope => ({ accountId: scope.accountId, agentId: bundle.agentId, epoch: qqScopes.get(scope.target)!.epoch }),
    verifyAction: (_scope, source) => qqReceipts.get(qqSendIds(source.accountId, source.target, source.receiptId).evidenceId) === source,
  });

  const writer = 'fusion-migration';
  bindWriter(writer, 'fusion', 'legacy-export', 'fusion-export');
  const deletionIds = new Set([...rows.values()].filter(m => m.source.state === 'deleted').map(m => groupKey(m.source)));
  for (const [key, mapping] of rows) {
    const { source, projection } = mapping;
    const group = groupKey(source);
    if (source.state === 'deleted') {
      // A deletion written before first import still closes the same stable event ID.
      if (projection || source.kind === 'fusion') {
        const episodeId = projection?.episodeId ?? 'migration-event-' + hash(group);
        const status = memory.governance.terminate({ operation: 'delete', episodeId, revision: projection?.revision ?? source.revision });
        if (status !== 'stale') requireWrite(status);
        if (projection) requireWrite(memory.governance.eraseEvidence(projection.evidenceId));
      }
    }
    mapping.supply = source.state === 'valid' && !projection ? 'legacy-reference' : 'inactive';
    const proof = approved.get(key);
    if (source.state !== 'valid' || deletionIds.has(group) || source.revision !== maxRevision.get(group) ||
        !proof || proof.kind !== source.kind) continue;
    let ids: Projection;
    if (proof.kind === 'fusion') {
      const policyId = 'migration-source-' + hash(group);
      if (proof.epoch < (floors[policyId] ?? 0)) continue;
      ids = { episodeId: 'migration-event-' + hash(group), evidenceId: 'migration-evidence-' + hash(key),
        policyId, epoch: proof.epoch, revision: source.revision };
      memory.guardSourcePolicy(policyId, epoch => epoch === proof.epoch);
      const status = memory.replacePolicy({ id: policyId, epoch: proof.epoch, grants: [] });
      if (status !== 'stale') requireWrite(status);
      requireWrite(memory.setSessionGrants(policyId, proof.epoch, writer, [{ purpose: 'capture', operation: 'save' }]));
      const { type, observedAt, occurredAt, topic, phase, summary } = proof.evidence;
      const result = await memory.accept(writer, { id: ids.evidenceId, policyId, policyEpoch: proof.epoch,
        type, observedAt, occurredAt, sourceRef: 'fusion:' + source.archive + ':' + source.recordId,
        attestation: { episodeId: ids.episodeId, revision: ids.revision, kind: 'self', subjectId: bundle.agentId, topic, phase, summary },
      }, 'requires-review');
      if (!result.fact) throw Error('Fusion evidence admission refused: ' + result.source);
      requireWrite(result.fact);
    } else {
      const { evidence } = proof;
      const names = qqSendIds(evidence.accountId, evidence.target, evidence.receiptId);
      if (qqReceipts.get(names.evidenceId) !== evidence) continue;
      const result = await qq.ingest(evidence);
      requireWrite(result.status);
      ids = { episodeId: names.episodeId, evidenceId: names.evidenceId, revision: 1,
        policyId: qqSourcePolicy(bundle.agentId, evidence.accountId, evidence.target), epoch: proof.epoch };
      const { accountId, target, sessionId, actionId, receiptId } = evidence;
      mapping.action = { accountId, target, sessionId, actionId, receiptId };
    }
    if (projection && (projection.evidenceId !== ids.evidenceId || projection.epoch !== ids.epoch)) {
      throw Error('Legacy revision cannot silently change its evidence or authority epoch');
    }
    mapping.projection = ids;
    const retain = source.retention === 'retain' && proof.retainApproved === true;
    const previouslyRetained = priorByRef.get(key)?.supply === 'plugin-experience';
    if (retain !== previouslyRetained) {
      requireWrite(memory.governance.decideFactRetention(ids.episodeId, ids.revision, ids.evidenceId, retain ? 'confirm' : 'reject'));
    }
    mapping.supply = retain ? 'plugin-experience' : 'plugin-fact';
  }
  const handoff: Handoff = { version: 1, agentId: bundle.agentId, ownerId: bundle.ownerId,
    journal: { ...bundle.journal, end: cursor }, floors, mappings: [...rows.values()] };
  if (!existsSync(join(directory, snapshotName))) {
    writeFileSync(join(directory, snapshotName), encode({ version: 2, agentId: bundle.agentId, ownerId: bundle.ownerId,
      policyVersions: [], sources: [], heads: [], erasedSources: [], candidates: [] }), { flag: 'wx', flush: true });
  }
  const snapshot = read(directory, snapshotName);
  const handoffText = encode(handoff);
  if (prior?.snapshot === snapshot && prior.handoffText === handoffText) {
    unlinkSync(join(directory, snapshotName));
    rmdirSync(directory);
    return { ...prior.pointer, handoff, unchanged: true };
  }
  writeFileSync(join(directory, 'handoff.json'), handoffText, { flag: 'wx', flush: true });
  const pointer: Pointer = { version: 1, generation, snapshotHash: hash(snapshot), handoffHash: hash(handoffText) };
  const generations = join(workspace, 'generations');
  mkdirSync(generations, { recursive: true });
  renameSync(directory, join(generations, generation));
  const stagedPointer = join(workspace, generation + '.json');
  writeFileSync(stagedPointer, encode(pointer), { flag: 'wx', flush: true });
  renameSync(stagedPointer, join(workspace, pointerName));
  return { ...pointer, handoff, unchanged: false };
}

/** Restore the verified committed checkpoint into a fresh isolated location. */
export function restoreMigration(workspace: string, expectedGeneration: string, destination: string) {
  const current = readCurrent(workspace);
  if (!current || current.pointer.generation !== expectedGeneration) throw Error('Refusing a superseded or unknown checkpoint');
  mkdirSync(destination);
  const directory = join(destination, 'generations', expectedGeneration);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, snapshotName), current.snapshot, { flag: 'wx', flush: true });
  writeFileSync(join(directory, 'handoff.json'), current.handoffText, { flag: 'wx', flush: true });
  writeFileSync(join(destination, pointerName), encode(current.pointer), { flag: 'wx', flush: true });
  return current.pointer;
}

export type CurrentReading = {
  bindings: SessionBinding[];
  grants: readonly { ref: SourceRef; sessionId: string; purposes: readonly Purpose[] }[];
  isCurrent: (ref: SourceRef, epoch: number, sessionId: string, purpose: Purpose) => boolean;
};

function installReadAccess(memory: ContinuousMemory, handoff: Handoff, reading: CurrentReading) {
  for (const binding of reading.bindings) requireWrite(memory.bindSession({ agentId: handoff.agentId, binding }));
  const byRef = new Map(handoff.mappings.map(mapping => [refKey(mapping.source), mapping]));
  const permissions = new Map<string, { projection: Projection; reference: SourceRef; sessionId: string; grants: Grant[] }[]>();
  for (const grant of reading.grants) {
    const mapping = byRef.get(refKey(grant.ref));
    const projection = mapping?.projection;
    if (!projection || (mapping.supply !== 'plugin-experience' && mapping.supply !== 'plugin-fact') ||
        !grant.purposes.length) continue;
    const allowed = grant.purposes.filter(purpose => reading.isCurrent(grant.ref, projection.epoch, grant.sessionId, purpose));
    if (!allowed.length) continue;
    const list = permissions.get(projection.policyId) ?? [];
    list.push({ projection, reference: grant.ref, sessionId: grant.sessionId, grants: allowed.flatMap(purpose =>
      (['retrieve', 'use', 'disclose', 'cite'] as const).map(operation => ({ operation, purpose, sessionId: grant.sessionId }))) });
    permissions.set(projection.policyId, list);
  }
  for (const [policyId, list] of permissions) {
    const epoch = Math.max(...list.map(row => row.projection.epoch));
    if (epoch < (handoff.floors[policyId] ?? 0)) continue;
    const active = list.filter(row => row.projection.epoch === epoch);
    memory.guardSourcePolicy(policyId, atEpoch => atEpoch === epoch, (atEpoch, evidenceId, sessionId, purpose) => atEpoch === epoch &&
      active.some(row => row.projection.evidenceId === evidenceId && row.sessionId === sessionId && row.grants.some(grant => grant.purpose === purpose) &&
        reading.isCurrent(row.reference, epoch, sessionId, purpose)));
    const status = memory.replacePolicy({ id: policyId, epoch, grants: active.flatMap(row => row.grants) });
    if (status !== 'stale') requireWrite(status);
  }
}

/** Open a verified generation with current read/disclosure access re-established by the host. */
export function openMigratedMemory(workspace: string, reading: CurrentReading) {
  const run = readCurrent(workspace);
  if (!run) throw Error('No committed migration');
  const { handoff } = run;
  const memory = createContinuousMemory({ agentId: handoff.agentId, ownerId: handoff.ownerId,
    readOnlySnapshot: run.snapshot, currentGrant: () => undefined });
  installReadAccess(memory, handoff, reading);
  const byRef = new Map(handoff.mappings.map(mapping => [refKey(mapping.source), mapping]));
  return { generation: run.pointer.generation, handoff, session: memory.session,
    reviewSummary(sessionId: string, audienceId: string, summary: SourceRef, contents: readonly {
      source: SourceRef; phase: ExperienceReference['phase']; summary: string;
    }[]) {
      if (!memory.binding(sessionId)) return false;
      const row = byRef.get(refKey(summary))?.source;
      if (row?.kind !== 'dsh-summary' || row.state !== 'valid' || !row.links?.length || row.links.length !== contents.length ||
          new Set(row.links.map(refKey)).size !== contents.length) return false;
      const refs: ExperienceReference[] = [];
      for (const link of row.links) {
        const key = refKey(link);
        const proposed = contents.find(item => refKey(item.source) === key);
        const mapped = byRef.get(key);
        const ids = mapped?.projection;
        if (!proposed || !ids || mapped.supply !== 'plugin-experience') return false;
        refs.push({ ...ids, phase: proposed.phase, summary: proposed.summary });
      }
      return memory.session(sessionId).reviewReferences(refs, audienceId);
    },
  };
}

/** Use the G4 compatibility projection rules, keeping policy floors and terminal markers. */
export function openLegacyCompatibility(workspace: string, reading: CurrentReading) {
  const run = readCurrent(workspace);
  if (!run) throw Error('No committed migration');
  const { handoff } = run;
  const state: StoredMemory = JSON.parse(run.snapshot);
  const compatible = (a: EvidenceInput['attestation']) => !a.relation && !a.topic.startsWith('g405.');
  const sources = state.sources.filter(row => compatible(row.input.attestation));
  const ids = new Set(sources.map(row => row.input.id));
  const heads: StoredMemory['heads'] = [];
  for (const [id, head] of state.heads) {
    if ('attestation' in head) {
      if (head.retention === undefined && ids.has(head.evidenceId)) heads.push([id, head]);
    } else {
      const { relation: _relation, ...terminal } = head;
      heads.push([id, terminal]);
    }
  }
  const view: StoredMemory = { ...state, version: 1, sources, heads,
    candidates: state.candidates.filter(row => ids.has(row.candidate.evidenceId)) };
  const memory = createContinuousMemory({ agentId: handoff.agentId, ownerId: handoff.ownerId,
    readOnlySnapshot: encode(view), snapshotFormat: 'g2-v1', currentGrant: () => undefined });
  installReadAccess(memory, handoff, reading);
  return { version: 1, session(sessionId: string) { return { queryFacts: memory.session(sessionId).queryFacts }; } };
}
