import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createContinuousMemory } from '../dist/index.js';
import { createQqSourceAdapter, qqSourcePolicy } from '../dist/qq.js';

const root = resolve(process.argv[2]);
const bridge = resolve(process.argv[3]);
const directory = join(root, 'core');
mkdirSync(directory, { recursive: true });
const agentId = 'fixture-agent', ownerId = 'fixture-owner', now = () => 1_770_000_000_000;
const policy = 'fixture-source', writer = 'session-A', reader = 'session-B';
const auth = { id: 'permit', version: 1, issuer: ownerId, agentId, sourcePolicyId: policy,
  sourcePolicyEpoch: 1, principalId: ownerId, evidenceTypes: ['observed', 'receipt'], revoked: false };
const binding = (id, platform = 'desktop', channelId = 'workspace', platformAccountId = 'fixture-account') =>
  ({ sessionId: id, platform, channelId, platformAccountId, principalId: ownerId, audienceId: id,
    allowedEvidence: ['observed', 'receipt', 'reported', 'inferred'] });
const capture = ['save', 'evaluate'].map(operation => ({ operation, purpose: 'capture' }));
const disclosure = ['recall', 'reply'].flatMap(purpose => ['retrieve', 'use', 'disclose', 'cite']
  .map(operation => ({ operation, purpose })));
const ok = status => assert.ok(['accepted', 'unchanged'].includes(status), status);
const empty = 'insufficient-evidence';
function memoryAt(folder, decide, getGrant = () => auth) {
  const options = { agentId, ownerId, now, currentGrant: getGrant, relationshipRules: { room: [policy] }, decide };
  if (folder) options.storageDirectory = pathToFileURL(folder + sep);
  return createContinuousMemory(options);
}
function bind(memory, sourcePolicy = policy, epoch = 1) {
  for (const id of [writer, reader]) ok(memory.bindSession({ agentId, binding: binding(id) }));
  ok(memory.replacePolicy({ id: sourcePolicy, epoch, grants: [] }));
  ok(memory.setSessionGrants(sourcePolicy, epoch, writer, capture));
  ok(memory.setSessionGrants(sourcePolicy, epoch, reader, disclosure));
}
function input(id, { type = 'observed', kind = 'self', phase = 'completed', relation } = {}) {
  return { id: 'E-' + id, policyId: policy, policyEpoch: 1, type, sourceRef: 'fixture:' + id, occurredAt: now() - 10, observedAt: now(),
    attestation: { episodeId: id, revision: 1, kind, subjectId: kind === 'owner-fact' ? ownerId : agentId,
      topic: id, phase, summary: '合成经历：' + id, ...(relation && { relation }) } };
}
const facts = (view, topic) => view.queryFacts({ topic, purpose: 'recall' });
const contextual = { intent: 'experience', audienceId: reader, topic: 'retain', topicAliases: ['纸塔'] };

