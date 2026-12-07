import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createContinuousMemory } from '../dist/index.js';
import { openMigratedMemory, openLegacyCompatibility } from '../dist/migration.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const bridge = resolve(process.argv[2]);
const journalModule = join(bridge, 'src', 'fusion-events.mjs');
const { openFusionEventJournal, readFusionEventBatch } = await import(pathToFileURL(journalModule));
const artifactRoot = join(root, 'runtime', 'g5-03');
mkdirSync(artifactRoot, { recursive: true });
const artifacts = mkdtempSync(join(artifactRoot, 'rehearsal-'));
const workspace = join(artifacts, 'migration');
const fixture = join(artifacts, 'input');
const journalDir = join(fixture, 'journal');
const cli = join(root, 'dist', 'migration-cli.js');
const t = 1_700_000_000_000;
mkdirSync(fixture);
const journal = openFusionEventJournal(journalDir, { maxBytes: 1100 });
function send(target, seq, receiptId) {
  const id = journal.append({ key: target, seq, messageId: receiptId,
    time: t, plain: 'SYNTHETIC-RAW-MUST-NOT-COPY', isSelf: true, eventType: 'outbound', deliveryStatus: 'succeeded' });
  assert.ok(id);
  return { archive: 'qq-isolated', recordId: id, revision: 1 };
}
const firstQq = send('group:99101', 11, '99001');
const otherInScope = send('group:99101', 14, '99004');
const unresolved = send('group:99102', 11, '99001'); // same old seq and receipt, different scope
const initialFrames = readFusionEventBatch(journalDir);
const firstEnd = initialFrames.at(-1).cursor;
const nextQq = send('group:99101', 12, '99002');
const secondEnd = readFusionEventBatch(journalDir, firstEnd).at(-1).cursor;
const finalQq = send('group:99102', 13, '99003');
const thirdEnd = readFusionEventBatch(journalDir, secondEnd).at(-1).cursor;

const agentId = 'fixture-agent';
const ownerId = 'fixture-owner';
const fusion = (recordId, extra) => ({ kind: 'fusion', archive: 'fixture-world', recordId,
  revision: 1, state: 'valid', ...extra });
const stable = fusion('stable-event', { retention: 'retain' });
const older = fusion('corrected-before', { eventKey: 'same-episode', retention: 'retain' });
const newer = fusion('corrected-after', { eventKey: 'same-episode', revision: 2, retention: 'retain' });
const plain = fusion('ordinary-fact', { retention: 'defer' });
const rev = fusion('revocation-event', { retention: 'retain' });
const gone = fusion('deleted-event', { retention: 'retain' });
const dsh = { kind: 'dsh-summary', archive: 'old-session-a', recordId: 'summary-14', revision: 1, state: 'valid', links: [stable] };
const staleDsh = { ...dsh, recordId: 'summary-15', links: [older] };
const l1 = { kind: 'l1-fact', archive: 'legacy-l1', recordId: 'owner-approval', revision: 3, state: 'valid', retention: 'retain' };
const l2 = { ...l1, kind: 'l2-candidate', archive: 'legacy-l2', recordId: 'owner-proposal', revision: 2, retention: 'pending', links: [l1] };
const initial = [stable, older, plain, rev, gone, dsh, staleDsh, l1, l2,
  { ...firstQq, kind: 'qq-journal', state: 'valid', retention: 'retain' }];
const summary = '合成经历：夕立使用对角支撑搭建了纸塔。';
const oldSummary = '合成经历：夕立先测试了一座两层纸塔。';
function approve(ref, topic, text = summary) {
  return { ref, kind: 'fusion', epoch: 7, retainApproved: true,
    evidence: { type: 'observed', topic, summary: text, phase: 'completed', occurredAt: t - 1000, observedAt: t } };
}
function approveQq(ref, receiptId, actionId) {
  return { ref, kind: 'qq-journal', topic: 'qq-activity', epoch: 7, retainApproved: true,
    evidence: { version: 1, kind: 'send', agentId, accountId: '99009', connectionId: 'fixture-connection',
      epoch: 7, target: 'group:99101', observedAt: t, initiatedAt: t - 100, actionId, producer: 'dsh-turn',
      sessionId: 'fixture-qq-writer', receiptId, legacyEventId: ref.recordId, media: 'text' } };
}
const approved = [approve(stable, 'paper-tower'), approve(older, 'revised-tower', oldSummary),
  approve(plain, 'ordinary'), approve(rev, 'revocation'), approve(gone, 'deleted'), approveQq(firstQq, '99001', 'turn-11'), approveQq(otherInScope, '99004', 'turn-14')];
const amended = [...initial, { ...older, state: 'corrected' }, newer, { ...rev, state: 'revoked' },
  { ...gone, state: 'deleted' }, { ...firstQq, kind: 'qq-journal', state: 'revoked' },
  { ...nextQq, kind: 'qq-journal', state: 'valid' }];
