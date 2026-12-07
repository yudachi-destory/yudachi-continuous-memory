import { createContinuousMemory } from '@yudachi/continuous-memory';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve, sep } from 'node:path';

// Standalone synthetic example. This is a fixed offline decision, not an Agent evaluation.
const directory = resolve('runtime', 'core-example');
mkdirSync(directory, { recursive: true });
const agentId = 'demo-yudachi', ownerId = 'demo-owner', policyId = 'demo-source';
const writer = { sessionId: 'session-a', platform: 'desktop', channelId: 'demo-workspace',
  platformAccountId: 'demo-account', principalId: ownerId, audienceId: 'owner-private',
  allowedEvidence: ['reported', 'observed', 'receipt', 'inferred'] };
const grant = { id: 'demo-retain', version: 1, issuer: ownerId, agentId, principalId: ownerId,
  sourcePolicyId: policyId, sourcePolicyEpoch: 1, evidenceTypes: ['observed', 'receipt'], revoked: false };
const memory = createContinuousMemory({ agentId, ownerId, storageDirectory: pathToFileURL(directory + sep),
  currentGrant: () => grant, decide: async request => request.kind === 'candidate'
    ? { decision: 'retain', evidenceId: request.candidate.evidenceId, reason: '固定离线示例' }
    : { decision: 'share', evidenceId: request.experiences[0].evidenceId } });
memory.bindSession({ agentId, binding: writer });
const epoch = Date.now();
const policy = { id: policyId + '-' + randomUUID(), epoch: 1, grants: [
  { sessionId: writer.sessionId, operation: 'save', purpose: 'capture' },
  { sessionId: writer.sessionId, operation: 'evaluate', purpose: 'capture' },
] };
grant.sourcePolicyId = policy.id;
memory.replacePolicy(policy);
const episodeId = 'demo-' + randomUUID(), evidenceId = 'E-' + randomUUID();
const accepted = await memory.accept(writer.sessionId, {
  id: evidenceId, policyId: policy.id, policyEpoch: 1, type: 'receipt', sourceRef: 'synthetic:' + evidenceId,
  occurredAt: epoch - 1, observedAt: epoch,
  attestation: { episodeId, revision: 1, kind: 'self', subjectId: agentId, topic: 'paper-tower',
    phase: 'completed', summary: '我在合成工作坊搭好了纸塔。' },
}, 'ordinary-self');
const reader = { ...writer, sessionId: 'session-b' };
memory.bindSession({ agentId, binding: reader });
memory.setSessionGrants(policy.id, 1, reader.sessionId, ['reply', 'recall'].flatMap(purpose =>
  ['retrieve', 'use', 'disclose', 'cite'].map(operation => ({ operation, purpose }))));
const result = await memory.session(reader.sessionId).assembleReplyContext('那次纸塔工作坊发生了什么？', {
  intent: 'experience', audienceId: reader.audienceId, topic: 'paper-tower', topicAliases: ['纸塔'], explicitRecall: true,
});
console.log(JSON.stringify({ accepted, result }, null, 2));
