#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createContinuousMemory, type EvidenceInput, type Reflection, type ReplyExperience } from './index.js';
import type { AudienceOffers, Initiative } from './memory.js';
import { classifyUtterance, ownerObservation, replyAtmosphere } from './model.js';

const serverName = 'yudachi-continuous-memory';
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const idPattern = '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$';
const id = { type: 'string', pattern: idPattern } as const;
const audience = { ...id, description: 'Optional assertion matching the audience configured for this server.' };
const currentText = { type: 'string', minLength: 1, maxLength: 2000, description: 'Only the current user message.' } as const;
const phases = ['planned', 'occurred', 'completed'] as const;
const privacyLevels = ['public-safe', 'private-locked', 'confidential'] as const;
type Privacy = typeof privacyLevels[number];

type Field = { type: 'string'; minLength?: number; maxLength?: number; pattern?: string; enum?: readonly string[]; description?: string }
  | { type: 'object'; properties: Record<string, Field>; required: readonly string[]; additionalProperties: false };
const schema = (properties: Record<string, Field>, required: readonly string[] = []): Field =>
  ({ type: 'object', additionalProperties: false, properties, required });
const previousTurn = schema({ id, replyText: { ...currentText, description: 'The reply actually delivered for the previous turnId.' } },
  ['id', 'replyText']);
