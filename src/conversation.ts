import type { Experience, ExperienceSelection, Initiative, QueryResult, ReplyFeedback, ReplyPreparation, ReplyTicket } from './memory.js';
import { classifyUtterance, ownerObservation, replyAtmosphere, selectedEvidence } from './model.js';
import type { ModelDecision, ReplyExperience } from './model.js';

export type ConversationContext = { initiative?: 'conversation' | 'idle' | 'off'; initiativeOnly?: boolean } & (
  | { intent: 'casual' | 'technical'; audienceId: string }
  | (ExperienceSelection & { intent: 'experience'; audienceId: string; topic?: string;
      topicAliases?: readonly string[]; refersToPreviousTopic?: boolean;
      recentlyMentionedEvidenceIds?: readonly string[] }));
export type ReplyStatus = 'added' | 'not-needed' | 'insufficient-evidence' | 'recheck-unavailable' |
  'model-skipped' | 'invalid-decision' | 'model-unavailable';
export type ReplyPort = {
  prepareReply(topic: string | undefined, selection?: ExperienceSelection, retentionFilter?: boolean | 'conversation'): ReplyPreparation;
  prepareSemanticReply?(topic: string | undefined, selection: ExperienceSelection, userText: string,
    audienceId: string): Promise<ReplyPreparation>;
  prepareFollowUp?(): ReplyPreparation;
  useForReply(ticket: ReplyTicket, audienceId: string, feedback?: ReplyFeedback): QueryResult;
};
type ReplyExperienceWithOrigin = ReplyExperience & Pick<Experience, 'originContext'>;

