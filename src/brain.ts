import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { audienceProfile, currentSource, isOpenPlan, isOwnerAudience, sharedExperienceAudience, type AudienceLedger } from './audience.js';
import type { StoredMemory } from './memory.js';

const DAY_MS = 86_400_000;

interface StoredHead {
  evidenceId?: string;
  retention?: string;
  recordedAt?: number;
  metaTest?: boolean;
  policyId?: string;
  conceptGraph?: { concepts?: string[]; relations?: [string, string, string][] };
  retentionMeta?: { memoryState?: string; stabilityDays?: number; lastActivatedAt?: number };
  attestation?: {
    kind?: string;
    privacy?: string;
    summary?: string;
    scene?: unknown;
  };
}

interface StoredReflection {
  id: string;
  concept?: string;
  summary: string;
  conditions?: string[];
  counterexamples?: string[];
  derivedFrom?: Array<{ episodeId: string }>;
  privacy?: string;
}

function readJsonSafe<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function retrievability(meta: StoredHead['retentionMeta'], at: number) {
  const last = meta?.lastActivatedAt ?? at;
  const stab = Math.max(0.5, meta?.stabilityDays ?? 2.61);
  return (1 + (19 / 81) * Math.max(0, at - last) / (DAY_MS * stab)) ** -0.5;
}

function daysToDormant(head: StoredHead, at: number) {
  const meta = head.retentionMeta;
  if (!meta) return null;
  if (meta.memoryState === 'dormant' || meta.memoryState === 'archived') return 0;
  const shortTerm = head.retention === 'ignore' || head.retention === 'defer';
  const threshold = shortTerm ? 0.85 : 0.30;
  const stab = Math.max(0.5, meta.stabilityDays ?? 2.61);
  const totalDays = stab * (81 / 19) * (threshold ** -2 - 1);
  const elapsedDays = Math.max(0, (at - (meta.lastActivatedAt ?? at)) / DAY_MS);
  return Math.max(0, Number((totalDays - elapsedDays).toFixed(1)));
}

function channelGroup(id: string, head: StoredHead) {
  if (head.attestation?.kind === 'owner-fact' || head.policyId === 'v1-owner-facts') return 'owner-fact';
  if (id.startsWith('desktop-')) return 'desktop';
  if (head.policyId === 'qq-owner-private' || id.startsWith('private-')) return 'qq-private';
  return 'qq-group';
}

