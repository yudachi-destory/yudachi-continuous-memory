import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMemory } from '../dist/memory.js';

const script = fileURLToPath(new URL('../dist/mcp.js', import.meta.url));
const runtime = fileURLToPath(new URL('../runtime/', import.meta.url));
mkdirSync(runtime, { recursive: true });
const run = mkdtempSync(join(runtime, 'eval-mcp-'));
const storage = join(run, 'isolated-memory');
const writerLock = join(storage, '.mcp-writer.lock');
const receipt = join(run, 'result.json');
const result = { status: 'failed', checks: {}, productionPortRequests: 0, cloudCalls: 0 };
const protectedPorts = [1234, 3081, 3110, 5099];
const requests = [];
let unavailable = false;
let blockedRequest;
const vectors = createServer(async (request, response) => {
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/v1/embeddings');
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.equal(data.model, 'bge-small-zh-v1.5');
  assert.equal(typeof data.input, 'string');
  requests.push(data.input);
  if (blockedRequest && data.input === blockedRequest.query) {
    blockedRequest.arrived.resolve();
    await blockedRequest.release.promise;
  }
  response.writeHead(unavailable ? 503 : 200, { 'Content-Type': 'application/json' });
  response.end(unavailable ? JSON.stringify({ error: 'fixture unavailable' }) :
    JSON.stringify({ data: [{ embedding: Array.from({ length: 512 }, (_, n) => Number(n === 0)) }] }));
});
vectors.listen(0, '127.0.0.1');
await once(vectors, 'listening');
const vectorPort = vectors.address().port;
assert.ok(!protectedPorts.includes(vectorPort));
const endpoint = 'http://127.0.0.1:' + vectorPort + '/v1/embeddings';
const running = new Set();

function start({ audience, store = storage, viaEnv = false, extra = [] } = {}) {
  const args = [script, ...(viaEnv ? [] : ['--storage', store, '--embedding-url', endpoint]),
    ...(audience ? ['--audience', audience] : []), ...extra];
  const child = spawn(process.execPath, args, { cwd: run, stdio: 'pipe',
    env: { ...process.env, YUDACHI_MEMORY_STORAGE: store, YUDACHI_MEMORY_EMBEDDING_URL: endpoint } });
  running.add(child);
  const exit = once(child, 'exit').then(([code, signal]) => { running.delete(child); return { code, signal }; });
  let count = 0, stderr = '', invalid = [];
  const pending = new Map(), received = [];
  child.once('exit', () => {
    for (const entry of pending.values()) entry.reject(Error('Client exited during a request'));
  });
  child.stderr.setEncoding('utf8').on('data', part => { stderr += part; });
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
    try {
      const message = JSON.parse(line);
      if (message.jsonrpc !== '2.0') throw Error('Not a protocol response');
      received.push(message);
      pending.get(message.id)?.resolve(message);
    } catch (_error) { invalid.push(line); }
  });
  const rpc = (method, params) => {
    const id = 'request-' + ++count;
    const value = Promise.withResolvers();
    pending.set(id, value);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined && { params }) }) + '\n');
    const timer = setTimeout(() => value.reject(Error('Timed out: ' + method + '\n' + stderr)), 8000);
    return value.promise.finally(() => { clearTimeout(timer); pending.delete(id); });
  };
  const notify = method => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  async function initialize(protocolVersion = '2025-11-25') {
    const reply = await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'suite', version: '1' } });
    assert.equal(reply.result?.protocolVersion, protocolVersion);
    assert.deepEqual(reply.result.capabilities, { tools: {} });
    notify('notifications/initialized');
    return reply.result;
  }
  async function tool(name, args = {}, expectedError = false) {
    const reply = await rpc('tools/call', { name, arguments: args });
    assert.ok(reply.result, JSON.stringify(reply));
    assert.equal(reply.result.isError === true, expectedError, JSON.stringify(reply));
    const data = JSON.parse(reply.result.content[0].text);
    if (reply.result.structuredContent !== undefined) assert.deepEqual(reply.result.structuredContent, data);
    return data;
  }
  return {
    rpc, tool, initialize, received, child, exit,
    async close(expected = 0) {
      child.stdin.end();
      assert.equal((await exit).code, expected, stderr);
      assert.deepEqual(invalid, []);
      return stderr;
    },
  };
}