const results = {};
const onceMode = () => process.argv[4] ?? 'all';
async function run(name, fn) {
  try { results[name] = { status: 'pass', evidence: await fn() }; }
  catch (error) { results[name] = { status: 'fail', error: String(error.stack ?? error) }; process.exitCode = 1; }
  writeFileSync(join(directory, (onceMode() + '-result.json')), JSON.stringify(results, null, 2) + '\n');
}
const only = process.argv[4];
if (!only || only === 'A') await run('A-core', async () => {
  let grant = auth;
  const called = [];
  const memory = memoryAt(undefined, async request => {
    if (request.kind === 'share') return { decision: 'share', evidenceId: request.experiences[0].evidenceId };
    const id = request.candidate.evidenceId;
    called.push(id);
    return { evidenceId: id, decision: id.slice(2), reason: '离线固定选择' };
  }, () => grant);
  bind(memory);
  const view = memory.session(reader);
  for (const mode of ['retain', 'defer', 'ignore']) {
    const accepted = await memory.accept(writer, input(mode), 'ordinary-self');
    assert.equal(accepted.fact, 'accepted');
    assert.equal(accepted.retention, 'accepted');
    assert.equal(facts(view, mode).status, 'supported');
    assert.equal(view.queryLongTerm(mode).status, mode === 'retain' ? 'supported' : empty);
  }
  for (const [id, options, classification, expected] of [
    ['plan', { type: 'reported', phase: 'planned' }, 'ordinary-self', 'not-preauthorized'],
    ['host-report', { type: 'reported', phase: 'unknown' }, 'ordinary-self', 'not-preauthorized'],
    ['inferred', { type: 'inferred', kind: 'inference', phase: 'unknown' }, 'requires-review', 'manual-review'],
    ['owner', { kind: 'owner-fact' }, 'requires-review', 'manual-review'],
  ]) {
    const accepted = await memory.accept(writer, input(id, options), classification);
    assert.equal(accepted.fact, 'accepted');
    assert.equal(accepted.retention, expected);
    assert.equal(view.queryLongTerm(id).status, empty);
  }
  assert.equal(facts(view, 'plan').experiences[0].phase, 'planned');
  assert.equal((await memory.accept(writer, input('unproven', { type: 'reported' }), 'ordinary-self')).source, 'denied');
  grant = { ...auth, expiresAt: now() };
  assert.equal((await memory.accept(writer, input('expired'), 'ordinary-self')).retention, 'not-preauthorized');
  assert.equal(facts(view, 'expired').status, 'supported');
  assert.equal((await memory.accept(writer, input('activity', { relation: { id: 'room', state: 'activity', generation: 0 } }), 'requires-review')).fact, 'accepted');
  assert.equal(view.readRelation('room', reader).state, 'unknown');
  assert.equal((await memory.accept(writer, input('membership', { relation: { id: 'room', state: 'member', generation: 1 } }), 'requires-review')).fact, 'accepted');
  assert.equal(view.readRelation('room', reader).state, 'member');
  assert.equal((await view.assembleReplyContext('请给纸塔建议', contextual)).status, 'added');
  assert.equal((await view.assembleReplyContext('请给纸塔建议', { ...contextual, recentlyMentionedEvidenceIds: ['E-retain'] })).status, 'not-needed');
  assert.equal((await view.assembleReplyContext('你好', { intent: 'casual', audienceId: reader })).status, 'not-needed');
  const ticket = view.prepareReply('retain').ticket;
  assert.equal(memory.bindSession({ agentId: 'different-agent', binding: binding('attacker') }), 'denied');
  assert.throws(() => memory.session('attacker'), /Unbound/);
  memory.unbindSession(reader);
  assert.throws(() => memory.session(reader), /Unbound/);
  assert.throws(() => view.useForReply(ticket, reader), /Session binding revoked/);
  assert.deepEqual(called, ['E-retain', 'E-defer', 'E-ignore']);
  return { judgments: called, plan: 'planned', expiredGrant: 'fact-only', relationStates: ['unknown', 'member'],
    unbound: 'denied', staleTicket: 'blocked', unsupportedCompletion: 'denied' };
});
if (!only || only === 'F1') await run('F1', async () => {
  let behavior = 'ok';
  const observed = [];
  const server = createServer((req, res) => {
    observed.push(behavior);
    if (behavior === 'timeout') return;
    if (behavior === '429') return res.writeHead(429).end('fixture rate limit');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      evidenceId: new URL(req.url, 'http://localhost').searchParams.get('evidence'), decision: 'retain', reason: '恢复后核对',
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const provider = async req => {
      const suffix = req.kind === 'candidate' ? '?evidence=' + req.candidate.evidenceId : '';
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/' + suffix,
        { signal: AbortSignal.timeout(behavior === 'timeout' ? 200 : 2000) });
      if (!response.ok) throw Error('HTTP ' + response.status);
      return response.json();
    };
    const folder = join(directory, 'provider-failure');
    let memory = memoryAt(folder, provider);
    bind(memory);
    let view = memory.session(reader);
    assert.equal((await memory.accept(writer, input('already'), 'ordinary-self')).retention, 'accepted');
    behavior = 'timeout';
    assert.equal((await memory.accept(writer, input('timeout'), 'ordinary-self')).retention, 'model-unavailable');
    assert.equal(facts(view, 'timeout').status, 'supported');
    assert.equal(view.queryLongTerm('timeout').status, empty);
    behavior = '429';
    const share = await view.assembleReplyContext('请给纸塔建议', { ...contextual, topic: 'already' });
    assert.equal(share.status, 'model-unavailable');
    assert.deepEqual(share.experiences, []);
    assert.equal(view.queryLongTerm('already').status, 'supported');
    behavior = 'ok';
    memory = memoryAt(folder, provider);
    bind(memory);
    view = memory.session(reader);
    assert.equal(facts(view, 'timeout').status, 'supported');
    assert.equal(view.queryLongTerm('timeout').status, empty);
    const recovery = await memory.accept(writer, input('timeout'), 'ordinary-self');
    const fresh = await memory.accept(writer, input('recovered'), 'ordinary-self');
    assert.equal(fresh.retention, 'accepted');
    assert.equal(view.queryLongTerm('recovered').experiences.length, 1);
    assert.equal(recovery.retention, 'accepted', 'Persisted in-flight flag prevents same evidence retry after recovery');
    assert.equal((await memory.accept(writer, input('timeout'), 'ordinary-self')).retention, 'not-assessed');
    assert.equal(view.queryLongTerm('timeout').experiences.length, 1);
    assert.deepEqual(observed, ['ok', 'timeout', '429', 'ok', 'ok']);
    return { observed, timeout: 'fact-only', limitedShare: 'no-injection', recovery, fresh, duplicates: 0 };
  } finally { server.close(); server.closeAllConnections(); }
});
if (!only || only === 'F3') await run('F3', async () => {
  const folder = join(directory, 'write-failure');
  let memory = memoryAt(folder);
  bind(memory);
  assert.equal((await memory.accept(writer, input('durable'), 'requires-review')).fact, 'accepted');
  const snapshot = join(folder, 'memory.v2.json');
  const before = readFileSync(snapshot);
  const temporary = snapshot + '.tmp';
  mkdirSync(temporary);
  let failure;
  try { await memory.accept(writer, input('failed-write'), 'requires-review'); }
  catch (error) { failure = error.code; }
  assert.ok(failure, 'snapshot write must reject');
  assert.deepEqual(readFileSync(snapshot), before);
  assert.equal(facts(memory.session(reader), 'failed-write').status, empty);
  assert.equal(facts(memory.session(reader), 'durable').status, empty);
  rmdirSync(temporary);
  memory = memoryAt(folder);
  bind(memory);
  assert.equal(facts(memory.session(reader), 'durable').status, 'supported');
  assert.equal(facts(memory.session(reader), 'failed-write').status, empty);
  assert.equal((await memory.accept(writer, input('failed-write'), 'requires-review')).fact, 'accepted');
  return { failure, previousSnapshot: 'byte-identical', stoppedWriter: 'did-not-report-success', recovery: 'accepted' };
});
if (!only || only === 'F4') await run('F4', async () => {
  const { createQqSourceCapture, readQqSourceBatch } = await import(pathToFileURL(join(bridge, 'src', 'qq-memory-source.mjs')));
  const { openFusionEventJournal } = await import(pathToFileURL(join(bridge, 'src', 'fusion-events.mjs')));
  const folder = join(directory, 'qq-fault');
  mkdirSync(folder, { recursive: true });
  const target = 'group:91002', accountId = '91001', srcPolicy = qqSourcePolicy(agentId, accountId, target);
  const scope = { target, accountId, topic: 'qq-fault', writerSessionId: writer, relationId: 'qq-room' };
  let epoch = 7;
  let identity = { accountId, agentId, connectionId: 'fixture-connection' };
  const send = createQqSourceCapture({ stateDir: folder, identity: () => identity, authority: () => epoch && { epoch } });
  const legacy = openFusionEventJournal(folder);
  const receipt = (seq, messageId) => legacy.append({ key: target, seq, messageId, time: Date.now(), isSelf: true,
    eventType: 'outbound', deliveryStatus: 'succeeded' });
  const origin = { sessionId: 'bridge-session', actionId: 'turn-12', producer: 'dsh-turn' };
  const opts = { agentId, ownerId, storageDirectory: pathToFileURL(folder + sep), relationshipRules: { 'qq-room': [srcPolicy] },
    currentGrant: () => undefined };
  const mount = () => {
    const memory = createContinuousMemory(opts);
    ok(memory.bindSession({ agentId, binding: binding(writer, 'qq', 'group-91002', accountId) }));
    ok(memory.bindSession({ agentId, binding: binding(reader) }));
    const adapter = createQqSourceAdapter(memory, { scopes: [scope], verifyAction: (_scope, row) => row.actionId === origin.actionId,
      currentAuthority: () => epoch ? { accountId, agentId, epoch } : undefined });
    return { memory, adapter, view: memory.session(reader) };
  };
  const row = send.begin(target, origin);
  assert.ok(send.confirm(row, '1201', receipt(12, '1201'), 'text'));
  const [first] = readQqSourceBatch(folder);
  const a = mount();
  ok(a.adapter.authorizeReader(target, reader, 'disclose'));
  assert.equal((await a.adapter.ingest(first.source)).status, 'accepted');
  assert.equal((await a.adapter.ingest(first.source)).status, 'unchanged');
  assert.equal(facts(a.view, scope.topic).experiences.length, 1);
  const late = send.begin(target, origin);
  assert.ok(send.observeMembership({ self_id: accountId, user_id: accountId, group_id: '91002', notice_type: 'group_decrease',
    time: Math.floor((Date.now() - 20_000) / 1000) }));
  const [membership] = readQqSourceBatch(folder, first.cursor);
  assert.equal((await a.adapter.ingest(membership.source)).status, 'accepted');
  assert.equal(a.view.readRelation('qq-room', reader).state, 'unknown');
  epoch = 0;
  const lateReceipt = receipt(13, '1202');
  assert.equal(send.confirm(late, '1202', lateReceipt, 'text'), undefined);
  assert.ok(send.revoke(target, 7));
  const [revoked] = readQqSourceBatch(folder, membership.cursor);
  assert.equal(revoked.source.kind, 'revocation');
  assert.equal((await a.adapter.ingest(revoked.source)).status, 'accepted');
  assert.equal(facts(a.view, scope.topic).status, empty);
  epoch = 7;
  identity = { ...identity, connectionId: 'reconnected' };
  const b = mount();
  assert.equal(b.adapter.authorizeReader(target, reader, 'disclose'), 'denied');
  assert.equal((await b.adapter.ingest(first.source)).status, 'denied');
  assert.equal(facts(b.view, scope.topic).status, empty);
  return { duplicate: 'unchanged', lateReceipt: 'not-admitted', membership: 'unknown', revokedAfterRestart: 'blocked' };
});
console.log(JSON.stringify({ directory, results }));