const refreshed = [...approved, approve(newer, 'revised-tower'), approveQq(nextQq, '99002', 'turn-12')];
const logs = [];
function call(name, args, code = 0) {
  const run = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8',
    env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP } });
  writeFileSync(join(artifacts, name + '.stdout'), run.stdout ?? '');
  writeFileSync(join(artifacts, name + '.stderr'), run.stderr ?? '');
  logs.push({ name, exitCode: run.status });
  assert.equal(run.status, code, run.stderr || run.error?.message);
  return code === 0 ? JSON.parse(run.stdout) : run.stderr;
}
function migrate(name, records, proofs, end, code) {
  const bundle = join(fixture, name + '-legacy.json');
  const authority = join(fixture, name + '-authority.json');
  writeFileSync(bundle, JSON.stringify({ format: 'yudachi-synthetic-legacy-1', agentId, ownerId, records,
    journal: { archive: 'qq-isolated', start: null, end } }, null, 2));
  writeFileSync(authority, JSON.stringify({ format: 'yudachi-synthetic-authority-1', agentId, approved: proofs }, null, 2));
  return call(name, ['migrate', bundle, authority, journalModule, workspace], code);
}
const reader = { sessionId: 'new-desktop-session', audienceId: 'isolated-owner-audience', platform: 'desktop',
  channelId: 'fixture-desktop', platformAccountId: 'fixture-desktop-account', principalId: ownerId, allowedEvidence: ['observed', 'receipt'] };
const rejectedFor = new Set();
const reading = { bindings: [reader], grants: [stable, older, newer, plain, rev, gone, firstQq, nextQq, unresolved].map(ref =>
  ({ ref, sessionId: reader.sessionId, purposes: ['recall', 'reply'] })),
  isCurrent: (ref, epoch) => epoch === 7 && !rejectedFor.has(ref.recordId) };
const session = view => view.session(reader.sessionId);
const facts = (view, topic) => session(view).queryFacts({ topic, purpose: 'recall' });
const refs = (view, oldSummaryRef, source, text) => view.reviewSummary(reader.sessionId, reader.audienceId, oldSummaryRef,
  [{ source, phase: 'completed', summary: text }]);
const noSource = { status: 'insufficient-evidence' };
const mapped = (view, ref) => view.handoff.mappings.find(m => m.source.archive === ref.archive &&
  m.source.recordId === ref.recordId && m.source.revision === ref.revision);

const first = migrate('01-initial', initial, approved, firstEnd);
const viewA = openMigratedMemory(workspace, reading);
const initialExperience = session(viewA).queryLongTerm('paper-tower').experiences[0];
assert.equal(initialExperience.evidenceId, mapped(viewA, stable).projection.evidenceId);
assert.equal(initialExperience.summary, summary);
assert.equal(facts(viewA, 'ordinary').status, 'supported');
assert.deepEqual(session(viewA).queryLongTerm('ordinary'), noSource);
assert.equal(session(viewA).queryLongTerm('qq-activity').experiences[0].evidenceId, mapped(viewA, firstQq).projection.evidenceId);
assert.equal(mapped(viewA, otherInScope).supply, 'plugin-fact');
assert.deepEqual(facts(viewA, 'qq-activity').experiences.map(row => row.evidenceId), [mapped(viewA, firstQq).projection.evidenceId]);
assert.equal(mapped(viewA, firstQq).action.actionId, 'turn-11');
assert.equal(mapped(viewA, unresolved).supply, 'legacy-reference');
assert.equal(mapped(viewA, unresolved).projection, undefined);
assert.equal(mapped(viewA, l1).projection, undefined);
assert.deepEqual(mapped(viewA, l2).source.links, [{ archive: l1.archive, recordId: l1.recordId, revision: l1.revision }]);
assert.deepEqual(mapped(viewA, firstQq).source.cursor, initialFrames[0].cursor);
assert.deepEqual(viewA.handoff.journal.end, firstEnd);
assert.equal(mapped(viewA, nextQq), undefined);
assert.equal(refs(viewA, dsh, stable, summary), true);
assert.equal(refs(viewA, staleDsh, older, oldSummary), true);
assert.equal(refs(viewA, dsh, stable, '替换后的无效摘要'), false);
assert.equal(session(viewA).readRelation('fixture-qq-group', reader.audienceId).state, 'unknown');
const noApproval = openMigratedMemory(workspace, { ...reading, grants: [] });
assert.deepEqual(facts(noApproval, 'paper-tower'), noSource);
rejectedFor.add(stable.recordId);
assert.equal(refs(viewA, dsh, stable, summary), false);
rejectedFor.delete(stable.recordId);