const tools = {
  memory_recall: {
    description: 'For cross-turn references or recall questions (such as “我刚才说的…”, “之前提过的…”, “那个代号是什么”, or “还记得吗”), ' +
      'you must call memory_recall with mode "reactive" before answering. Do not say you do not know based only on the current conversation window. ' +
      'With mode "proactive", offer one timely memory cue for an ongoing conversation.',
    inputSchema: schema({ text: currentText, mode: { type: 'string', enum: ['reactive', 'proactive'] }, audienceId: audience,
      previousTurn }, ['text', 'mode']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  memory_record: {
    description: 'Proactively record one concise experience, explicit preference, to-do plan, or completed deliverable. ' +
      'Call this when the user shares a personal daily experience (such as a meal, trip, or sleep routine), states a clear preference, ' +
      'sets a to-do (use phase "planned"), or an important work deliverable is completed. Do not wait for the user to ask you to remember it. ' +
      'Returns the episode and evidence identifiers.',
    inputSchema: schema({
      summary: { type: 'string', minLength: 1, maxLength: 200, description: 'A short client attestation of what was reported or planned.' },
      phase: { type: 'string', enum: phases }, topic: id, audienceId: audience,
      privacy: { type: 'string', enum: privacyLevels, description: 'Minimum privacy for this record.' },
      targetAt: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}T.*(?:Z|[+-][0-9]{2}:[0-9]{2})$', maxLength: 35,
        description: 'Optional ISO 8601 date and time with a zone for a planned event.' },
      replacesEvidenceId: { ...id, description: 'Current evidence ID to revise when the same event changes state.' },
    }, ['summary', 'phase', 'topic', 'privacy']),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  memory_followups: {
    description: 'Take one due follow-up clue and reserve it for this plan revision and audience.',
    inputSchema: schema({ audienceId: audience, previousTurn, text: { ...currentText,
      description: 'Text of the current conversation. Omit during an idle opening.' } }),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  memory_status: {
    description: 'Return scoped memory counts, audience familiarity, and cooldown information.',
    inputSchema: schema({ audienceId: audience }),
    annotations: { readOnlyHint: true },
  },
  memory_erase: {
    description: 'Permanently erase one evidence record and invalidate memories that depend on it.',
    inputSchema: schema({ evidenceId: id, audienceId: audience }, ['evidenceId']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
} as const;

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function inputError(value: unknown, spec: Field, path: string): string | undefined {
  if (spec.type === 'string') {
    return typeof value !== 'string' || (spec.minLength !== undefined && value.trim().length < spec.minLength) ||
      (spec.maxLength !== undefined && value.length > spec.maxLength) ||
      (spec.pattern !== undefined && !new RegExp(spec.pattern, 'u').test(value)) ||
      (spec.enum !== undefined && !spec.enum.includes(value)) ? 'Invalid ' + path : undefined;
  }
  if (!object(value)) return 'Invalid ' + path;
  for (const name of spec.required) if (!Object.hasOwn(value, name)) return 'Missing ' + path + '.' + name;
  for (const [name, field] of Object.entries(value)) {
    if (!Object.hasOwn(spec.properties, name)) return 'Unexpected field in ' + path;
    const error = inputError(field, spec.properties[name], path + '.' + name);
    if (error) return error;
  }
}

type ToolArguments = {
  audienceId?: string; text?: string; mode?: 'reactive' | 'proactive';
  summary?: string; phase?: typeof phases[number]; topic?: string; privacy?: Privacy; targetAt?: string;
  replacesEvidenceId?: string; evidenceId?: string; previousTurn?: { id: string; replyText: string };
};

const help = [
  'Usage: yudachi-memory-mcp [options]',
  '',
  'Start the continuous memory server over MCP stdio.',
  '  --storage <dir>               Dedicated MCP store (env: YUDACHI_MEMORY_STORAGE)',
  '  --audience <id>               Audience scope (default: desktop-owner)',
  '  --agent-id <id>               Logical agent (default: yudachi)',
  '  --owner-id <id>               Logical owner (default: local-owner)',
  '  --embedding-url <url|off>     OpenAI-compatible endpoint (env: YUDACHI_MEMORY_EMBEDDING_URL)',
  '  --embedding-model <id>        Model (env: YUDACHI_MEMORY_EMBEDDING_MODEL)',
  '  --allow-remote-embeddings     Allow an explicit remote HTTPS endpoint',
  '  --help                        Show this help without opening a store',
].join('\n');

function readOptions(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: {
    storage: { type: 'string' }, 'embedding-url': { type: 'string' }, audience: { type: 'string' },
    'agent-id': { type: 'string' }, 'owner-id': { type: 'string' },
    'embedding-model': { type: 'string' }, 'allow-remote-embeddings': { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) return;
  const storage = resolve(values.storage ?? process.env.YUDACHI_MEMORY_STORAGE ?? '.yudachi-mcp-memory');
  const audienceId = values.audience ?? 'desktop-owner';
  const agentId = values['agent-id'] ?? 'yudachi';
  const ownerId = values['owner-id'] ?? 'local-owner';
  const embedding = values['embedding-url'] ?? process.env.YUDACHI_MEMORY_EMBEDDING_URL ?? 'http://127.0.0.1:1234/v1/embeddings';
  if (![agentId, ownerId, audienceId].every(value => new RegExp(idPattern, 'u').test(value)) || agentId === ownerId)
    throw Error('Invalid logical agent, owner, or audience identifier');
  const endpoint = embedding === 'off' ? undefined : new URL(embedding);
  const remote = endpoint && !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
  if (endpoint && (endpoint.username || endpoint.password || !['http:', 'https:'].includes(endpoint.protocol) ||
      (remote && (endpoint.protocol !== 'https:' || !values['allow-remote-embeddings']))))
    throw Error('Use a loopback HTTP endpoint, off, or explicitly allow a remote HTTPS endpoint');
  const embeddingModel = values['embedding-model'] ?? process.env.YUDACHI_MEMORY_EMBEDDING_MODEL ?? 'bge-small-zh-v1.5';
  const embeddingKey = remote ? process.env.YUDACHI_MEMORY_EMBEDDING_API_KEY : undefined;
  return { storage, audienceId, agentId, ownerId, endpoint, embeddingModel, embeddingKey };
}

const writerClaimName = /^\.mcp-writer\.(\d+)\.[\da-f-]{36}\.tmp$/u;

function writerAlive(pid: unknown) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code !== 'EPERM') throw error;
  }
  return true;
}

/** One stdio process owns writes to a dedicated MCP store. */
function openStorage(storage: string, agentId: string, ownerId: string) {
  let parent = storage;
  while (!existsSync(parent)) parent = dirname(parent);
  const isHostDirectory = (path: string) => /(?:^|[\\/])(?:dsh-home|\.yudachi-dev-data)(?:[\\/]|$)/iu.test(path);
  if (isHostDirectory(storage) || isHostDirectory(realpathSync(parent))) throw Error('Use a separate MCP memory directory');
  mkdirSync(storage, { recursive: true });
  const marker = join(storage, 'memory.mcp.v1.json');
  const lock = join(storage, '.mcp-writer.lock');
  if (!existsSync(marker) && readdirSync(storage).some(file => file !== '.mcp-writer.lock' && !writerClaimName.test(file)))
    throw Error('Use an empty directory or an existing MCP memory directory');
  const claimName = '.mcp-writer.' + process.pid + '.' + randomUUID() + '.tmp';
  const claim = join(storage, claimName);
  writeFileSync(claim, JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + '\n', { flag: 'wx', flush: true });
  try {
    // Serialize recovery with other startups, including those that find the lock absent.
    for (const file of readdirSync(storage)) {
      const match = writerClaimName.exec(file);
      if (!match || file === claimName) continue;
      if (writerAlive(Number(match[1]))) throw Error('Another MCP writer is starting');
      rmSync(join(storage, file), { force: true });
    }
    // Publish the complete PID atomically so a competing startup never sees an empty new lock.
    try { linkSync(claim, lock); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let holder: unknown;
      try { holder = JSON.parse(readFileSync(lock, 'utf8')); }
      catch (error) {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (object(holder) && writerAlive(holder.pid)) throw Error('MCP storage already has a live writer');
      rmSync(lock, { force: true });
      linkSync(claim, lock);
    }
  } finally {
    rmSync(claim, { force: true });
  }
  const unlock = () => rmSync(lock, { force: true });
  try {
    if (existsSync(marker)) {
      const existing: unknown = JSON.parse(readFileSync(marker, 'utf8'));
      if (!object(existing) || existing.version !== 1 || existing.agentId !== agentId || existing.ownerId !== ownerId)
        throw Error('MCP storage identity mismatch');
    } else {
      writeFileSync(marker, JSON.stringify({ version: 1, agentId, ownerId }) + '\n', { flag: 'wx' });
    }
    return unlock;
  } catch (error) {
    unlock();
    throw error;
  }
}

type CliOptions = NonNullable<ReturnType<typeof readOptions>>;
type Exchange = { id: string; text: string; clue?: { mode: Initiative; reference: ReplyExperience } };
type TransportState = { exchange?: Exchange; audienceOffers: AudienceOffers };

function createToolHandler({ storage, audienceId, agentId, ownerId, endpoint, embeddingModel, embeddingKey }: CliOptions, state: TransportState) {
  const scope = createHash('sha256').update(audienceId).digest('hex');
  const policyId = 'mcp-source-' + scope, sessionId = 'mcp-session-' + scope;
  const ownerAudience = audienceId === 'desktop-owner' || audienceId === 'mcp-default';
  const grant = { id: policyId, version: 1, issuer: ownerId, agentId, sourcePolicyId: policyId, sourcePolicyEpoch: 1,
    principalId: ownerId, evidenceTypes: ['observed'] as const, revoked: false };
  const now = Date.now;
  const memory = createContinuousMemory({
    agentId, ownerId, now, storageDirectory: pathToFileURL(storage + sep),
    currentGrant: (_sessionId, evidence) => evidence.policyId === policyId && evidence.policyEpoch === 1 ? grant : undefined,
    async decide(request) {
      if (request.kind !== 'candidate') return { decision: 'skip' };
      const { evidenceId, summary } = request.candidate;
      const decision = classifyUtterance(summary.replace(/^MCP 客户端记录：/u, '')) === 'chatter-noise' ? 'ignore' : 'retain';
      return { decision, evidenceId };
    },
    embedPublicOnly: true,
    audienceOffers: state.audienceOffers,
    ...(endpoint && { embedderTimeoutMs: 2000, embedder: Object.assign(async (input: string) => {
      if (ownerObservation(input).privacy !== 'public-safe') return undefined;
      const response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1800),
        headers: { 'Content-Type': 'application/json', ...(embeddingKey && { Authorization: 'Bearer ' + embeddingKey }) },
        body: JSON.stringify({ model: embeddingModel, input }) });
      if (!response.ok) return undefined;
      const payload = await response.json() as { data?: { embedding?: number[] }[] };
      return payload.data?.[0]?.embedding;
    }, { modelId: embeddingModel + ':' + createHash('sha256').update(endpoint.href).digest('hex') }) }),
  });
  if (memory.bindSession({ agentId, binding: { sessionId, platform: 'mcp', channelId: audienceId,
    platformAccountId: 'mcp-local', principalId: ownerId, audienceId, allowedEvidence: ['observed', 'reported'] } }) !== 'accepted' ||
    memory.replacePolicy({ id: policyId, epoch: 1, grants: [
      ...(['save', 'evaluate'] as const).map(operation => ({ sessionId, operation, purpose: 'capture' as const })),
      ...(['retrieve', 'use', 'disclose', 'cite'] as const).map(operation => ({ sessionId, operation, purpose: 'reply' as const })),
    ] }) !== 'accepted') throw Error('MCP audience authority unavailable');
  const port = memory.session(sessionId);
  let fallback: { terms: string[]; since: number } | undefined;
  memory.guardSourcePolicy(policyId, epoch => epoch === 1, (_epoch, evidenceId) => {
    if (!fallback) return true;
    const source = port.revisionSource(evidenceId);
    if (!source || source.observedAt < fallback.since || source.attestation.privacy === 'confidential') return false;
    const summary = source.attestation.summary.replace(/^MCP 客户端记录：/u, '');
    if (ownerObservation(summary).privacy === 'confidential') return false;
    const normalized = summary.normalize('NFKC').toLowerCase();
    const words: readonly string[] = normalized.match(/[a-z0-9]+(?:[_.:-][a-z0-9]+)*/gu) ?? [];
    return fallback.terms.some(term => term === source.attestation.topic.toLowerCase() ||
      (/\p{Script=Han}/u.test(term) ? normalized.includes(term) : words.includes(term)));
  });
  const currentExchange = (text: string) => {
    const exchange = state.exchange ??= { id: randomUUID(), text };
    if (!exchange.text && text) exchange.text = text;
    return exchange;
  };
  const denied = (message: string) => ({ error: message });

  const call = async (name: keyof typeof tools, args: ToolArguments): Promise<Record<string, unknown>> => {
    if (args.audienceId !== undefined && args.audienceId !== audienceId) return denied('Audience does not match this server');
    if (args.previousTurn) {
      const exchange = state.exchange;
      if (exchange?.id !== args.previousTurn.id) return denied('Use the current turnId for feedback once');
      port.observeAudienceTurn(exchange.text, args.previousTurn.replyText,
        exchange.clue && { ...exchange.clue, spoken: args.previousTurn.replyText });
      state.exchange = undefined;
    }
    switch (name) {
      case 'memory_recall': {
        const turn = currentExchange(args.text!);
        const proactive = args.mode === 'proactive';
        const text = proactive ? turn.text : args.text!;
        if (proactive && turn.clue) return { status: 'not-needed', turnId: turn.id, experiences: [], ownerFacts: [], reflections: [] };
        const selected = await port.assembleReplyContext(text, { intent: 'experience', audienceId, queryText: text,
          ...(proactive ? { initiative: 'conversation', initiativeOnly: true } :
            { initiative: 'off', explicitRecall: true, maxItems: 3, maxTokenBudget: 360 }) });
        const experiences = selected.experiences.filter(row => row.disclosable !== false);
        if (!proactive && selected.status === 'insufficient-evidence') {
          const tokens = text.normalize('NFKC').toLowerCase()
            .replace(/(?:我|你|我们)?(?:刚才|刚刚|前面|先前|之前|上次|以前)(?:(?:说|提|讲|聊)(?:过|到)?的?)?|今天|昨天|现在|那个|这个|那条|这条|那件|这件|请问|你知道|你记得|我平时|平时|最爱|还记得|记不记得|是什么|有什么|怎么样|如何|什么/gu, ' ')
            .match(/[\p{Script=Han}]{2,}|[a-z0-9]+(?:[_.:-][a-z0-9]+)*/gu) ?? [];
          const terms = [...new Set(tokens.flatMap(token => {
            if (token.length < 3 || !/^\p{Script=Han}+$/u.test(token)) return [token];
            const characters = [...token];
            return [token, ...characters.slice(0, -1).map((character, index) => character + characters[index + 1])];
          }).filter(term => !/^[我你他她它们这那的了着过就也还都又很是有在吗呢吧啊么呀哦嘛个和与及或而并但之其所]+$/u.test(term)))];
          if (terms.length) {
            fallback = { terms, since: now() - 7 * 86_400_000 };
            try {
              const result = port.queryFacts({ purpose: 'reply' }, { queryText: terms.join(' '),
                minScore: 0, maxItems: 2, maxTokenBudget: 360 });
              if (result.status === 'supported') for (const row of result.experiences) {
                if (row.disclosable === false) continue;
                const { episodeId, revision, topic, phase, summary, evidenceId, originContext } = row;
                experiences.push({ episodeId, revision, topic, phase, summary, evidenceId, ...(originContext && { originContext }) });
              }
            } finally {
              fallback = undefined;
            }
          }
        }
        if (selected.initiative && experiences[0]) turn.clue = { mode: selected.initiative, reference: experiences[0] };
        const ownerFacts = !proactive && ownerAudience ? port.queryOwnerFacts({ text }).filter(row => row.disclosable !== false) : [];
        const reflections: Reflection[] = proactive ? [] : port.reflectionsForReply(text, audienceId, selected.experiences.filter(row => row.disclosable !== false).map(row => row.evidenceId))
          .filter(row => row.disclosable !== false);
        return { status: experiences.length || ownerFacts.length || reflections.length ? 'added' : selected.status,
          turnId: turn.id, ...(selected.initiative && { initiative: selected.initiative }), experiences, ownerFacts, reflections };
      }
      case 'memory_record': {
        const previous = args.replacesEvidenceId === undefined ? undefined : port.revisionSource(args.replacesEvidenceId);
        if (args.replacesEvidenceId && (!previous || previous.attestation.kind !== 'self')) return denied('Current evidence unavailable for this audience');
        const target = args.targetAt === undefined ? undefined : Date.parse(args.targetAt);
        if (target !== undefined && (!Number.isSafeInteger(target) || target < 0 || args.phase !== 'planned'))
          return denied('targetAt requires a valid zoned date and a planned phase');
        const summary = args.summary!.trim();
        const priorPrivacy = previous?.attestation.privacy;
        const privacy = privacyLevels[Math.max(privacyLevels.indexOf(args.privacy!), privacyLevels.indexOf(ownerObservation(summary).privacy),
          privacyLevels.indexOf(priorPrivacy === 'source-local' ? 'private-locked' : priorPrivacy ?? 'public-safe'))];
        if (!ownerAudience && privacy !== 'public-safe') return denied('This audience can record public-safe experiences only');
        const episodeId = previous?.attestation.episodeId ?? 'mcp-event-' + randomUUID();
        const evidenceId = 'mcp-evidence-' + randomUUID();
        const revision = (previous?.attestation.revision ?? 0) + 1;
        const observedAt = now();
        const evidence: EvidenceInput = { id: evidenceId, policyId, policyEpoch: 1, type: 'observed',
          sourceRef: 'mcp:client-attestation:' + evidenceId, occurredAt: null, observedAt,
          attestation: { episodeId, revision, kind: 'self', subjectId: agentId, topic: args.topic!, phase: args.phase!, privacy,
            summary: 'MCP 客户端记录：' + summary,
            ...(target !== undefined && { eventTargetAt: target }),
            ...(previous && { scene: { refs: [...(previous.attestation.scene?.refs ?? []), 'evidence:' + previous.id],
              status: args.phase === 'planned' ? 'planned' : args.phase === 'completed' ? 'completed' : 'observed' } }),
          } };
        const receipt = await memory.accept(sessionId, evidence, 'ordinary-self');
        if (receipt.fact !== 'accepted') return denied('Evidence could not be recorded');
        return { episodeId, evidenceId, revision, phase: args.phase, privacy, provenance: 'mcp-client-attestation', ...receipt };
      }
      case 'memory_followups': {
        const turn = currentExchange(args.text ?? '');
        const atmosphere = turn.text ? replyAtmosphere(turn.text) : 'greeting';
        if (turn.clue || atmosphere === 'work' || atmosphere === 'directive' || atmosphere === 'question')
          return { status: 'not-needed', turnId: turn.id, experiences: [] };
        const prepared = port.prepareFollowUp();
        if (prepared.status !== 'prepared') return { status: 'not-needed', turnId: turn.id, experiences: [] };
        const adopted = port.useForReply(prepared.ticket, audienceId, 'initiative');
        const row = adopted.status === 'supported' ? adopted.experiences[0] : undefined;
        if (!row || row.disclosable === false) return { status: 'not-needed', turnId: turn.id, experiences: [] };
        turn.clue = { mode: 'follow-up', reference: row };
        return { status: 'added', turnId: turn.id, initiative: 'follow-up', experiences: [row] };
      }
      case 'memory_status':
        return { audienceId, ...port.scopeStatus() };
      case 'memory_erase':
        return port.eraseOwnEvidence(args.evidenceId!) === 'accepted'
          ? { status: 'erased', evidenceId: args.evidenceId }
          : denied('Evidence unavailable for this audience');
    }
  };
  return { call, settleEmbeddings: memory.settleEmbeddings };
}

