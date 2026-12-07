import { randomUUID } from 'node:crypto';
import { SessionId } from '@deepseek-ai/dsh-session';
import { isHarnessError, type FinishReason, type GenerateOptions, type LlmFailure, type LlmRuntime,
  type TokenUsage } from '@deepseek-ai/dsh-llm';
import { candidateInstructions, shareInstructions, reflectionInstructions, selectedEvidence, type ModelDecision, type ModelDecisionRequest, type ReflectionRequest } from './model.js';

export interface ModelRoute {
  provider: string;
  model: string;
  candidateMaxTokens?: number;
  shareMaxTokens?: number;
}
export type DecisionAudit = {
  requestId: string;
  route: { provider: string; model: string; maxTokens: number };
  request: { kind: 'candidate'; candidate: { evidenceId: string } } | { kind: 'share' | 'reflection'; evidenceIds: string[] };
  sessionId: string;
  status: 'requested' | 'received' | 'unavailable' | 'invalid' | 'error';
  finishKind?: FinishReason['kind'] | 'missing' | 'threw';
  failure?: Pick<LlmFailure, 'code' | 'status' | 'requestId'>;
  usage?: TokenUsage;
  output?: { decision: 'retain' | 'defer' | 'ignore' | 'share' | 'skip'; evidenceId?: string; selectedIds?: string[] };
};

/** Use the host's existing DSH provider; the adapter has no credentials or network client. */
export function createDshModelDecision(llm: Pick<LlmRuntime, 'stream'> & Partial<Pick<LlmRuntime, 'resolveModelInfo'>>, route: ModelRoute,
  record: (entry: DecisionAudit) => void) {
  if (!route.provider || !route.model ||
      ![route.candidateMaxTokens ?? 256, route.shareMaxTokens ?? 256].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw Error('Invalid memory decision model route');
  }
  return async (request: ModelDecisionRequest | ReflectionRequest, context: Parameters<ModelDecision>[1]) => {
    // The provider needs the scoped summary and evidence ID. Episode metadata stays with the host.
    const payload = request.kind === 'candidate' ? request : request.kind === 'reflection' ? {
      kind: request.kind, concept: request.concept, sources: request.sources.map(({ evidenceId, summary, phase }) => ({ evidenceId, summary, phase })),
    } : {
      kind: request.kind, userText: request.userText,
      experiences: request.experiences.map(({ phase, summary, evidenceId, concepts, originContext }) =>
        ({ phase, summary, evidenceId, concepts, platform: originContext?.platform })),
      recentlyMentionedEvidenceIds: request.recentlyMentionedEvidenceIds.filter(id =>
        request.experiences.some(item => item.evidenceId === id)),
    };
    const options: GenerateOptions = { provider: route.provider, model: route.model,
      system: request.kind === 'candidate' ? candidateInstructions : request.kind === 'reflection' ? reflectionInstructions : shareInstructions,
      messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(payload) }] }],
      maxTokens: (request.kind === 'share' ? route.shareMaxTokens : route.candidateMaxTokens) ?? 256,
      sessionId: SessionId(context.sessionId), signal: context.signal };
    const evidenceIds = request.kind === 'candidate' ? [request.candidate.evidenceId]
      : (request.kind === 'reflection' ? request.sources : request.experiences).map(({ evidenceId }) => evidenceId);
    const audit = { requestId: randomUUID(), route: { provider: route.provider, model: route.model, maxTokens: options.maxTokens! },
      request: request.kind === 'candidate'
        ? { kind: request.kind, candidate: { evidenceId: request.candidate.evidenceId } }
        : { kind: request.kind, evidenceIds }, sessionId: context.sessionId };
    record({ ...audit, status: 'requested' });
    const texts: string[] = [];
    const diagnostics: Pick<DecisionAudit, 'finishKind' | 'failure' | 'usage'> = {};
    let nonTextOutput = false;
    try {
      const model = await llm.resolveModelInfo?.(route.provider, route.model, context.signal);
      const low = model?.reasoning?.efforts.find(effort => effort.id === 'low');
      if (low) options.reasoningEffort = low.id;
      for await (const chunk of llm.stream(options)) {
        if (chunk.type === 'usage') diagnostics.usage = chunk.usage;
        if (chunk.type === 'finish') {
          diagnostics.finishKind = chunk.reason.kind;
          if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
            const { code, status, requestId } = chunk.reason.failure;
            diagnostics.failure = { code, ...status === undefined ? {} : { status },
              ...requestId === undefined ? {} : { requestId } };
          }
        }
        if (chunk.type === 'block-end') {
          if (chunk.block.type === 'text') texts.push(chunk.block.text);
          else if (chunk.block.type !== 'reasoning') nonTextOutput = true;
        }
      }
    } catch (error) {
      record({ ...audit, ...diagnostics, status: 'error', finishKind: context.signal?.aborted ? 'aborted' : 'threw',
        ...isHarnessError(error) ? { failure: { code: error.code } } : {} });
      throw error;
    }
    diagnostics.finishKind ??= 'missing';
    const receipt = { ...audit, ...diagnostics };
    if (receipt.finishKind !== 'stop') { record({ ...receipt, status: 'unavailable' }); return undefined; }
    if (nonTextOutput) { record({ ...receipt, status: 'invalid' }); return null; }
    let output: unknown;
    try {
      output = JSON.parse(texts.join(''));
    } catch {
      record({ ...receipt, status: 'invalid' });
      return null;
    }
    if (request.kind === 'reflection') {
      record({ ...receipt, status: 'received' });
      return output;
    }
    let decisionOutput: DecisionAudit['output'];
    if (typeof output === 'object' && output !== null && 'decision' in output) {
      const { decision } = output;
      if (decision === 'retain' || decision === 'defer' || decision === 'ignore' || decision === 'share' || decision === 'skip') {
        const evidenceId = 'evidenceId' in output && typeof output.evidenceId === 'string' &&
          evidenceIds.includes(output.evidenceId) ? output.evidenceId : undefined;
        if (decision === 'share') {
          const selectedIds = selectedEvidence({ evidenceId, selectedIds: 'selectedIds' in output ? output.selectedIds : undefined }, evidenceIds);
          if (!selectedIds) { record({ ...receipt, status: 'invalid' }); return null; }
          decisionOutput = { decision, selectedIds, ...(evidenceId && { evidenceId }) };
        } else decisionOutput = { decision, ...(evidenceId && { evidenceId }) };
      }
    }
    record({ ...receipt, status: 'received', ...decisionOutput === undefined ? {} : { output: decisionOutput } });
    return output;
  };
}