const second = migrate('02-revoked', amended, refreshed, secondEnd);
const viewB = openMigratedMemory(workspace, reading);
assert.notEqual(first.generation, second.generation);
assert.deepEqual(viewB.handoff.journal.end, secondEnd);
assert.deepEqual(mapped(viewB, nextQq).source.cursor, secondEnd);
assert.equal(mapped(viewB, nextQq).supply, 'legacy-reference'); // older epoch blocked by group revocation
assert.equal(mapped(viewB, finalQq), undefined);
assert.equal(mapped(viewB, firstQq).supply, 'inactive');
assert.notEqual(mapped(viewB, stable).projection.episodeId, mapped(viewB, newer).projection.episodeId);
assert.equal(mapped(viewA, older).projection.episodeId, mapped(viewB, newer).projection.episodeId);
assert.equal(session(viewB).queryLongTerm('revised-tower').experiences[0].revision, 2);
assert.equal(refs(viewB, staleDsh, older, oldSummary), false);
assert.deepEqual(facts(viewB, 'revocation'), noSource);
assert.deepEqual(facts(viewB, 'deleted'), noSource);
assert.deepEqual(facts(viewB, 'qq-activity'), noSource);
const snapshotFile = join(workspace, 'generations', second.generation, 'memory.v2.json');
const snapshot = readFileSync(snapshotFile, 'utf8');
const state = JSON.parse(snapshot);
assert.ok(state.erasedSources.includes(mapped(viewB, gone).projection.evidenceId));
assert.equal(state.heads.find(([id]) => id === mapped(viewB, gone).projection.episodeId)[1].operation, 'delete');
assert.ok(state.policyVersions.some(([id, policy]) => id === mapped(viewB, rev).projection.policyId && policy.epoch === 8));
assert.equal((snapshot + JSON.stringify(viewB.handoff)).includes('SYNTHETIC-RAW-MUST-NOT-COPY'), false);
const old = openLegacyCompatibility(workspace, reading);
assert.equal(old.version, 1);
assert.equal(facts(old, 'ordinary').status, 'supported');
assert.deepEqual(facts(old, 'paper-tower'), noSource);
assert.deepEqual(facts(old, 'deleted'), noSource);
assert.deepEqual(facts(old, 'revocation'), noSource);
assert.throws(() => createContinuousMemory({ agentId, ownerId, readOnlySnapshot: snapshot,
  snapshotFormat: 'g2-v1', currentGrant: () => undefined }), /Unsupported memory snapshot/);
assert.equal(readFileSync(snapshotFile, 'utf8'), snapshot);

const replay = migrate('03-replay', [...amended, rev, gone], refreshed, secondEnd);
assert.equal(replay.unchanged, true);
assert.equal(replay.generation, second.generation);
const bad = fusion('bad-summary');
const failed = migrate('04-failed-staged', [...amended, bad], [...refreshed, approve(bad, 'bad', '')], thirdEnd, 1);
assert.match(failed, /Fusion evidence admission refused/);
assert.equal(openMigratedMemory(workspace, reading).generation, second.generation);
assert.deepEqual(openMigratedMemory(workspace, reading).handoff.journal.end, secondEnd);
assert.equal(readFileSync(snapshotFile, 'utf8'), snapshot);
const oldRestore = call('05-refuse-old', ['restore', workspace, first.generation, join(artifacts, 'wrong')], 1);
assert.match(oldRestore, /superseded/);
const backupCopy = join(artifacts, 'restored');
call('06-restore', ['restore', workspace, second.generation, backupCopy]);
const restored = openMigratedMemory(backupCopy, reading);
assert.equal(restored.generation, second.generation);
assert.deepEqual(facts(restored, 'deleted'), noSource);
assert.deepEqual(facts(restored, 'revocation'), noSource);
assert.equal(session(restored).queryLongTerm('paper-tower').experiences.length, 1);
assert.equal(refs(restored, staleDsh, older, oldSummary), false);
// Retry without the failed row. The pending Journal frame is still consumed exactly once.
const resumed = migrate('07-resume', amended, refreshed, thirdEnd);
const completed = openMigratedMemory(workspace, reading);
assert.deepEqual(completed.handoff.journal.end, thirdEnd);
assert.deepEqual(mapped(completed, finalQq).source.cursor, thirdEnd);
assert.equal(completed.handoff.mappings.filter(m => m.source.recordId === finalQq.recordId).length, 1);

const receipt = { status: 'passed', artifacts, first, second, replay, resumed, logs,
  assertions: { ownerFactsAndCandidates: 'reference-only', stableRevision: 2, journal: 'bounded-resume',
    unpublishedOnFailure: true, restoreCurrentOnly: true, retainedAfterRestart: true, revokedAndDeleted: 'blocked',
    sameScopeEvidenceAuthorization: 'isolated', unsupportedQqIdentity: 'reference-only', membership: 'unknown', legacyReadOnly: 'passed', staleSummary: 'blocked' },
  realQqRequests: 0, modelRequests: 0 };
writeFileSync(join(artifacts, 'result.json'), JSON.stringify(receipt, null, 2) + '\n');
console.log(JSON.stringify({ status: receipt.status, result: join(artifacts, 'result.json'), assertions: receipt.assertions }));