type RequestId = string | number | null;

/** Serve MCP messages over process stdio. Importing the module starts no service. */
export async function runMemoryMcp(argv: string[] = process.argv.slice(2)) {
  const options = readOptions(argv);
  if (!options) {
    process.stdout.write(help + '\n');
    return;
  }
  const stop = () => { process.stdin.destroy(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const state: TransportState = { audienceOffers: new Map() };
    const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const send = async (id: RequestId, payload: Record<string, unknown>) => {
      if (!process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n')) await once(process.stdout, 'drain');
    };
    const error = (id: RequestId, code: number, message: string) => send(id, { error: { code, message } });
    let protocol: string | undefined;
    let initialized = false;
    let toolsInWindow = 0, nextWindowAt = Date.now() + 60_000;
    for await (const line of reader) {
      let request: unknown;
      try { request = JSON.parse(line); }
      catch { await error(null, -32700, 'Parse error'); continue; }
      if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
          (request.id !== undefined && typeof request.id !== 'string' && typeof request.id !== 'number')) {
        await error(null, -32600, 'Invalid request');
        continue;
      }
      const { id: requestId, method } = request;
      if (requestId === undefined) {
        if (method === 'notifications/initialized' && protocol) initialized = true;
        continue;
      }
      const params = request.params;
      if (method === 'ping') { await send(requestId, { result: {} }); continue; }
      if (method === 'initialize') {
        if (protocol || !object(params) || typeof params.protocolVersion !== 'string' || !object(params.capabilities) ||
            !object(params.clientInfo) || typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string') {
          await error(requestId, -32602, 'Expected one initialize request with protocolVersion, capabilities and clientInfo');
          continue;
        }
        protocol = protocols.includes(params.protocolVersion) ? params.protocolVersion : protocols[0];
        await send(requestId, { result: { protocolVersion: protocol, capabilities: { tools: {} },
          serverInfo: { name: serverName, version: '0.3.1' } } });
        continue;
      }
      if (!initialized) { await error(requestId, -32002, 'Server not initialized'); continue; }
      if (method === 'tools/list') {
        if (params !== undefined && (!object(params) || params.cursor !== undefined)) {
          await error(requestId, -32602, 'Invalid tools/list parameters');
          continue;
        }
        await send(requestId, { result: { tools: Object.entries(tools).map(([name, tool]) => ({ name, ...tool })) } });
        continue;
      }
      if (method !== 'tools/call') { await error(requestId, -32601, 'Method not found'); continue; }
      if (!object(params) || typeof params.name !== 'string' || !Object.hasOwn(tools, params.name)) {
        await error(requestId, -32602, 'Unknown tool or invalid tools/call parameters');
        continue;
      }
      const name = params.name as keyof typeof tools;
      const args = params.arguments === undefined ? {} : params.arguments;
      const problem = inputError(args, tools[name].inputSchema, 'arguments');
      if (Date.now() >= nextWindowAt) { nextWindowAt = Date.now() + 60_000; toolsInWindow = 0; }
      let result: Record<string, unknown>;
      try {
        if (problem) {
          result = { error: problem };
        } else if (++toolsInWindow > 120) {
          result = { error: 'Tool rate limit reached; retry in one minute' };
        } else {
          // Codex can open separate transports for discovery and tool execution.
          // Reload the store under the lock for each call so transports share current state.
          const unlock = openStorage(options.storage, options.agentId, options.ownerId);
          process.once('exit', unlock);
          try {
            const handler = createToolHandler(options, state);
            result = await handler.call(name, args as ToolArguments).finally(handler.settleEmbeddings);
          } finally {
            process.off('exit', unlock);
            unlock();
          }
        }
      } catch {
        process.stderr.write('[memory-mcp] Tool failed: ' + name + '\n');
        await error(requestId, -32603, 'Memory operation failed');
        continue;
      }
      await send(requestId, { result: {
        content: [{ type: 'text', text: JSON.stringify(result) }], ...('error' in result && { isError: true }),
        ...(protocol! >= '2025-06-18' && { structuredContent: result }),
      } });
    }
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await runMemoryMcp().catch(() => {
    process.stderr.write('[memory-mcp] Startup or transport failed. Check the storage directory, writer lock and startup options.\n');
    process.exitCode = 1;
  });
}