function cosine(a: number[], b: number[]) {
  if (a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

function extractKeywords(text: string, concepts: readonly string[] = []) {
  const set = new Set(concepts.map(c => c.trim()).filter(c => c.length >= 2));
  const clean = text.replace(/\[私人参考\]|\[保密\]|在主人\s*(?:Desktop|QQ\s*私聊|获准\s*QQ\s*群)[^：:]*[：:]/gu, '');
  for (const m of clean.match(/[\p{Script=Han}]{2,6}|[A-Za-z0-9_-]{3,}/gu) ?? []) {
    if (!/^(?:什么|怎么|如何|可以|这个|那个|还是|已经|今天|昨天|现在|刚刚|一下|自己|真的|没有|知道|觉得|因为|所以|但是|不过|如果|就是|这样|那么|主人|夕立|夕立酱|回复|提到|说道|看到|问了)$/u.test(m)) {
      set.add(m.toLowerCase());
    }
  }
  return set;
}

export function buildBrainSnapshot(storageDir: string, now = Date.now()) {
  const mem = readJsonSafe<Partial<StoredMemory>>(join(storageDir, 'memory.v2.json'), {});
  const ledger = readJsonSafe<AudienceLedger | null>(join(storageDir, 'memory.audiences.v1.json'), null);
  const signals = new Map(ledger?.version === 1 && ledger.agentId === mem.agentId && ledger.ownerId === mem.ownerId
    ? ledger.entries : []);
  const counts = new Map<string, number>();
  const versions = new Map(mem.policyVersions);
  const evidence = new Map(mem.sources?.map(record => [record.input.id, record]));
  for (const [, head] of mem.heads ?? []) if ('attestation' in head) {
    const audience = sharedExperienceAudience(head, evidence.get(head.evidenceId), versions, now);
    if (audience !== undefined) counts.set(audience, (counts.get(audience) ?? 0) + 1);
  }
  const owners = new Set([...evidence.values()].filter(record => mem.ownerId && isOwnerAudience(record.origin, mem.ownerId))
    .map(record => record.origin.audienceId));
  const audiences = [...new Set([...signals.keys(), ...counts.keys(), ...owners])].sort()
    .map(audienceId => ({ audienceId, ...audienceProfile(signals.get(audienceId), counts.get(audienceId) ?? 0, now, owners.has(audienceId)) }));
  const cadenceByAudience = new Map(audiences.map(audience => [audience.audienceId, audience.cooldownMs]));
  const reflectionsDoc = readJsonSafe<{ cards?: StoredReflection[] }>(join(storageDir, 'memory.reflections.v1.json'), { cards: [] });
  const vectorsDoc = readJsonSafe<{ entries?: [string, number, string, number[]][] }>(join(storageDir, 'memory.vectors.v1.json'), { entries: [] });

  const vectorMap = new Map<string, number[]>();
  for (const entry of vectorsDoc.entries ?? []) {
    const [id, , , fact] = entry;
    if (Array.isArray(fact) && fact.length) vectorMap.set(id, fact);
  }

  type Node = {
    id: string; evidenceId?: string; kind: 'episode' | 'owner-fact' | 'reflection';
    group: string; ring: 'sphere' | 'saturn'; label: string; summary: string;
    privacy: string; retention: string; memoryState: string;
    stabilityDays: number; retrievabilityPct: number; daysToDormant: number | null;
    recordedAt: number; metaTest: boolean; concepts: string[]; relations: [string, string, string][];
    conditions?: string[]; counterexamples?: string[]; derivedFrom?: string[];
    followUpPending?: boolean; initiativeOffers?: number; proactiveShareCount?: number;
    coolingDown?: boolean; cooldownUntil?: number | null;
  };

  const nodes: Node[] = [];
  const nodeById = new Map<string, Node>();
  const keywordsById = new Map<string, Set<string>>();

  for (const [id, head] of mem.heads ?? []) {
    if (!head || !('attestation' in head)) continue;
    const att = head.attestation;
    const privacy = att.privacy ?? 'public-safe';
    const isConf = privacy === 'confidential';
    const group = channelGroup(id, head);
    const meta = head.retentionMeta;
    const memoryState = meta?.memoryState ?? 'active';
    const concepts = isConf ? [] : (head.conceptGraph?.concepts ?? []);
    const relations = isConf ? [] : (head.conceptGraph?.relations ?? []);
    const rawSummary = att.summary ?? '';
    const summary = isConf ? '[绝对保密记忆：原文已物理脱敏隐去]' : rawSummary;
    const labelText = summary.replace(/^\[私人参考\]|^在主人[^：:]*[：:]\s*/u, '').slice(0, 26);

    const source = currentSource(head, evidence.get(head.evidenceId), versions, now);
    const initiative = !isConf && source ? head.initiative ?? [] : [];
    let cooldownUntil = 0;
    for (const [audienceId, entry] of initiative) {
      const started = entry.proactiveAt ?? (entry.proactiveCount === undefined ? entry.at : undefined);
      if (started === undefined) continue;
      const owner = owners.has(audienceId);
      const duration = cadenceByAudience.get(audienceId) ?? audienceProfile(undefined, 0, now, owner).cooldownMs;
      cooldownUntil = Math.max(cooldownUntil, started + duration);
    }
    const node: Node = {
      id, evidenceId: head.evidenceId,
      kind: att.kind === 'owner-fact' ? 'owner-fact' : 'episode',
      group, ring: group === 'owner-fact' ? 'saturn' : 'sphere',
      label: labelText + (summary.length > 26 ? '…' : ''),
      summary, privacy, retention: head.retention ?? 'assessing', memoryState,
      stabilityDays: Number((meta?.stabilityDays ?? 2.61).toFixed(2)),
      retrievabilityPct: Number((retrievability(meta, now) * 100).toFixed(1)),
      daysToDormant: daysToDormant(head, now),
      recordedAt: 'recordedAt' in head && typeof head.recordedAt === 'number' ? head.recordedAt : now,
      metaTest: Boolean(head.metaTest),
      followUpPending: !isConf && Boolean(source) && att.kind === 'self' && isOpenPlan(att),
      initiativeOffers: initiative.reduce((count, [, entry]) => count + entry.count, 0),
      proactiveShareCount: initiative.reduce((count, [, entry]) => count + (entry.proactiveCount ?? 0), 0),
      coolingDown: cooldownUntil > now, cooldownUntil: cooldownUntil > now ? cooldownUntil : null,
      concepts, relations,
    };
    nodes.push(node);
    nodeById.set(id, node);
    keywordsById.set(id, isConf ? new Set() : extractKeywords(rawSummary, concepts));
  }

  for (const card of reflectionsDoc.cards ?? []) {
    const isConf = card.privacy === 'confidential';
    const summary = isConf ? '[保密反思：内容已隐去]' : card.summary;
    const node: Node = {
      id: card.id, kind: 'reflection', group: 'reflection', ring: 'saturn',
      label: '反思：' + summary.slice(0, 22) + (summary.length > 22 ? '…' : ''),
      summary, conditions: isConf ? [] : (card.conditions ?? []),
      counterexamples: isConf ? [] : (card.counterexamples ?? []),
      derivedFrom: (card.derivedFrom ?? []).map(d => d.episodeId),
      privacy: card.privacy ?? 'public-safe', retention: 'retain', memoryState: 'active',
      stabilityDays: 30, retrievabilityPct: 100, daysToDormant: null,
      recordedAt: now, metaTest: false, concepts: card.concept ? [card.concept] : [], relations: [],
    };
    nodes.push(node);
    nodeById.set(card.id, node);
    keywordsById.set(card.id, isConf ? new Set() : extractKeywords(summary, node.concepts));
  }

  const edgeMap = new Map<string, { source: string; target: string; type: string; weight: number; why: string }>();
  const addEdge = (source: string, target: string, type: string, weight: number, why: string) => {
    if (source === target || !nodeById.has(source) || !nodeById.has(target)) return;
    const [a, b] = source < target ? [source, target] : [target, source];
    const key = `${a}|${b}|${type}`;
    if (!edgeMap.has(key)) edgeMap.set(key, { source: a, target: b, type, weight, why });
  };

  for (const n of nodes) {
    if (n.kind === 'reflection') {
      for (const srcId of n.derivedFrom ?? []) {
        addEdge(n.id, srcId, 'reflection', 1.0, `反思经验提炼来源（概念：${n.concepts[0] ?? '综合'}）`);
      }
    }
  }

  const conceptOwners = new Map<string, string[]>();
  for (const n of nodes) {
    if (n.privacy === 'confidential') continue;
    for (const c of n.concepts) {
      const arr = conceptOwners.get(c) ?? [];
      arr.push(n.id);
      conceptOwners.set(c, arr);
    }
    for (const [s, , o] of n.relations) {
      for (const term of [s, o]) {
        const arr = conceptOwners.get(term) ?? [];
        if (!arr.includes(n.id)) arr.push(n.id);
        conceptOwners.set(term, arr);
      }
    }
  }
  for (const [concept, ids] of conceptOwners) {
    if (ids.length < 2 || ids.length > 25) continue;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) addEdge(ids[i], ids[j], 'concept', 0.9, `概念图谱关联：「${concept}」`);
    }
  }

  const eligibleIds = nodes.filter(n => n.privacy !== 'confidential').map(n => n.id);
  for (let i = 0; i < eligibleIds.length; i++) {
    const kwA = keywordsById.get(eligibleIds[i])!;
    if (kwA.size < 2) continue;
    let linked = 0;
    for (let j = i + 1; j < eligibleIds.length && linked < 6; j++) {
      const kwB = keywordsById.get(eligibleIds[j])!;
      const shared: string[] = [];
      for (const w of kwA) if (kwB.has(w)) shared.push(w);
      if (shared.length >= 2) {
        addEdge(eligibleIds[i], eligibleIds[j], 'keyword', 0.65, `共同关键词（${shared.slice(0, 4).join('、')}）`);
        linked++;
      }
    }
  }

  const vecIds = [...vectorMap.keys()].filter(id => nodeById.get(id)?.privacy !== 'confidential');
  for (let i = 0; i < vecIds.length; i++) {
    const vA = vectorMap.get(vecIds[i])!;
    const sims: { id: string; cos: number }[] = [];
    for (let j = 0; j < vecIds.length; j++) {
      if (i === j) continue;
      const c = cosine(vA, vectorMap.get(vecIds[j])!);
      if (c >= 0.72) sims.push({ id: vecIds[j], cos: c });
    }
    sims.sort((a, b) => b.cos - a.cos);
    for (const s of sims.slice(0, 2)) addEdge(vecIds[i], s.id, 'vector', 0.5, `语义向量近邻（cos=${s.cos.toFixed(2)}）`);
  }

  const degree = new Map(nodes.map(n => [n.id, 0]));
  for (const e of edgeMap.values()) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }
  const byGroup = new Map<string, Node[]>();
  for (const n of nodes) {
    const list = byGroup.get(n.group) ?? [];
    list.push(n);
    byGroup.set(n.group, list);
  }
  for (const [grp, list] of byGroup) {
    list.sort((a, b) => a.recordedAt - b.recordedAt);
    for (let i = 0; i < list.length - 1; i++) {
      const a = list[i], b = list[i + 1];
      if ((degree.get(a.id) ?? 0) === 0 || (degree.get(b.id) ?? 0) === 0) {
        addEdge(a.id, b.id, 'temporal', 0.3, `同渠道时间相邻（${grp}）`);
        degree.set(a.id, (degree.get(a.id) ?? 0) + 1);
        degree.set(b.id, (degree.get(b.id) ?? 0) + 1);
      }
    }
  }

  const edges = [...edgeMap.values()];
  const finalDeg = new Map(nodes.map(n => [n.id, 0]));
  for (const e of edges) {
    finalDeg.set(e.source, (finalDeg.get(e.source) ?? 0) + 1);
    finalDeg.set(e.target, (finalDeg.get(e.target) ?? 0) + 1);
  }
  const isolated = [...finalDeg.values()].filter(d => d === 0).length;

  return {
    stats: {
      generatedAt: new Date(now).toLocaleString('zh-CN'),
      totalNodes: nodes.length,
      totalEdges: edges.length,
      isolatedNodes: isolated,
      isolatedRatio: nodes.length ? Number(((isolated / nodes.length) * 100).toFixed(2)) : 0,
      byState: {
        active: nodes.filter(n => n.memoryState === 'active').length,
        dormant: nodes.filter(n => n.memoryState === 'dormant').length,
        archived: nodes.filter(n => n.memoryState === 'archived').length,
      },
      byGroup: {
        desktop: nodes.filter(n => n.group === 'desktop').length,
        'qq-private': nodes.filter(n => n.group === 'qq-private').length,
        'qq-group': nodes.filter(n => n.group === 'qq-group').length,
        'owner-fact': nodes.filter(n => n.group === 'owner-fact').length,
        reflection: nodes.filter(n => n.group === 'reflection').length,
      },
    },
    nodes,
    edges,
    audiences,
  };
}