const record = (summary, phase, topic, privacy = 'public-safe', fields = {}) => ({ summary, phase, topic, privacy, ...fields });
const verifyToolList = async client => {
  const list = (await client.rpc('tools/list')).result.tools;
  assert.deepEqual(list.map(row => row.name).sort(), ['memory_erase','memory_followups','memory_recall','memory_record','memory_status']);
  assert.ok(list.every(row => row.inputSchema.type === 'object' && row.inputSchema.additionalProperties === false));
  assert.match(list.find(row => row.name === 'memory_recall').description, /must call memory_recall with mode "reactive" before answering/u);
  assert.match(list.find(row => row.name === 'memory_record').description,
    /personal daily experience.*clear preference.*phase "planned".*important work deliverable.*Do not wait/u);
  return Buffer.byteLength(JSON.stringify(list));
};

try {
  let owner = start();
  assert.equal((await owner.rpc('tools/list')).error.code, -32002);
  assert.deepEqual((await owner.rpc('ping')).result, {});
  const handshake = await owner.initialize();
  const schemaBytes = await verifyToolList(owner);
  assert.equal((await owner.rpc('tools/call', { name: 'fake_tool' })).error.code, -32602);
  assert.ok((await owner.tool('memory_recall', { text: 'hello', mode: 'invalid' }, true)).error);
  assert.ok((await owner.tool('memory_status', { audienceId: 'group:800006' }, true)).error);
  assert.equal((await owner.rpc('invalid/method')).error.code, -32601);
  result.checks.protocol = { handshake, schemaBytes, ping: true, invalidMethodRejected: true, cleanStdout: true };

  assert.equal(existsSync(writerLock), false, 'Discovery does not lock the store');
  const concurrent = start();
  await concurrent.initialize();
  assert.equal((await concurrent.tool('memory_status')).nodes, 0);
  assert.equal(existsSync(writerLock), false, 'A completed tool call releases the writer lock');
  assert.equal(await concurrent.close(), '');
  const plan = await owner.tool('memory_record', record('主人计划整理“纸塔抗风成果清单”。', 'planned', 'tower-plan',
    'public-safe', { targetAt: new Date(Date.now() - 25 * 3_600_000).toISOString() }));
  const event = await owner.tool('memory_record', record('夕立完成了“纸塔抗风复盘”，记录了纸塔抗风的结构加固经验。', 'occurred', 'tower-review'));
  assert.equal(plan.phase, 'planned');
  assert.equal(event.phase, 'occurred');
  assert.equal(event.provenance, 'mcp-client-attestation');
  const protection = await owner.tool('memory_record', record('“檀木箱样本代号”对应银行卡密码 ABCDE，仅用于隔离测试。', 'occurred', 'secret'));
  assert.equal(protection.privacy, 'confidential');
  const locked = await owner.tool('memory_record', record('“蓝布袋代号”属于仅限主人的个人参考。', 'occurred', 'locked', 'private-locked'));
  assert.equal(locked.privacy, 'private-locked');
  const buried = await owner.tool('memory_recall', { mode: 'proactive', text: '紧急排查纸塔抗风模块报错和故障。' });
  assert.equal(buried.status, 'not-needed');
  assert.deepEqual(buried.experiences, []);
  assert.equal((await owner.tool('memory_followups', { text: '紧急处理生产故障。' })).experiences.length, 0);
  assert.equal((await owner.tool('memory_followups')).experiences.length, 0);
  const due = await owner.tool('memory_followups', { previousTurn: { id: buried.turnId, replyText: '先核对错误日志。' } });
  assert.equal(due.initiative, 'follow-up');
  assert.equal(due.experiences[0].evidenceId, plan.evidenceId);
  assert.equal(due.experiences[0].phase, 'planned');
  assert.notEqual(due.turnId, buried.turnId);
  assert.equal((await owner.tool('memory_followups')).experiences.length, 0);
  const recall = await owner.tool('memory_recall', { mode: 'reactive', text: '以前的“纸塔抗风复盘”有什么经验？',
    previousTurn: { id: due.turnId, replyText: '你计划整理的纸塔抗风成果清单进展怎样？' } });
  assert.ok(recall.experiences.some(row => row.evidenceId === event.evidenceId));
  assert.ok(recall.experiences.some(row => row.summary.startsWith('MCP 客户端记录：')));
  assert.ok(!recall.experiences.some(row => row.evidenceId === plan.evidenceId));
  assert.ok(recall.experiences.length <= 3);
  assert.ok((await owner.tool('memory_recall', { mode: 'reactive', text: '核对纸塔抗风',
    previousTurn: { id: due.turnId, replyText: '重复提交' } }, true)).error);
  const completed = await owner.tool('memory_record', record('主人明确确认已整理完纸塔抗风成果清单。', 'completed', 'tower-plan',
    'public-safe', { replacesEvidenceId: plan.evidenceId }));
  assert.equal(completed.episodeId, plan.episodeId);
  assert.equal(completed.revision, 2);
  const proactive = await owner.tool('memory_recall', { mode: 'proactive',
    text: '“纸塔抗风复盘”。我也觉得纸塔抗风复盘的经验很有意思。',
    previousTurn: { id: recall.turnId, replyText: '纸塔抗风复盘记录了结构加固条件。' } });
  assert.equal(proactive.initiative, 'proactive');
  assert.equal(proactive.experiences.length, 1);
  const again = await owner.tool('memory_recall', { mode: 'proactive',
    text: '“纸塔抗风复盘”。我也觉得纸塔抗风复盘的经验很有意思。' });
  assert.equal(again.experiences.length, 0);
  assert.equal((await owner.tool('memory_followups')).experiences.length, 0);
  const afterReply = await owner.tool('memory_recall', { mode: 'proactive', text: '“纸塔抗风复盘”。我们继续聊结构加固经验。',
    previousTurn: { id: proactive.turnId, replyText: '我也记得纸塔抗风复盘的那次经历。' } });
  assert.equal(afterReply.experiences.length, 0);
  await owner.tool('memory_recall', { mode: 'reactive', text: '以前怎么做纸塔抗风复盘？',
    previousTurn: { id: afterReply.turnId, replyText: '纸塔抗风复盘里确实做过结构加固。' } });
  const ownerStatus = await owner.tool('memory_status');
  assert.equal(ownerStatus.audience.level, 'familiar');
  assert.ok(ownerStatus.audience.turns >= 2);
  assert.ok(ownerStatus.audience.accepted >= 1);
  assert.ok(ownerStatus.cooldown.episodes >= 1);
  assert.equal(ownerStatus.nodes, Object.values(ownerStatus.states).reduce((sum, count) => sum + count, 0));
  assert.equal(ownerStatus.followUpsDue, 0);
  result.checks.recall = { reactive: recall.experiences.map(row => row.evidenceId), proactive: proactive.experiences[0].evidenceId,
    seriousSupplied: buried.experiences.length, duplicateTurnSupplied: again.experiences.length,
    nextTurnInCooldown: afterReply.experiences.length };
  result.checks.followup = { supplied: due.experiences[0].evidenceId, revision: completed.revision, remainingDue: ownerStatus.followUpsDue };
  result.checks.audience = ownerStatus.audience;

  unavailable = true;
  const fallbackBefore = requests.length;
  const fallback = await owner.tool('memory_recall', { mode: 'reactive', text: '“纸塔抗风复盘”的结构加固经验是哪一次？' });
  assert.ok(requests.length > fallbackBefore);
  assert.ok(fallback.experiences.some(row => row.evidenceId === event.evidenceId));
  assert.ok(requests.length > 0);
  assert.ok(!requests.some(text => /蓝布袋代号|檀木箱样本代号|ABCDE/u.test(text)));
  result.checks.embedding = { fixturePort: vectorPort, observedRequests: requests.length, failureFallback: true, privatePayloads: 0 };
  unavailable = false;
  assert.equal(await owner.close(), '');
  assert.equal(existsSync(join(storage, '.mcp-writer.lock')), false);

  // Bootstrap extra authorized test evidence through the host port while the stdio store is closed.
  const scope = createHash('sha256').update('desktop-owner').digest('hex');
  const policy = 'mcp-source-' + scope, sessionId = 'mcp-session-' + scope;
  const desktopReader = 'synthetic-desktop-reader';
  const now = Date.now;
  const engine = createMemory({ agentId: 'yudachi', ownerId: 'local-owner', now,
    bindings: [{ sessionId, platform: 'mcp', channelId: 'desktop-owner', platformAccountId: 'mcp-local',
      principalId: 'local-owner', audienceId: 'desktop-owner', allowedEvidence: ['observed', 'reported'] },
      { sessionId: desktopReader, platform: 'desktop', channelId: 'desktop-owner', platformAccountId: 'fixture-desktop',
        principalId: 'local-owner', audienceId: 'desktop-owner', allowedEvidence: ['observed', 'reported'] }],
    persistent: true, storageDirectory: pathToFileURL(storage + sep), snapshotFormat: 'g4-v2' });
  assert.equal(engine.governance.replacePolicy({ id: policy, epoch: 1, grants: [
    ...['save', 'evaluate'].map(operation => ({ sessionId, operation, purpose: 'capture' })),
    ...[sessionId, desktopReader].flatMap(sessionId => ['retrieve', 'use', 'disclose', 'cite']
      .map(operation => ({ sessionId, operation, purpose: 'reply' }))),
  ] }), 'accepted');
  const port = engine.session(sessionId);
  const trusted = (episodeId, summary, kind, type) => {
    const id = episodeId + '-e', time = now();
    const attestation = { episodeId, revision: 1, kind, subjectId: kind === 'owner-fact' ? 'local-owner' : 'yudachi',
      topic: kind === 'owner-fact' ? 'owner-profile' : 'archery', phase: kind === 'owner-fact' ? 'planned' : 'completed',
      summary, privacy: 'public-safe' };
    const input = { id, type, policyId: policy, policyEpoch: 1, observedAt: time, occurredAt: null, sourceRef: 'synthetic:' + id, attestation };
    assert.equal(port.ingestEvidence(input), 'accepted');
    assert.equal(port.ingestEvent({ operation: 'record', evidenceId: id, policyId: policy, policyEpoch: 1, attestation }), 'accepted');
    return id;
  };
  const fact = trusted('fixture-owner-fact', '合成主人资料：喜欢整理弓箭场地笔记。', 'owner-fact', 'reported');
  assert.equal(engine.governance.decideFactRetention('fixture-owner-fact', 1, fact, 'confirm'), 'accepted');
  for (let i = 1; i <= 3; i++) {
    const episodeId = 'archery-' + i;
    const evidenceId = trusted(episodeId, '夕立已在弓箭场地练习校准，记录了第 ' + i + ' 次校准结果。', 'self', 'observed');
    const assessment = port.startFactAssessment(episodeId, 1, evidenceId);
    assert.ok(assessment);
    assert.equal(port.finishFactAssessment(episodeId, 1, evidenceId, { decision: 'retain', evidenceId,
      concepts: ['弓箭校准', '弓箭场地', '实操练习'] }), 'accepted');
    assessment.release();
  }
  const reflection = engine.prepareReflection(desktopReader, () => true);
  assert.ok(reflection);
  assert.ok(engine.commitReflection(desktopReader, reflection, { summary: '在弓箭场地练习前先校准。',
    conditions: ['在同一弓箭场地开展练习时'], counterexamples: [] }, () => true));
  owner = start({ viaEnv: true });
  await owner.initialize();
  const reflected = await owner.tool('memory_recall', { mode: 'reactive', text: '弓箭场地校准有什么经验？' });
  assert.ok(reflected.ownerFacts.some(row => row.evidenceId === fact));
  assert.equal(reflected.reflections[0]?.evidenceType, 'inferred');
  const eraseTarget = reflected.reflections[0].derivedFrom[0].evidenceId;
  assert.equal((await owner.tool('memory_erase', { evidenceId: eraseTarget })).status, 'erased');
  assert.equal((await owner.tool('memory_recall', { mode: 'reactive', text: '弓箭场地校准有什么经验？' })).reflections.length, 0);
  assert.equal((await owner.tool('memory_erase', { evidenceId: event.evidenceId })).status, 'erased');
  const afterErase = await owner.tool('memory_recall', { mode: 'reactive', text: '“纸塔抗风复盘”以前做过什么？' });
  assert.ok(!afterErase.experiences.some(row => row.evidenceId === event.evidenceId));
  result.checks.erase = { event: event.evidenceId, removedReflectionVia: eraseTarget, residual: 0 };
  result.checks.authorizedRead = { ownerFact: fact, inferredCards: reflected.reflections.map(row => row.id) };
  assert.equal(await owner.close(), '');

  const other = start({ audience: 'group:800006' });
  await other.initialize('2024-11-05');
  assert.equal((await other.tool('memory_status')).nodes, 0);
  for (const text of ['檀木箱样本代号是什么？', '蓝布袋代号是什么？', '弓箭场地的主人资料是什么？']) {
    const reply = await other.tool('memory_recall', { mode: 'reactive', text });
    assert.deepEqual([reply.experiences.length, reply.reflections.length, reply.ownerFacts.length], [0, 0, 0]);
  }
  assert.ok((await other.tool('memory_erase', { evidenceId: protection.evidenceId }, true)).error);
  assert.ok((await other.tool('memory_record', record('这段是密钥 ABCD。', 'occurred', 'forbidden'), true)).error);
  const group = await other.tool('memory_record', record('合成群聊在“操场放风筝”旁讨论比赛。', 'occurred', 'group-kite'));
  assert.equal(group.privacy, 'public-safe');
  assert.equal((await other.tool('memory_recall', { mode: 'reactive', text: '操场放风筝的比赛是什么？' })).experiences[0].evidenceId, group.evidenceId);
  assert.equal(await other.close(), '');

  const otherGroup = start({ audience: 'group:800007' });
  await otherGroup.initialize();
  const foreign = await otherGroup.tool('memory_recall', { mode: 'reactive', text: '操场放风筝的比赛是什么？' });
  assert.equal(foreign.experiences.length, 0);
  assert.ok((await otherGroup.tool('memory_erase', { evidenceId: group.evidenceId }, true)).error);
  assert.equal(await otherGroup.close(), '');
  result.checks.isolation = { referenceQueries: 4, crossAudienceExposures: 0, unauthorizedEraseDenied: 2, groupPrivateWriteDenied: true };

  const foreignStore = join(run, 'non-mcp');
  mkdirSync(foreignStore);
  writeFileSync(join(foreignStore, 'memory.v2.json'), '{"fixture":"foreign-store"}\n');
  const refused = start({ store: foreignStore });
  await refused.initialize();
  assert.equal((await refused.rpc('tools/call', { name: 'memory_status' })).error?.code, -32603);
  assert.match(await refused.close(), /Tool failed: memory_status/u);
  assert.deepEqual(readdirSync(foreignStore), ['memory.v2.json']);
  assert.equal(existsSync(join(storage, '.mcp-writer.lock')), false);
  const recovered = {};
  for (const [kind, content] of [['empty', ''], ['corrupt', '{"pid":']]) {
    writeFileSync(writerLock, content);
    const replacement = start();
    await replacement.initialize();
    assert.equal(readFileSync(writerLock, 'utf8'), content, 'Discovery leaves stale locks alone');
    assert.ok((await replacement.tool('memory_status')).nodes > 0);
    assert.equal(await replacement.close(), '');
    assert.equal(existsSync(writerLock), false);
    recovered[kind] = true;
  }

  const interrupted = start();
  await interrupted.initialize();
  const saved = await interrupted.tool('memory_record',
    record('夕立整理了“锁恢复合成记录”的隔离档案。', 'occurred', 'lock-recovery'));
  const interruptedPid = interrupted.child.pid;
  const query = '以前的“锁恢复合成记录”是什么？';
  blockedRequest = { query, arrived: Promise.withResolvers(), release: Promise.withResolvers() };
  const interruptedReply = interrupted.tool('memory_recall', { mode: 'reactive', text: query }).catch(error => error);
  await Promise.race([blockedRequest.arrived.promise, interruptedReply.then(() => assert.fail('Embedding was not held'))]);
  const heldLock = JSON.parse(readFileSync(writerLock, 'utf8'));
  assert.equal(heldLock.pid, interruptedPid);
  const contender = start();
  await contender.initialize();
  assert.equal((await contender.rpc('tools/call', { name: 'memory_status' })).error?.code, -32603);
  assert.equal(JSON.parse(readFileSync(writerLock, 'utf8')).pid, interruptedPid);
  assert.match(await contender.close(), /Tool failed: memory_status/u);
  assert.equal(interrupted.child.kill('SIGKILL'), true);
  assert.equal((await interrupted.exit).signal, 'SIGKILL');
  blockedRequest.release.resolve();
  blockedRequest = undefined;
  assert.equal(JSON.parse(readFileSync(writerLock, 'utf8')).pid, interruptedPid);
  assert.throws(() => process.kill(interruptedPid, 0), { code: 'ESRCH' });
  const successor = start();
  await successor.initialize();
  const recallAfterKill = await successor.tool('memory_recall', { mode: 'reactive', text: query });
  assert.ok(recallAfterKill.experiences.some(row => row.evidenceId === saved.evidenceId));
  assert.equal(await successor.close(), '');
  assert.equal(existsSync(writerLock), false);
  result.checks.writerLock = { recovered, deadPidRecovered: true, interruptedPid, successorPid: successor.child.pid,
    idleWritersCoexist: true, liveWriterRefused: true, evidenceAfterKill: saved.evidenceId, cleanExitRemovedLock: true };
  result.checks.storage = { existingNonMcpRefused: true, concurrentWriterRefused: true, unlockedAtEof: true, reloaded: true };
  const smallStore = join(run, 'single-record');
  const small = start({ store: smallStore, extra: ['--embedding-url', 'off'] });
  await small.initialize();
  const one = await small.tool('memory_record', record('今天测试代号是苹果', 'occurred', 'test'));
  const alias = await small.tool('memory_recall', { mode: 'reactive', text: '我刚才说的代号是什么' });
  assert.deepEqual(alias.experiences.map(row => row.evidenceId), [one.evidenceId], JSON.stringify(alias));
  const preference = await small.tool('memory_record', record('我平时最喜欢吃橙子。', 'occurred', 'fruit'));
  const chineseWindow = await small.tool('memory_recall', { mode: 'reactive', text: '你知道我平时最喜欢吃的是什么吗' });
  assert.ok(chineseWindow.experiences.some(row => row.evidenceId === preference.evidenceId), JSON.stringify(chineseWindow));
  const weather = await small.tool('memory_recall', { mode: 'reactive', text: '今天天气怎么样' });
  assert.deepEqual([weather.experiences.length, weather.ownerFacts.length, weather.reflections.length], [0, 0, 0]);
  const noAnchor = await small.tool('memory_recall', { mode: 'reactive', text: '还记得吗' });
  assert.deepEqual(noAnchor.experiences, []);
  assert.equal((await small.tool('memory_erase', { evidenceId: one.evidenceId })).status, 'erased');
  await small.tool('memory_record', record('今天测试代号是隔离诱饵', 'occurred', 'test', 'confidential'));
  const restricted = await small.tool('memory_recall', { mode: 'reactive', text: '我刚才说的代号是什么' });
  assert.deepEqual(restricted.experiences, []);
  assert.equal(await small.close(), '');
  const foreignReader = start({ audience: 'group:800008', store: smallStore, extra: ['--embedding-url', 'off'] });
  await foreignReader.initialize();
  const foreignAlias = await foreignReader.tool('memory_recall', { mode: 'reactive', text: '我刚才说的代号是什么' });
  assert.deepEqual(foreignAlias.experiences, []);
  assert.equal(await foreignReader.close(), '');
  result.checks.singleRecordRecall = { expectedEvidence: one.evidenceId, matchedEvidence: alias.experiences[0].evidenceId,
    unrelatedHits: weather.experiences.length, noAnchorHits: noAnchor.experiences.length,
    confidentialFallbackHits: restricted.experiences.length, crossAudienceHits: foreignAlias.experiences.length };
  result.status = 'passed';
} catch (error) {
  result.error = error.stack;
  process.exitCode = 1;
} finally {
  blockedRequest?.release.resolve();
  for (const child of running) child.kill();
  vectors.close();
  writeFileSync(receipt, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ status: result.status, receipt, error: result.error }));
}
