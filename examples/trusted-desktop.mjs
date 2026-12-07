import { resolve } from 'node:path';

export const name = 'continuous-memory-synthetic-desktop';
export const inject = ['continuousMemory'];

/** Synthetic host binder. Account and audience come from host configuration, never chat text. */
export function apply(ctx, config) {
  const service = ctx.continuousMemory;
  const api = service.api;
  const sourcePolicy = 'isolated-desktop-source';
  const initialized = api.replacePolicy({ id: sourcePolicy, epoch: 1, grants: [] });
  if (initialized !== 'accepted') throw Error('Cannot restore synthetic source authority');
  service.setConsolidationGrant({ id: 'isolated-self-retain', version: 1, issuer: config.ownerId,
    agentId: api.agentId, principalId: config.ownerId, sourcePolicyId: sourcePolicy, sourcePolicyEpoch: 1,
    evidenceTypes: ['observed', 'receipt'], revoked: false });
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    if (resolve(agent.session.header.cwd) !== resolve(config.workspace) || message.source?.kind !== 'user' ||
        typeof message.source.rpcId !== 'string') return;
    const binding = { sessionId: agent.session.id, platform: 'desktop', channelId: 'isolated-workspace',
      platformAccountId: 'isolated-desktop', principalId: config.ownerId, audienceId: 'owner-private',
      allowedEvidence: ['reported', 'observed', 'receipt', 'inferred'] };
    const bound = api.bindSession({ agentId: api.agentId, binding });
    if (bound !== 'accepted' && bound !== 'unchanged') throw Error('Trusted binding refused');
    api.setSessionGrants(sourcePolicy, 1, agent.session.id, [
      { operation: 'save', purpose: 'capture' }, { operation: 'evaluate', purpose: 'capture' },
      ...['recall', 'reply'].flatMap(purpose =>
        ['retrieve', 'use', 'disclose', 'cite'].map(operation => ({ operation, purpose }))),
    ]);
    const text = message.content.filter(part => part.type === 'text').map(part => part.text).join(' ');
    const intent = /记忆机制|检索算法|数据库|插件接口/u.test(text) ? 'technical' : /纸塔/u.test(text) ? 'experience' : 'casual';
    service.setConversationContext(agent.session.id, intent === 'experience' ? {
      intent, audienceId: binding.audienceId, topic: 'paper-tower', topicAliases: ['纸塔'],
      explicitRecall: /那次|回忆|记得/u.test(text),
    } : { intent, audienceId: binding.audienceId });
  });
  console.info('continuous-memory-plugin-ready ' + JSON.stringify({
    core: typeof api.accept, dynamicBinding: typeof api.bindSession, sessionGrants: typeof api.setSessionGrants,
    contexts: typeof service.setConversationContext, modelEnabled: false, toolsRegisteredByPlugin: 0,
  }));
}