export const BRAIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>夕立连续记忆 · 3D 记忆神经元</title>
<style>
  :root { --bg:#060913; --panel:rgba(12,18,34,0.9); --border:rgba(120,165,255,0.22); --text:#e6eefc; --muted:#8ca0c5; --accent:#6cb8ff; }
  * { box-sizing:border-box; margin:0; padding:0; }
  html, body { width:100%; height:100%; overflow:hidden; background:var(--bg); color:var(--text); font-family:"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; }
  canvas { display:block; width:100%; height:100%; cursor:grab; }
  canvas:active { cursor:grabbing; }
  .topbar { position:fixed; top:10px; left:10px; right:10px; z-index:10; display:flex; flex-wrap:wrap; gap:8px; align-items:center; justify-content:space-between; background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:9px 12px; backdrop-filter:blur(10px); }
  .title-block h1 { font-size:14px; font-weight:600; color:#fff; }
  .stats-line { font-size:11.5px; color:var(--muted); margin-top:2px; }
  .stats-line b { color:var(--text); }
  .controls { display:flex; flex-wrap:wrap; gap:5px; align-items:center; }
  .pill { border:1px solid var(--border); background:rgba(25,38,68,0.65); color:var(--text); padding:4px 9px; border-radius:999px; font-size:11.5px; cursor:pointer; }
  .pill:hover { border-color:var(--accent); }
  .pill.active { background:#2659b8; border-color:#82c4ff; color:#fff; font-weight:600; }
  .search { background:rgba(8,13,25,0.85); border:1px solid var(--border); color:var(--text); padding:4px 9px; border-radius:8px; font-size:11.5px; width:150px; outline:none; }
  .legend { position:fixed; left:10px; bottom:10px; z-index:10; background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:9px 11px; font-size:11.5px; color:var(--muted); display:flex; flex-direction:column; gap:4px; }
  .legend-row { display:flex; align-items:center; gap:7px; }
  .dot { width:8px; height:8px; border-radius:50%; display:inline-block; }
  .inspector { position:fixed; top:72px; right:10px; bottom:10px; width:355px; max-width:calc(100vw - 20px); z-index:10; background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:12px; overflow-y:auto; display:flex; flex-direction:column; gap:10px; transform:translateX(380px); transition:transform 0.2s ease; }
  .inspector.open { transform:translateX(0); }
  .inspector-head { display:flex; justify-content:space-between; align-items:center; gap:8px; }
  .close-btn, .erase-btn { border:1px solid var(--border); background:transparent; color:var(--muted); padding:3px 8px; border-radius:6px; cursor:pointer; font-size:12px; }
  .erase-btn { border-color:rgba(255,105,120,0.45); color:#ff9ca6; }
  .erase-btn:hover { background:rgba(180,40,60,0.45); color:#fff; }
  .badges { display:flex; flex-wrap:wrap; gap:5px; }
  .badge { font-size:11px; padding:2px 7px; border-radius:999px; background:rgba(40,60,105,0.7); border:1px solid rgba(130,180,255,0.25); }
  .badge.dormant { background:rgba(85,95,118,0.45); color:#b5c2d9; }
  .badge.retain { background:rgba(24,115,80,0.45); color:#9cf5cb; }
  .badge.private { background:rgba(125,45,140,0.45); color:#f1b8ff; }
  .badge.conf { background:rgba(155,35,50,0.55); color:#ffb3bc; }
  .badge.followup { background:rgba(245,180,45,0.28); border-color:rgba(255,210,90,0.55); color:#ffe082; }
  .badge.cooling { background:rgba(60,130,215,0.28); border-color:rgba(110,185,255,0.45); color:#a8d5ff; }
  .timeline-bar { position:fixed; bottom:10px; left:240px; right:375px; z-index:10; background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:7px 12px; display:flex; align-items:center; gap:9px; font-size:11.5px; color:var(--muted); backdrop-filter:blur(10px); }
  @media (max-width: 980px) { .timeline-bar { left:10px; right:10px; bottom:155px; } }
  .timeline-bar input[type=range] { flex:1; accent-color:#6cb8ff; cursor:pointer; }
  .audience-box { margin-top:6px; padding-top:6px; border-top:1px solid rgba(120,165,255,0.16); display:flex; flex-direction:column; gap:3px; max-height:110px; overflow-y:auto; }
  .aud-row { display:flex; justify-content:space-between; align-items:center; gap:8px; font-size:11px; }
  .tier { padding:1px 6px; border-radius:999px; font-size:10px; border:1px solid rgba(130,180,255,0.25); }
  .tier.confidant { background:rgba(66,245,155,0.18); color:#8ff7c1; border-color:rgba(66,245,155,0.45); }
  .tier.familiar { background:rgba(108,184,255,0.2); color:#9cd3ff; border-color:rgba(108,184,255,0.45); }
  .tier.acquaintance { background:rgba(255,190,90,0.16); color:#ffd280; }
  .tier.stranger { background:rgba(120,135,160,0.2); color:#b0bed6; }
  .summary-box { background:rgba(7,11,22,0.75); border:1px solid rgba(110,150,230,0.18); border-radius:8px; padding:9px; font-size:12.5px; line-height:1.5; white-space:pre-wrap; }
  .metrics-grid { display:grid; grid-template-columns:repeat(2,1fr); gap:6px; }
  .metric-card { background:rgba(18,28,52,0.65); border:1px solid rgba(110,150,230,0.15); border-radius:7px; padding:7px; }
  .metric-card .k { font-size:10.5px; color:var(--muted); }
  .metric-card .v { font-size:13px; font-weight:600; margin-top:2px; }
  .edge-list { display:flex; flex-direction:column; gap:6px; }
  .edge-item { background:rgba(16,24,46,0.72); border:1px solid rgba(110,150,230,0.18); border-radius:7px; padding:7px 9px; cursor:pointer; }
  .edge-item:hover { border-color:var(--accent); }
  .edge-why { font-size:11px; color:#7ec8ff; margin-bottom:2px; }
  .edge-target { font-size:11.5px; color:var(--text); }
  .tooltip { position:fixed; pointer-events:none; z-index:20; display:none; background:rgba(8,12,24,0.95); border:1px solid var(--accent); border-radius:8px; padding:7px 9px; max-width:270px; font-size:11.5px; line-height:1.4; }
</style>
</head>
<body>
<div class="topbar">
  <div class="title-block">
    <h1>夕立连续记忆 · 3D 记忆神经元</h1>
    <div class="stats-line" id="statsLine">正在从宿主读取真实记忆…</div>
  </div>
  <div class="controls">
    <input class="search" id="searchInput" type="text" placeholder="搜索关键词 / 概念…" />
    <button class="pill active" data-filter="all">全部</button>
    <button class="pill" data-filter="followup">惦记中</button>
    <button class="pill" data-filter="cooling">已分享/冷却</button>
    <button class="pill" data-filter="dormant">已遗忘(沉睡)</button>
    <button class="pill" data-filter="retain">长期保留</button>
    <button class="pill" data-filter="saturn">土星环(档案+反思)</button>
    <button class="pill" data-filter="desktop">桌面</button>
    <button class="pill" data-filter="qq-private">QQ私聊</button>
    <button class="pill" data-filter="qq-group">QQ群</button>
    <button class="pill" id="refreshBtn">↻ 刷新</button>
  </div>
</div>
<div class="legend">
  <div class="legend-row"><span class="dot" style="background:#4dd2ff"></span>主球壳：Desktop 桌面记忆</div>
  <div class="legend-row"><span class="dot" style="background:#d975ff"></span>主球壳：QQ 私聊记忆</div>
  <div class="legend-row"><span class="dot" style="background:#ff9f43"></span>主球壳：QQ 群记忆</div>
  <div class="legend-row"><span class="dot" style="background:#ffd859"></span>土星环：V1 迁入主人档案</div>
  <div class="legend-row"><span class="dot" style="background:#42f59b"></span>土星环：阶段 2B 反思卡</div>
  <div class="legend-row"><span class="dot" style="background:#ffe066;box-shadow:0 0 0 2px rgba(255,224,102,0.45)"></span>金环：未完结惦记中</div>
  <div class="legend-row"><span class="dot" style="background:#5b677d;opacity:.6"></span>虚线暗淡：自然沉睡(已遗忘)</div>
  <div class="audience-box" id="audienceBox"><div style="font-size:10.5px;color:#9cc9ff;">社交亲疏演化（3B）加载中…</div></div>
</div>
<div class="timeline-bar">
  <button class="pill" id="playTimelineBtn">▶ 演化回放</button>
  <input id="timelineSlider" type="range" min="0" max="100" value="100" />
  <span id="timelineLabel" style="min-width:110px;text-align:right;color:var(--text);">全部时间</span>
</div>
<div class="inspector" id="inspector">
  <div class="inspector-head">
    <div style="font-size:13.5px;font-weight:600;" id="insTitle">记忆详情</div>
    <div style="display:flex;gap:6px;">
      <button class="erase-btn" id="eraseBtn" style="display:none;">擦除此记忆</button>
      <button class="close-btn" id="closeIns">✕</button>
    </div>
  </div>
  <div class="badges" id="insBadges"></div>
  <div class="summary-box" id="insSummary"></div>
  <div class="metrics-grid" id="insMetrics"></div>
  <div id="insExtra" style="font-size:11.5px;color:var(--muted);line-height:1.45;"></div>
  <div style="font-size:11.5px;font-weight:600;color:#9cc9ff;" id="insEdgeCount"></div>
  <div class="edge-list" id="insEdges"></div>
</div>
<div class="tooltip" id="tooltip"></div>
<canvas id="canvas"></canvas>
<script>
const GROUP_COLORS = { desktop:[77,210,255], 'qq-private':[217,117,255], 'qq-group':[255,159,67], 'owner-fact':[255,216,89], reflection:[66,245,155] };
const STATE_TEXT = { active:'活跃 (Active)', dormant:'自然沉睡 (已遗忘)', archived:'已归档 (Archived)' };
const GROUP_TEXT = { desktop:'Desktop 桌面', 'qq-private':'QQ 私聊', 'qq-group':'QQ 群聊', 'owner-fact':'V1 主人档案', reflection:'阶段 2B 反思卡' };
const canvas = document.getElementById('canvas'), ctx = canvas.getContext('2d'), tooltip = document.getElementById('tooltip'), inspector = document.getElementById('inspector');
let width = window.innerWidth, height = window.innerHeight;
function resize() { width = window.innerWidth; height = window.innerHeight; canvas.width = width; canvas.height = height; }
window.addEventListener('resize', resize); resize();
const sprites = new Map();
function getSprite(rgb, dim) {
  const key = rgb.join(',') + (dim ? ':dim' : '');
  if (sprites.has(key)) return sprites.get(key);
  const c = document.createElement('canvas'); c.width = 64; c.height = 64;
  const g = c.getContext('2d'), grad = g.createRadialGradient(32,32,2,32,32,30);
  const a0 = dim ? 0.45 : 0.95, a1 = dim ? 0.14 : 0.35;
  grad.addColorStop(0, 'rgba(255,255,255,'+a0+')'); grad.addColorStop(0.28, 'rgba('+rgb[0]+','+rgb[1]+','+rgb[2]+','+a0+')');
  grad.addColorStop(0.65, 'rgba('+rgb[0]+','+rgb[1]+','+rgb[2]+','+a1+')'); grad.addColorStop(1, 'rgba('+rgb[0]+','+rgb[1]+','+rgb[2]+',0)');
  g.fillStyle = grad; g.fillRect(0,0,64,64); sprites.set(key, c); return c;
}
let graph = { stats:{}, nodes:[], edges:[], audiences:[] }, adj = new Map(), activeFilter = 'all', searchTerm = '', hoveredId = null, selectedId = null;
let minTime = 0, maxTime = 0, timelineCutoff = Infinity, timelinePlaying = false, timelineTimer = null;
const TIER_TEXT = { stranger:'初识', acquaintance:'浅交', familiar:'熟络', confidant:'挚友' };
let rotY = 0.4, rotX = 0.28, zoom = 1.0, dragging = false, lastX = 0, lastY = 0, moved = false;
function hashStr(s) { let h = 2166136261; for (let i=0;i<s.length;i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return (h >>> 0) / 4294967295; }
function initLayout(nodes, edges) {
  const centers = { desktop:[0.6,0.5,0.6], 'qq-private':[-0.7,0.3,0.6], 'qq-group':[0.1,-0.7,-0.6] };
  const saturn = nodes.filter(n => n.ring === 'saturn');
  saturn.forEach((n,i) => { const a = (i/Math.max(1,saturn.length))*Math.PI*2, r = n.group==='reflection'?285:245; n.x=Math.cos(a)*r; n.z=Math.sin(a)*r; n.y=Math.sin(a*2)*14; });
  const sphere = nodes.filter(n => n.ring === 'sphere');
  sphere.forEach(n => {
    const [cx,cy,cz] = centers[n.group] ?? [0,0,0], u = hashStr(n.id+':u')*2-1, th = hashStr(n.id+':t')*Math.PI*2, s = Math.sqrt(1-u*u);
    let dx = s*Math.cos(th)*0.85+cx*0.65, dy = u*0.85+cy*0.65, dz = s*Math.sin(th)*0.85+cz*0.65, len = Math.hypot(dx,dy,dz)||1, sh = 148+(hashStr(n.id+':r')-0.5)*28;
    n.x=(dx/len)*sh; n.y=(dy/len)*sh; n.z=(dz/len)*sh;
  });
  const byId = new Map(nodes.map(n=>[n.id,n]));
  for (let it=0;it<16;it++) {
    for (const e of edges) {
      const a=byId.get(e.source), b=byId.get(e.target); if (!a||!b||a.ring!==b.ring) continue;
      const dx=b.x-a.x, dy=b.y-a.y, dz=b.z-a.z, d=Math.hypot(dx,dy,dz)||1, f=(d-48)*0.008*e.weight;
      a.x+=(dx/d)*f; a.y+=(dy/d)*f; a.z+=(dz/d)*f; b.x-=(dx/d)*f; b.y-=(dy/d)*f; b.z-=(dz/d)*f;
    }
    for (const n of sphere) { const len=Math.hypot(n.x,n.y,n.z)||1; n.x=n.x/len*(len*0.6+59.2); n.y=n.y/len*(len*0.6+59.2); n.z=n.z/len*(len*0.6+59.2); }
  }
}
function matchesFilter(n) {
  if (n.recordedAt && timelineCutoff < Infinity && n.recordedAt > timelineCutoff) return false;
  if (searchTerm) { const q = searchTerm.toLowerCase(); if (!n.summary.toLowerCase().includes(q) && !n.concepts.some(c=>c.toLowerCase().includes(q))) return false; }
  if (activeFilter==='all') return true;
  if (activeFilter==='followup') return Boolean(n.followUpPending);
  if (activeFilter==='cooling') return Boolean(n.coolingDown || (n.proactiveShareCount ?? 0) > 0);
  if (activeFilter==='dormant') return n.memoryState==='dormant'||n.memoryState==='archived';
  if (activeFilter==='retain') return n.retention==='retain';
  if (activeFilter==='saturn') return n.ring==='saturn';
  return n.group===activeFilter;
}
function project(n) {
  const cy=Math.cos(rotY), sy=Math.sin(rotY), cx=Math.cos(rotX), sx=Math.sin(rotX);
  let x=n.x*cy-n.z*sy, z=n.x*sy+n.z*cy, y=n.y*cx-z*sx; z=n.y*sx+z*cx;
  const fov=560*zoom, depth=fov+z+380, scale=depth>20?fov/depth:0.01;
  return { sx:width*0.5+x*scale, sy:height*0.52+y*scale, scale, z };
}
function openInspector(id) {
  const n = graph.nodes.find(x=>x.id===id); if (!n) return;
  selectedId = id; inspector.classList.add('open');
  document.getElementById('insTitle').textContent = (GROUP_TEXT[n.group]??n.group) + ' · ' + (n.kind==='reflection'?'反思卡':n.kind==='owner-fact'?'主人档案':'情景记忆');
  const eraseBtn = document.getElementById('eraseBtn');
  eraseBtn.style.display = n.evidenceId ? 'inline-block' : 'none';
  eraseBtn.onclick = async () => {
    if (!confirm('确认安全擦除该条记忆？擦除后其图谱边、向量与依赖反思卡将同步失效。')) return;
    const res = await fetch('/yudachi/continuous-memory/erase', { method:'POST', credentials:'same-origin', headers:{'content-type':'application/json'}, body: JSON.stringify({ evidenceId: n.evidenceId }) });
    if (res.ok) { selectedId = null; inspector.classList.remove('open'); await loadData(); }
    else alert('擦除失败：' + res.status);
  };
  document.getElementById('insBadges').innerHTML = [
    '<span class="badge '+(n.memoryState==='dormant'?'dormant':'')+'">'+(STATE_TEXT[n.memoryState]??n.memoryState)+'</span>',
    '<span class="badge '+(n.retention==='retain'?'retain':'')+'">保留: '+n.retention+'</span>',
    '<span class="badge '+(n.privacy==='private-locked'?'private':n.privacy==='confidential'?'conf':'')+'">隐私: '+n.privacy+'</span>',
    n.followUpPending ? '<span class="badge followup">惦记中(Planned)</span>' : '',
    n.coolingDown ? '<span class="badge cooling">主动分享冷却中</span>' : ''
  ].filter(Boolean).join('');
  document.getElementById('insSummary').textContent = n.summary;
  const cdText = n.coolingDown && n.cooldownUntil ? new Date(n.cooldownUntil).toLocaleString('zh-CN') : ((n.proactiveShareCount??0)>0?'已恢复可分享':'未触发');
  document.getElementById('insMetrics').innerHTML =
    '<div class="metric-card"><div class="k">记忆稳定性</div><div class="v">'+n.stabilityDays+' 天</div></div>' +
    '<div class="metric-card"><div class="k">当前提取率</div><div class="v">'+n.retrievabilityPct+'%</div></div>' +
    '<div class="metric-card"><div class="k">距离自然沉睡</div><div class="v">'+(n.daysToDormant===null?'永久/总结':n.daysToDormant===0?'已沉睡':n.daysToDormant+' 天')+'</div></div>' +
    '<div class="metric-card"><div class="k">主动分享 / 供给</div><div class="v">'+(n.proactiveShareCount??0)+' / '+(n.initiativeOffers??0)+' 次</div></div>' +
    '<div class="metric-card"><div class="k">分享冷却状态</div><div class="v" style="font-size:11px;">'+cdText+'</div></div>' +
    '<div class="metric-card"><div class="k">记录时间</div><div class="v" style="font-size:11px;">'+new Date(n.recordedAt).toLocaleString('zh-CN')+'</div></div>';
  const extra = [];
  if (n.concepts?.length) extra.push('<div><b>概念标签：</b>'+n.concepts.join(' · ')+'</div>');
  if (n.relations?.length) extra.push('<div><b>图谱三元组：</b>'+n.relations.map(r=>'['+r.join(' → ')+']').join('、')+'</div>');
  if (n.conditions?.length) extra.push('<div><b>适用条件：</b>'+n.conditions.join('；')+'</div>');
  document.getElementById('insExtra').innerHTML = extra.join('');
  const links = adj.get(id) ?? [], byId = new Map(graph.nodes.map(x=>[x.id,x]));
  document.getElementById('insEdgeCount').textContent = '可核查连线（'+links.length+' 条）';
  document.getElementById('insEdges').innerHTML = links.map(l => '<div class="edge-item" data-jump="'+l.other+'"><div class="edge-why">依据：'+l.why+'</div><div class="edge-target">'+(byId.get(l.other)?.label??l.other)+'</div></div>').join('');
}
document.getElementById('closeIns').onclick = () => { selectedId = null; inspector.classList.remove('open'); };
document.getElementById('insEdges').onclick = (e) => { const item = e.target.closest('.edge-item'); if (item) openInspector(item.dataset.jump); };
document.querySelectorAll('.pill[data-filter]').forEach(btn => { btn.onclick = () => { document.querySelectorAll('.pill[data-filter]').forEach(b=>b.classList.remove('active')); btn.classList.add('active'); activeFilter = btn.dataset.filter; }; });
document.getElementById('searchInput').oninput = (e) => { searchTerm = e.target.value.trim(); };
document.getElementById('refreshBtn').onclick = () => loadData();
canvas.addEventListener('mousedown', (e) => { dragging=true; moved=false; lastX=e.clientX; lastY=e.clientY; });
window.addEventListener('mouseup', () => { if (dragging && !moved && hoveredId) openInspector(hoveredId); dragging=false; });
window.addEventListener('mousemove', (e) => {
  if (dragging) { const dx=e.clientX-lastX, dy=e.clientY-lastY; if (Math.hypot(dx,dy)>3) moved=true; rotY+=dx*0.006; rotX=Math.max(-1.3,Math.min(1.3,rotX+dy*0.006)); lastX=e.clientX; lastY=e.clientY; return; }
  const rect = canvas.getBoundingClientRect(), mx = e.clientX-rect.left, my = e.clientY-rect.top;
  let best=null, bestD=16;
  for (const n of graph.nodes) { if (!n._proj || !matchesFilter(n)) continue; const d=Math.hypot(mx-n._proj.sx, my-n._proj.sy); if (d<bestD) { bestD=d; best=n; } }
  hoveredId = best ? best.id : null;
  if (best) {
    tooltip.style.display='block'; tooltip.style.left=Math.min(width-280,e.clientX+14)+'px'; tooltip.style.top=Math.min(height-100,e.clientY+14)+'px';
    tooltip.innerHTML='<div style="color:#7ec8ff;font-weight:600;">'+GROUP_TEXT[best.group]+' · '+STATE_TEXT[best.memoryState]+'</div><div>'+best.label+'</div><div style="color:#8ca0c5;font-size:10.5px;">稳定性 '+best.stabilityDays+' 天 · 提取率 '+best.retrievabilityPct+'%</div>';
  } else tooltip.style.display='none';
});
canvas.addEventListener('wheel', (e) => { e.preventDefault(); zoom=Math.max(0.45,Math.min(2.6,zoom*(e.deltaY>0?0.92:1.08))); }, { passive:false });
function render() {
  if (!dragging && !hoveredId && !selectedId) rotY += 0.0014;
  ctx.fillStyle = '#060913'; ctx.fillRect(0,0,width,height);
  const vis = new Set(); for (const n of graph.nodes) { n._proj = project(n); if (matchesFilter(n)) vis.add(n.id); }
  const focusId = hoveredId || selectedId, neighbors = new Set((adj.get(focusId)??[]).map(x=>x.other)), byId = new Map(graph.nodes.map(n=>[n.id,n]));
  ctx.lineWidth=0.7; ctx.strokeStyle='rgba(95,145,235,0.075)'; ctx.beginPath();
  for (const e of graph.edges) { if (!vis.has(e.source)||!vis.has(e.target)||(focusId&&(e.source===focusId||e.target===focusId))) continue; const a=byId.get(e.source)._proj, b=byId.get(e.target)._proj; ctx.moveTo(a.sx,a.sy); ctx.lineTo(b.sx,b.sy); }
  ctx.stroke();
  if (focusId) {
    ctx.lineWidth=1.6; ctx.strokeStyle='rgba(130,215,255,0.72)'; ctx.beginPath();
    for (const e of graph.edges) { if (e.source!==focusId&&e.target!==focusId) continue; const a=byId.get(e.source)._proj, b=byId.get(e.target)._proj; ctx.moveTo(a.sx,a.sy); ctx.lineTo(b.sx,b.sy); }
    ctx.stroke();
  }
  for (const n of [...graph.nodes].sort((a,b)=>b._proj.z-a._proj.z)) {
    const ok = vis.has(n.id); if (!ok && activeFilter!=='all') continue;
    const p=n._proj, isDim=n.memoryState==='dormant'||n.memoryState==='archived'||!ok, isFocus=n.id===focusId||neighbors.has(n.id);
    const rgb = n.memoryState==='dormant'&&activeFilter!=='dormant' ? [115,130,155] : (GROUP_COLORS[n.group]??[160,190,255]);
    const size = (n.kind==='reflection'?14:n.retention==='retain'?11.5:n.memoryState==='dormant'?7.5:9) * (isFocus?1.55:1) * Math.max(0.55,Math.min(1.6,p.scale));
    ctx.globalAlpha = focusId&&!isFocus?0.25:isDim&&activeFilter!=='dormant'?0.45:1;
    ctx.drawImage(getSprite(rgb, isDim&&!isFocus), p.sx-size, p.sy-size, size*2, size*2);
    if (n.followUpPending) { ctx.strokeStyle='rgba(255,220,95,0.85)'; ctx.lineWidth=1.4; ctx.beginPath(); ctx.arc(p.sx,p.sy,size*0.85,0,Math.PI*2); ctx.stroke(); }
    if (n.memoryState==='dormant') { ctx.strokeStyle='rgba(180,200,230,0.55)'; ctx.lineWidth=1; ctx.setLineDash([2,2]); ctx.beginPath(); ctx.arc(p.sx,p.sy,size*0.65,0,Math.PI*2); ctx.stroke(); ctx.setLineDash([]); }
  }
  ctx.globalAlpha=1; requestAnimationFrame(render);
}
function updateTimeline(pct) {
  const slider = document.getElementById('timelineSlider'), label = document.getElementById('timelineLabel');
  slider.value = String(pct);
  if (pct >= 100 || maxTime <= minTime) { timelineCutoff = Infinity; label.textContent = '全部时间'; return; }
  timelineCutoff = minTime + (maxTime - minTime) * (pct / 100);
  label.textContent = new Date(timelineCutoff).toLocaleDateString('zh-CN');
}
document.getElementById('timelineSlider').oninput = (e) => { if (timelinePlaying) { timelinePlaying=false; clearInterval(timelineTimer); document.getElementById('playTimelineBtn').textContent='▶ 演化回放'; } updateTimeline(Number(e.target.value)); };
document.getElementById('playTimelineBtn').onclick = () => {
  const btn = document.getElementById('playTimelineBtn');
  if (timelinePlaying) { timelinePlaying=false; clearInterval(timelineTimer); btn.textContent='▶ 演化回放'; return; }
  timelinePlaying=true; btn.textContent='⏸ 暂停'; let pct = Number(document.getElementById('timelineSlider').value); if (pct>=100) pct=0;
  timelineTimer = setInterval(() => { pct += 2; if (pct>=100) { pct=100; timelinePlaying=false; clearInterval(timelineTimer); btn.textContent='▶ 演化回放'; } updateTimeline(pct); }, 70);
};
async function loadData() {
  const res = await fetch('/yudachi/continuous-memory/brain', { credentials:'same-origin', cache:'no-store' });
  const data = await res.json();
  graph = data; adj = new Map(data.nodes.map(n=>[n.id,[]]));
  for (const e of data.edges) { adj.get(e.source)?.push({other:e.target,why:e.why}); adj.get(e.target)?.push({other:e.source,why:e.why}); }
  initLayout(graph.nodes, graph.edges);
  const times = data.nodes.map(n=>n.recordedAt).filter(t=>typeof t==='number'&&t>0);
  minTime = times.length ? Math.min(...times) : 0; maxTime = times.length ? Math.max(...times) : 0;
  updateTimeline(100);
  const s = data.stats, followCount = data.nodes.filter(n=>n.followUpPending).length;
  document.getElementById('statsLine').innerHTML = '节点 <b>'+s.totalNodes+'</b> · 连线 <b>'+s.totalEdges+'</b> · 孤立率 <b>'+s.isolatedRatio+'%</b> | 活跃 <b>'+s.byState.active+'</b> · 沉睡 <b>'+s.byState.dormant+'</b> · 惦记 <b>'+followCount+'</b> · 反思卡 <b>'+s.byGroup.reflection+'</b>';
  const auds = data.audiences ?? [];
  document.getElementById('audienceBox').innerHTML = '<div style="font-size:10.5px;color:#9cc9ff;margin-bottom:2px;">社交亲疏演化（3B）</div>' +
    (auds.length ? auds.map(a => '<div class="aud-row"><span style="color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:130px;">'+a.audienceId+'</span><span class="tier '+a.tier+'">'+(TIER_TEXT[a.tier]??a.tier)+' · '+Math.round((a.cooldownMs||0)/3600000)+'h</span></div>').join('') : '<div style="font-size:10.5px;">暂无受众记录</div>');
}
loadData().then(() => requestAnimationFrame(render));
</script>
</body>
</html>`;