/** Resolve a trusted audience's supplied topic or search from the current message. */
export async function selectReply(port: ReplyPort, sessionId: string, userText: string,
  situation: ConversationContext, decide: ModelDecision, signal?: AbortSignal) {
  const empty = (status: ReplyStatus) => ({ status, experiences: [] as ReplyExperienceWithOrigin[], ticket: undefined,
    initiative: undefined as Initiative | undefined });
  if (situation.initiative !== undefined) {
    const input = situation.intent === 'experience' ? situation.queryText ?? userText : userText;
    const atmosphere = situation.initiative === 'idle' ? 'greeting' : replyAtmosphere(input.trim());
    const reactive = !situation.initiativeOnly && situation.intent === 'experience' && (situation.explicitRecall || atmosphere === 'question' ||
      atmosphere === 'work' && /回忆|回想|还记得|(?:上次|那次).*(?:怎么|什么)|\brecall\b/iu.test(input));
    if (!reactive) {
      const blocked = situation.initiative === 'off' || situation.intent === 'technical' ||
        (situation.intent === 'casual' && situation.initiative !== 'idle') ||
        atmosphere === 'work' || atmosphere === 'directive' || atmosphere === 'question' ||
        (situation.intent === 'experience' && (situation.maxItems === 0 || situation.maxTokenBudget === 0)) ||
        (/^group[:-]/u.test(situation.audienceId) && ownerObservation(input).privacy !== 'public-safe');
      if (blocked || signal?.aborted) return empty('not-needed');
      const follow = port.prepareFollowUp?.();
      let prepared = follow;
      let initiative: Initiative = 'follow-up';
      if (follow?.status !== 'prepared' && atmosphere === 'casual' && situation.intent === 'experience') {
        initiative = 'proactive';
        const recentEvidenceIds = [...(situation.recentEvidenceIds ?? []), ...(situation.recentlyMentionedEvidenceIds ?? [])];
        const selection = { ...situation, explicitRecall: false, proactive: true, queryText: input,
          maxItems: 1, maxTokenBudget: situation.maxTokenBudget ?? 240, recentEvidenceIds };
        prepared = port.prepareSemanticReply
          ? await port.prepareSemanticReply(undefined, selection, input, situation.audienceId)
          : port.prepareReply(undefined, selection, 'conversation');
      }
      if (signal?.aborted || prepared?.status !== 'prepared') return empty('not-needed');
      const result = port.useForReply(prepared.ticket, situation.audienceId, 'initiative');
      if (result.status !== 'supported') return empty('recheck-unavailable');
      const experiences: ReplyExperienceWithOrigin[] = result.experiences.map(({ episodeId, revision, evidenceId, topic, phase, summary, originContext, associationRefs }) =>
        ({ episodeId, revision, evidenceId, topic, phase, summary,
          ...(originContext && { originContext }), ...(associationRefs && { associationRefs }) }));
      return { status: 'added' as const, ticket: prepared.ticket, experiences, initiative };
    }
  }
  if (situation.intent !== 'experience') return empty('not-needed');
  if (!situation.explicitRecall && classifyUtterance(situation.queryText ?? userText) === 'chatter-noise') return empty('not-needed');
  const { topic, topicAliases } = situation;
  const scopedByAliases = topic !== undefined && topicAliases !== undefined;
  const text = (situation.queryText ?? userText).normalize('NFKC').toLowerCase().trim();
  // A specific spoken recall cue can search sleeping episodes through the ordinary share decision.
  const recallCue = situation.explicitRecall ??
    /^(?:@[^\s，,、]+[\s，,、]+)?(?:你|您)?(?:还记得|记不记得|请(?:你)?回忆|回忆一下)\s*(?![吗么呢?？。！!\s]*$)[\p{L}\p{N}]{2}/u.test(text);
  const mentionsTopic = scopedByAliases && topicAliases.some(alias => {
    const phrase = alias.normalize('NFKC').toLowerCase().trim();
    if (phrase.length < 2) return false;
    if (!/^[a-z0-9\s-]+$/u.test(phrase)) return text.includes(phrase);
    const escaped = phrase.replace(/[.*+?^$\{\}()|[\]\\]/gu, '\\$&').replace(/\s+/gu, '\\s+');
    return new RegExp('\\b' + escaped + '\\b', 'u').test(text);
  });
  const followsTopic = situation.refersToPreviousTopic &&
    /那次|当时|那件事|后来|接着说|上次|\b(?:that time|after that|what happened next)\b/u.test(text);
  const aliasMiss = scopedByAliases && !mentionsTopic && !followsTopic;
  let needsLexicalAnchor = false;
  if (!situation.explicitRecall && (topic === undefined || aliasMiss)) {
    const recallsPast = /(?:^|[。；;])\s*(?:请(?:你)?\s*)?(?:回忆|回顾|回想|你?还记得|recall\b)|(?:上次|当时|那次).*(?:怎么做|做了什么|说了什么|发生了什么)|\b(?:remind me (?:of|what|how)|what happened|how did)\b/u.test(text);
    const timedReminder = /提醒我(?![了的])|别忘了|不要忘记|^(?:请(?:你)?\s*)?记得/u.test(text) &&
      /今(?:天|晚)|明(?:天|早|晚|日)|后天|下(?:周|星期|个?月)|(?:周|星期)[一二三四五六日天]|\d+\s*(?:点|分钟后|小时后|天后)|\d{1,2}:\d{2}|稍后|一会儿|到时候/u.test(text);
    const todoRequest = /^(?:(?:请(?:你)?|帮我|麻烦(?:你)?)[\s,，]*)*(?:提醒我(?![了的])|别忘了|不要忘记)|(?:设(?:置|定)?|添加|新增|创建|安排|加)(?:一?[个条项])?(?:提醒|待办)|\b(?:remind me to|(?:do not|don't) forget to|(?:set|add|create|schedule) (?:a |an )?(?:reminder|to-?do))\b/u.test(text);
    needsLexicalAnchor = !recallsPast && (timedReminder || todoRequest);
  }
  const recent = [...new Set([...(situation.recentEvidenceIds ?? []), ...(situation.recentlyMentionedEvidenceIds ?? [])])];
  const queryText = situation.queryText ?? (scopedByAliases && !aliasMiss ? undefined : userText);
  const topicQueryText = queryText === undefined && recent.length > 0 && !situation.explicitRecall ? userText : undefined;
  const scopedTopic = aliasMiss ? undefined : topic;
  const selection = { ...situation, explicitRecall: recallCue, queryText, topicQueryText, recentEvidenceIds: recent,
    maxItems: situation.explicitRecall || situation.maxItems === 0 ? situation.maxItems : 12 };
  // Open statements without a conversation anchor need lexical support for spontaneous sharing.
  needsLexicalAnchor ||= scopedTopic === undefined &&
    !situation.explicitRecall && situation.refersToPreviousTopic === false && situation.queryText === undefined &&
    (/^(?:你|您)?(?:还)?(?:记得|有印象|想得起来)[吗么呢?？！!.。]*$/u.test(text) || !/\?|(?:吗|呢|么)[。.!！]*$|什么|怎么|如何|哪[个些次里]|何时|回忆|回想|讲讲|说说|告诉我|想知道|\b(?:what|which|when|where|who|why|how|recall|remind me|tell me)\b/u.test(text));
  const prepared = port.prepareSemanticReply && !needsLexicalAnchor
    ? await port.prepareSemanticReply(scopedTopic, selection, userText, situation.audienceId)
    : port.prepareReply(scopedTopic, selection, 'conversation');
  if (prepared.status !== 'prepared') {
    return empty(aliasMiss || needsLexicalAnchor || prepared.reason === 'recently-mentioned' ? 'not-needed' : prepared.status);
  }
  const reviewed = port.useForReply(prepared.ticket, situation.audienceId);
  if (reviewed.status !== 'supported') return empty('recheck-unavailable');
  const privateContext = /^group[:-]/u.test(situation.audienceId) && ownerObservation(queryText ?? userText).privacy !== 'public-safe';
  const candidates = reviewed.experiences
    .filter(row => situation.initiative === undefined || !/^group[:-]/u.test(situation.audienceId) ||
      (!privateContext && row.disclosable !== false))
    .map(({ episodeId, revision, topic, phase, summary, evidenceId, originContext, disclosable, concepts, associationRefs }) =>
      ({ episodeId, revision, topic, phase, summary, evidenceId, concepts, ...(originContext && { originContext }),
        ...(associationRefs && { associationRefs }),
        ...((privateContext || disclosable === false) && { disclosable: false as const }) }));
  const shareable = candidates.filter(row => row.disclosable !== false);
  const internal = candidates.filter(row => row.disclosable === false && !recent.includes(row.evidenceId));
  let selected = [...shareable, ...internal];
  let feedback: ReplyFeedback | undefined;
  if (!situation.explicitRecall && shareable.length) {
    const output = await decide({ kind: 'share', userText: queryText ?? userText, experiences: shareable,
      recentlyMentionedEvidenceIds: recent }, { sessionId, signal });
    if (output === undefined) return empty('model-unavailable');
    if (typeof output !== 'object' || output === null || !('decision' in output)) return empty('invalid-decision');
    if (output.decision === 'skip') {
      selected = internal;
      feedback = 'skip';
    }
    else {
      if (output.decision !== 'share') return empty('invalid-decision');
      const ids = selectedEvidence({
        selectedIds: 'selectedIds' in output ? output.selectedIds : undefined,
        evidenceId: 'evidenceId' in output ? output.evidenceId : undefined,
      }, shareable.map(row => row.evidenceId));
      if (!ids) return empty('invalid-decision');
      selected = ids.slice(0, situation.maxItems ?? 3).map(id => shareable.find(row => row.evidenceId === id)!);
      feedback = { kind: 'share', selectedIds: selected.map(row => row.evidenceId) };
      selected.push(...internal);
    }
  }
  if (signal?.aborted) return empty(feedback === 'skip' ? 'model-skipped' : 'recheck-unavailable');
  const adopted = selected.slice(0, Math.min(3, situation.maxItems ?? 3));
  if (situation.explicitRecall) feedback = { kind: 'explicit-recall', selectedIds: adopted.map(row => row.evidenceId) };
  const current = port.useForReply(prepared.ticket, situation.audienceId, feedback);
  if (feedback === 'skip' && !internal.length) return empty('model-skipped');
  if (current.status !== 'supported') return empty('recheck-unavailable');
  const experiences = adopted.filter(row => current.experiences.some(item =>
    item.episodeId === row.episodeId && item.revision === row.revision && item.evidenceId === row.evidenceId &&
    (item.disclosable !== false || row.disclosable === false)))
    .map(({ concepts: _hints, ...experience }) => experience);
  if (recallCue && !situation.explicitRecall) {
    const internalIds = experiences.filter(row => row.disclosable === false).map(row => row.evidenceId);
    if (internalIds.length) port.useForReply(prepared.ticket, situation.audienceId, { kind: 'explicit-recall', selectedIds: internalIds });
  }
  return experiences.length ? { status: 'added' as const, experiences, ticket: prepared.ticket, initiative: undefined } : empty('recheck-unavailable');
}
