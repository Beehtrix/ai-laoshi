// 本地编排生成器：全部为确定性规则（非 AI），产出均带出处与来源标识
import { FIXED_SEED, seededShuffle } from './rng.ts';
import { uid } from './provenance.ts';
import { generateQuiz } from './quiz.ts';
import { quoteLocator, sourceRevisionOf } from './sourceAnchor.ts';
import { buildCitationEvidence } from './citation.ts';
import { buildLectureScript, type LectureBuildOptions } from './lectureScript.ts';
import {
  buildDimensionTable,
  countDimensionCitations,
  MAX_COMPARE_DOCS,
  MAX_COMPARE_ITEMS,
  META_FIELD,
  toggleCompareClosedBookState,
} from './compareTable.ts';
import type {
  ArtifactMeta,
  SavedArtifact,
  WorkspaceState,
  Card,
  Chunk,
  Citation,
  CompareArtifact,
  CompareColumn,
  CompareRow,
  Doc,
  LectureArtifact,
  LectureLine,
  OutlineArtifact,
  OutlineCategory,
  OutlineSection,
  QuizQuestion,
  ReportArtifact,
  ReportKind,
  ReportPoint,
  ReportPracticeItem,
  ReportSection,
} from './types.ts';

export function retainCurrentArtifact(ws: WorkspaceState, kind: ArtifactMeta['kind']): ArtifactMeta[] {
  const saved: SavedArtifact | null =
    kind === 'lecture' && ws.lecture ? { kind, value: ws.lecture } :
    kind === 'compare' && ws.compare ? { kind, value: ws.compare } :
    kind === 'outline' && ws.outline ? { kind, value: ws.outline } : null;
  if (!saved) return ws.artifacts;
  const { id, title, createdAt, provenance } = saved.value;
  const matches = (item: ArtifactMeta) => item.kind === kind && (item.refId ?? item.id) === id;
  if (!ws.artifacts.some(matches)) {
    return [{ id, refId: id, kind, title, createdAt, provenance, saved }, ...ws.artifacts];
  }
  return ws.artifacts.map(item => matches(item) ? { ...item, saved } : item);
}

// 仅在本册现有的最近记录间切换。不把新材料冒充只有标题的旧记录。
export function restoreArtifact(ws: WorkspaceState, item: ArtifactMeta): WorkspaceState | null {
  const { kind } = item;
  if (kind !== 'lecture' && kind !== 'compare' && kind !== 'outline') return null;
  const id = item.refId ?? item.id;
  if (ws[kind]?.id === id) return ws;
  const saved = ws.artifacts.find(row => row.id === item.id && row.kind === kind)?.saved;
  if (!saved || saved.kind !== kind || saved.value?.id !== id) return null;
  const artifacts = retainCurrentArtifact(ws, kind).map(row => {
    if (row.kind !== kind || row.id !== item.id) return row;
    const { saved: _opened, ...meta } = row;
    return meta;
  });
  return { ...ws, artifacts, [kind]: saved.value };
}

export function splitSentences(text: string): string[] {
  const norm = text.replace(/\s+/g, ' ').trim();
  if (!norm) return [];
  return (norm.match(/[^。！？；!?;]+[。！？；!?;]?/g) ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function isDefinition(term: string, sentence: string): boolean {
  if (!sentence.includes(term)) return false;
  return (
    sentence.includes(`${term}：`) ||
    sentence.includes(`${term}:`) ||
    sentence.startsWith(term) ||
    sentence.includes(`叫做${term}`) ||
    sentence.includes(`称为${term}`) ||
    sentence.includes(`${term}是指`) ||
    sentence.includes(`${term}指的是`)
  );
}

interface TermHit {
  term: string;
  sentence: string;
  chunk: Chunk;
}

function findDefinition(term: string, chunks: Chunk[]): TermHit | null {
  let fallback: TermHit | null = null;
  for (const chunk of chunks) {
    for (const sentence of splitSentences(chunk.text)) {
      if (!sentence.includes(term)) continue;
      if (isDefinition(term, sentence)) return { term, sentence, chunk };
      if (!fallback) fallback = { term, sentence, chunk };
    }
  }
  return fallback;
}

export function collectTerms(chunks: Chunk[]): string[] {
  const order: string[] = [];
  const seen = new Set<string>();
  for (const c of chunks) {
    for (const t of c.terms) {
      if (!seen.has(t)) {
        seen.add(t);
        order.push(t);
      }
    }
  }
  return order;
}

function scopedDocs(docs: Doc[], checkedIds: string[]): Doc[] {
  const set = new Set(checkedIds);
  return docs.filter((d) => set.has(d.id));
}

function scopedChunks(chunks: Chunk[], checkedIds: string[]): Chunk[] {
  const set = new Set(checkedIds);
  return chunks.filter((c) => set.has(c.docId));
}

export interface CiteVersionOptions {
  notebookId?: string;
}

// R4-5 / R4 收尾：统一来源版本角标；生成时从原文取出对应原句偏移与修订，
// 与角标/原文入口共用同一锚点依据；确实无原文可定位时只保留版本快照，不伪造位置。
export function citeVersioned(
  index: number,
  doc: Doc,
  chunk: Chunk,
  quote?: string,
  options: CiteVersionOptions = {},
): Citation {
  const revision = sourceRevisionOf(doc);
  const fallbackLocator = `${quoteLocator(doc, chunk, quote)} · ${chunk.heading}`;
  const sourceQuote = (quote ?? chunk.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const evidence =
    options.notebookId && doc.readerText
      ? buildCitationEvidence(
          doc,
          options.notebookId,
          { start: chunk.start, end: chunk.end },
          {
            query: quote ?? chunk.text ?? '',
            chunkId: chunk.id,
            heading: chunk.heading,
          },
        )
      : null;
  if (evidence) {
    return {
      index,
      chunkId: chunk.id,
      docId: doc.id,
      docTitle: doc.title,
      heading: chunk.heading,
      text: evidence.quote,
      docType: doc.type,
      revisionNo: evidence.snapshot.revisionNo ?? revision.revisionNo,
      locator: evidence.locator,
      anchor: evidence.anchor,
      snapshot: evidence.snapshot,
    };
  }
  return {
    index,
    chunkId: chunk.id,
    docId: doc.id,
    docTitle: doc.title,
    heading: chunk.heading,
    text: chunk.text,
    docType: doc.type,
    revisionNo: revision.revisionNo,
    locator: fallbackLocator,
    snapshot: {
      docId: doc.id,
      chunkId: chunk.id,
      docTitle: doc.title,
      docType: doc.type,
      heading: chunk.heading,
      revisionId: revision.revisionId,
      revisionNo: revision.revisionNo,
      locator: fallbackLocator,
      quote: sourceQuote,
    },
  };
}

const OUTLINE_HEADINGS: Record<OutlineCategory, string> = {
  premise: '前提',
  formula: '公式辨析',
  gap: '缺口',
};

const PREMISE_RE =
  /前提|假设|假定|已知|设(?!计|备|施)|约束|固定|保持|默认|仅当|当且仅当|只要|如果|适用|约定|上限|下限|不得|必须|要求/;
const FORMULA_RE =
  /公式|计算|算式|关系式|换算|折算|分母|分子|除以|乘以|等于|占比|比例|百分比|百分率|命中率|召回率|良品率|良率|[=＝≈÷×∑√]|\d+(?:\.\d+)?\s*(?:%|‰|°C|℃|kPa|MPa|Pa|mmHg|mm|cm|km|kg|mg|mL|min)/;
const GAP_RE =
  /缺口|缺失|缺少|缺乏|尚未|尚无|未给出|未给|未说明|未定义|未记录|待补|待核|待确认|待定|暂缺|没有给出|没有说明|无法确定|不完整|存疑/;

export function classifyOutlineSentence(text: string): OutlineCategory | null {
  if (GAP_RE.test(text)) return 'gap';
  if (/公式|辨析|分母|分子|[=＝≈÷×]|百分比|换算/.test(text)) return 'formula';
  if (PREMISE_RE.test(text)) return 'premise';
  if (FORMULA_RE.test(text)) return 'formula';
  return null;
}

interface OutlineSentence {
  text: string;
  doc: Doc;
  chunk: Chunk;
  category: OutlineCategory | null;
}

function activeOutlineSentences(activeDocs: Doc[], activeChunks: Chunk[]): OutlineSentence[] {
  const docById = new Map(activeDocs.map((d) => [d.id, d]));
  const nonCsv = activeChunks.filter((chunk) => docById.get(chunk.docId)?.type !== 'csv');
  const sourceChunks = nonCsv.length > 0 ? nonCsv : activeChunks;
  const result: OutlineSentence[] = [];
  const seen = new Set<string>();
  for (const chunk of sourceChunks) {
    const doc = docById.get(chunk.docId);
    if (!doc) continue;
    for (const sentence of splitSentences(chunk.text)) {
      const clean = sentence.trim();
      if (clean.length < 4) continue;
      const key = clean.replace(/\s+/g, '');
      if (seen.has(key)) continue;
      seen.add(key);
      const ownCategory = classifyOutlineSentence(clean);
      const headingCue: OutlineCategory | null = /缺口|缺失|待补/.test(chunk.heading)
        ? 'gap'
        : /公式|辨析|计算|口径|换算/.test(chunk.heading)
          ? 'formula'
          : /前提|假设|条件|约定|适用/.test(chunk.heading)
            ? 'premise'
            : null;
      result.push({
        text: clean,
        doc,
        chunk,
        category: ownCategory ?? headingCue,
      });
    }
  }
  return result;
}

function fallbackSentenceText(category: OutlineCategory, firstText?: string): string {
  const label = OUTLINE_HEADINGS[category];
  if (!firstText) return `未检出明确的${label}句，请回到原文核对后再补充。`;
  return `未检出明确的${label}句；以下仅为首句口径，请回原文核对：${firstText}`;
}

export function buildOutline(
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
  provenance: 'preset' | 'local_compose',
  now = Date.now(),
  options: CiteVersionOptions = {},
): OutlineArtifact | null {
  const activeDocs = scopedDocs(docs, checkedIds);
  const activeChunks = scopedChunks(chunks, checkedIds);
  if (activeDocs.length === 0 || activeChunks.length === 0) return null;
  const sentences = activeOutlineSentences(activeDocs, activeChunks);
  if (sentences.length === 0) return null;
  let citeIdx = 1;
  const usedTexts = new Set<string>();
  const sections: OutlineSection[] = [];
  for (const category of ['premise', 'formula', 'gap'] as OutlineCategory[]) {
    const points: OutlineSection['points'] = [];
    const picked: OutlineSentence[] = [];
    for (const item of sentences) {
      if (picked.length >= 4) break;
      if (item.category !== category) continue;
      if (usedTexts.has(item.text)) continue;
      picked.push(item);
      usedTexts.add(item.text);
    }
    // 未检出明确句子时如实说明，并保留首句可核角标，不把普通句子冒充成结论
    const usingFallback = picked.length === 0;
    const sourceItems = usingFallback ? [sentences[0]] : picked;
    for (const item of sourceItems) {
      points.push({
        text: usingFallback ? fallbackSentenceText(category, item.text) : item.text,
        citation: citeVersioned(citeIdx++, item.doc, item.chunk, item.text, options),
      });
    }
    const firstCitation = points[0]?.citation;
    sections.push({
      category,
      heading: OUTLINE_HEADINGS[category],
      docTitle: firstCitation?.docTitle ?? activeDocs[0].title,
      docId: firstCitation?.docId ?? activeDocs[0].id,
      points,
    });
  }
  return {
    id: uid('outline'),
    sourceDocIds: activeDocs.map(doc => doc.id),
    title: `复习提纲 · ${activeDocs[0].title}`,
    createdAt: now,
    provenance,
    sections,
  };
}

export interface OutlineCardOptions {
  now?: number;
  provenance?: 'preset' | 'local_compose';
  existingFronts?: Iterable<string>;
}

// 逐节制卡：把某一节的带角标要点转为可复习闪卡，保留原来源版本字段
export function buildCardsFromOutlineSection(
  section: OutlineSection,
  options: OutlineCardOptions = {},
): Card[] {
  const now = options.now ?? Date.now();
  const provenance = options.provenance ?? 'local_compose';
  const existing = new Set<string>();
  for (const front of options.existingFronts ?? []) {
    const key = front.trim();
    if (key) existing.add(key);
  }
  const cards: Card[] = [];
  section.points.forEach((point, index) => {
    const citation = point.citation;
    const text = point.text.trim();
    if (!citation || !text) return;
    const labelMatch = text.match(/^([^，。；：:\n]{1,20})[：:]/);
    let front =
      labelMatch?.[1]?.replace(/[#*`]/g, '').trim() || `${section.heading}要点${index + 1}`;
    if (existing.has(front)) return;
    let seq = 2;
    const base = front;
    while (existing.has(front)) {
      front = `${base}（${seq}）`;
      seq += 1;
    }
    existing.add(front);
    cards.push({
      id: uid('card'),
      front,
      back: text,
      docId: citation.docId,
      docTitle: citation.docTitle,
      chunkId: citation.chunkId,
      status: 'new',
      createdAt: now + cards.length,
      provenance,
      revisionId: citation.snapshot?.revisionId ?? citation.anchor?.revisionId,
      revisionNo: citation.snapshot?.revisionNo ?? citation.revisionNo,
    });
  });
  return cards;
}

export function buildCards(
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
  provenance: 'preset' | 'local_compose',
  now = Date.now(),
): Card[] {
  const activeDocs = scopedDocs(docs, checkedIds);
  const activeChunks = scopedChunks(chunks, checkedIds);
  const titleOf = new Map(activeDocs.map((d) => [d.id, d.title]));
  const terms = collectTerms(activeChunks);
  const cards: Card[] = [];
  const seen = new Set<string>();
  for (const doc of activeDocs) {
    const docChunks = activeChunks.filter(c => c.docId === doc.id);
    for (const { question, answer, start, end } of doc.cards ?? []) {
      if (cards.length >= 40) return cards;
      if (seen.has(question)) continue;
      const chunk = docChunks.find(c => c.start <= start && start < c.end);
      if (!chunk) continue;
      seen.add(question);
      cards.push({
        id: uid('card'), front: question, back: answer, fromNote: true,
        docId: doc.id, docTitle: doc.title, chunkId: chunk.id, status: 'new',
        sourceQuote: doc.readerText.slice(start, end), createdAt: now, provenance,
      });
    }
  }
  const limit = Math.min(40, cards.length + 12);
  for (const term of terms) {
    if (cards.length >= limit) break;
    if (seen.has(term)) continue;
    const hit = findDefinition(term, activeChunks);
    if (!hit) continue;
    seen.add(term);
    cards.push({
      id: uid('card'),
      front: term,
      back: hit.sentence,
      docId: hit.chunk.docId,
      docTitle: titleOf.get(hit.chunk.docId) ?? '',
      chunkId: hit.chunk.id,
      status: 'new',
      createdAt: now,
      provenance,
    });
  }
  return cards;
}

export function buildCompare(
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
  now = Date.now(),
  options?: {
    notebookId?: string;
    previous?: CompareArtifact | null;
    provenance?: 'preset' | 'local_compose';
  },
): CompareArtifact | null {
  const activeDocs = scopedDocs(docs, checkedIds).filter(d => d.type !== 'csv').slice(0, MAX_COMPARE_DOCS);
  if (activeDocs.length < 2) return null;
  const activeChunks = scopedChunks(chunks, activeDocs.map(d => d.id));
  const dimensions = buildDimensionTable(
    activeDocs,
    activeChunks,
    checkedIds,
    options?.notebookId,
    options?.previous,
  );
  const dimensionsCitations = countDimensionCitations(dimensions);
  const columns: CompareColumn[] = activeDocs.map((d) => ({ docId: d.id, docTitle: d.title }));
  // 关键词表和维度表共用十二项预算，表头、元数据及已有维度不重复占格。
  const used = new Set(dimensions?.columns.map(c => c.label));
  const prose = activeChunks.map(chunk => ({
    ...chunk,
    text: chunk.text.split('\n').filter(line => !/[｜|]/.test(line)).join('\n'),
  })).filter(chunk => chunk.text.trim());
  const byDoc = activeDocs.map(doc => prose.filter(c => c.docId === doc.id));
  let citeIdx = dimensionsCitations + 1;
  const rows: CompareRow[] = [];
  for (const term of collectTerms(prose)) {
    if (rows.length + (dimensions?.columns.length ?? 0) >= MAX_COMPARE_ITEMS) break;
    if (used.has(term) || META_FIELD.test(term) || activeDocs.some(d => Object.hasOwn(d.meta ?? {}, term))) continue;
    const hits = byDoc.map(parts => findDefinition(term, parts));
    if (hits.filter(Boolean).length < 2) continue;
    const cells: CompareRow['cells'] = hits.map((hit, index) => hit
      ? { text: hit.sentence, citation: citeVersioned(citeIdx++, activeDocs[index], hit.chunk, hit.sentence, options) }
      : { text: null });
    rows.push({ term, cells });
  }
  if (rows.length === 0 && !dimensions) return null;
  const titleParts: string[] = [];
  if (dimensions) titleParts.push(`${dimensions.rows.length} 个来源 × ${dimensions.columns.length} 个维度`);
  if (rows.length > 0) titleParts.push(`${rows.length} 个关键词`);
  const artifact: CompareArtifact = {
    id: uid('compare'),
    title: titleParts.length > 0 ? `对照表 · ${titleParts.join(' · ')}` : '对照表',
    createdAt: now,
    provenance: options?.provenance ?? 'local_compose',
    columns,
    rows,
    ...(dimensions ? { dimensions } : {}),
    closedBook: options?.previous?.closedBook ?? false,
  };
  return toggleCompareClosedBookState(artifact, artifact.closedBook ?? false);
}

// R6-1 双人稿：委托规则串讲模块生成有依据的 3–5 分钟甲乙讲稿（非 AI、非双人音轨）
export function buildLecture(
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
  provenance: 'preset' | 'live_ai' | 'local_compose',
  now = Date.now(),
  options: LectureBuildOptions = {},
): LectureArtifact | null {
  return buildLectureScript(docs, chunks, checkedIds, provenance, now, options);
}

// R5-1：保留原文挖空题型，并统一经过出题前独立校验（条件齐全、计算正确、答案唯一、干扰项不重复、出处可回）
export function buildQuiz(
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
  now = Date.now(),
): QuizQuestion[] {
  return generateQuiz({
    docs,
    chunks,
    checkedDocIds: checkedIds,
    config: {
      scope: 'current',
      count: 6,
      difficulty: 'medium',
      types: ['cloze'],
    },
    now,
  }).questions;
}

// ============ R4-5 已跑通的四类报告：学习指南 / FAQ / 简报 / 带练习报告 ============
export const REPORT_DEFINITIONS: {
  kind: ReportKind;
  label: string;
  summary: string;
}[] = [
  { kind: 'study_guide', label: '学习指南', summary: '按核心概念、前提与公式口径、缺口与自检编排' },
  { kind: 'faq', label: 'FAQ', summary: '从已勾选资料定义句整理常见问题与原文答案' },
  { kind: 'brief', label: '简报', summary: '概览、关键数字与口径、下一步' },
  { kind: 'practice_report', label: '带练习报告', summary: '学习概览与前提公式辨析，附可核对答案的练习' },
];

export function reportLabel(kind: ReportKind): string {
  return REPORT_DEFINITIONS.find((item) => item.kind === kind)?.label ?? '报告';
}

function uniqueSentenceItems(items: OutlineSentence[], limit?: number): OutlineSentence[] {
  const seen = new Set<string>();
  const result: OutlineSentence[] = [];
  for (const item of items) {
    const key = item.text.replace(/\s+/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
    if (limit !== undefined && result.length >= limit) break;
  }
  return result;
}

export function buildReport(
  kind: ReportKind,
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
  provenance: 'preset' | 'local_compose' | 'live_ai' = 'local_compose',
  now = Date.now(),
  model?: string,
  options: CiteVersionOptions = {},
): ReportArtifact | null {
  const activeDocs = scopedDocs(docs, checkedIds);
  const activeChunks = scopedChunks(chunks, checkedIds);
  if (activeDocs.length === 0 || activeChunks.length === 0) return null;
  const sentences = activeOutlineSentences(activeDocs, activeChunks);
  if (sentences.length === 0) return null;
  const docById = new Map(activeDocs.map((d) => [d.id, d]));
  const chunkById = new Map(activeChunks.map((c) => [c.id, c]));
  let citeIdx = 1;
  const makePoint = (item: OutlineSentence, text?: string): ReportPoint => ({
    text: text ?? item.text,
    citation: citeVersioned(citeIdx++, item.doc, item.chunk, item.text, options),
  });
  const makeCitation = (item: OutlineSentence): Citation =>
    citeVersioned(citeIdx++, item.doc, item.chunk, item.text, options);
  const pickCategory = (category: OutlineCategory, limit: number): OutlineSentence[] =>
    uniqueSentenceItems(
      sentences.filter((item) => item.category === category),
      limit,
    );
  const definitionItems = uniqueSentenceItems(
    sentences.filter((item) =>
      item.chunk.terms.some((term) => term.length >= 2 && isDefinition(term, item.text)),
    ),
  );
  const firstItem = sentences[0];
  const sections: ReportSection[] = [];
  let practice: ReportPracticeItem[] | undefined;
  let summary = '';

  if (kind === 'study_guide') {
    const conceptItems = uniqueSentenceItems(definitionItems.length > 0 ? definitionItems : sentences, 3);
    sections.push({
      heading: '核心概念',
      points: conceptItems.map((item) => makePoint(item)),
    });
    const premiseFormula = uniqueSentenceItems(
      [...pickCategory('premise', 2), ...pickCategory('formula', 2)],
      4,
    );
    sections.push({
      heading: '前提与公式口径',
      points:
        premiseFormula.length > 0
          ? premiseFormula.map((item) => makePoint(item))
          : [
              makePoint(
                firstItem,
                `未检出明确前提或公式句；以下仅为首句口径，请回原文核对：${firstItem.text}`,
              ),
            ],
    });
    const gapItems = pickCategory('gap', 3);
    sections.push({
      heading: '缺口与自检',
      points:
        gapItems.length > 0
          ? gapItems.map((item) => makePoint(item))
          : [
              makePoint(
                firstItem,
                `资料未检出明确缺口句；请回原文核对尚未覆盖的条件与单位。原文首句：${firstItem.text}`,
              ),
            ],
    });
    summary = `从 ${activeDocs.length} 份已勾选资料整理学习顺序，所有要点均带来源版本角标。`;
  } else if (kind === 'faq') {
    const points: ReportPoint[] = [];
    const seenTerms = new Set<string>();
    for (const term of collectTerms(activeChunks)) {
      if (points.length >= 5) break;
      if (seenTerms.has(term) || term.length < 2) continue;
      const hit = findDefinition(term, activeChunks);
      if (!hit) continue;
      const doc = docById.get(hit.chunk.docId);
      if (!doc) continue;
      const item =
        sentences.find((s) => s.chunk.id === hit.chunk.id && s.text === hit.sentence) ??
        undefined;
      seenTerms.add(term);
      if (item) {
        points.push(makePoint(item, `问：什么是「${term}」？\n答：${item.text}`));
      } else {
        points.push({
          text: `问：什么是「${term}」？\n答：${hit.sentence}`,
          citation: citeVersioned(citeIdx++, doc, hit.chunk, hit.sentence, options),
        });
      }
    }
    if (points.length === 0) {
      for (const item of uniqueSentenceItems(sentences, 3)) {
        points.push(
          makePoint(
            item,
            `问：「${item.chunk.heading || item.doc.title}」在原文中说明了什么？\n答：${item.text}`,
          ),
        );
      }
    }
    const gapItems = pickCategory('gap', 1);
    if (gapItems.length > 0 && points.length < 6) {
      const item = gapItems[0];
      points.push(makePoint(item, `问：还有哪些缺口需要回原文确认？\n答：${item.text}`));
    }
    sections.push({ heading: '常见问题', points });
    summary = `共 ${points.length} 个常见问题，答案均直接取自已勾选资料定义句并带角标。`;
  } else if (kind === 'brief') {
    const overview = uniqueSentenceItems(sentences, 2);
    sections.push({
      heading: '一句话概览',
      points: overview.map((item) => makePoint(item)),
    });
    const numeric = uniqueSentenceItems(
      sentences.filter((item) =>
        /\d|%|‰|kPa|MPa|Pa|°C|℃|mmHg/.test(item.text),
      ),
      4,
    );
    const formulaItems = uniqueSentenceItems(
      numeric.length > 0 ? numeric : pickCategory('formula', 3),
      4,
    );
    sections.push({
      heading: '关键数字与口径',
      points:
        formulaItems.length > 0
          ? formulaItems.map((item) => makePoint(item))
          : [makePoint(firstItem, `资料未含显式数字；首句口径：${firstItem.text}`)],
    });
    const nextItems = uniqueSentenceItems(
      sentences.filter((item) =>
        /缺口|缺失|缺少|尚未|尚无|待|需|核对|复核|继续|观测|下一步|建议/.test(item.text),
      ),
      3,
    );
    sections.push({
      heading: '下一步',
      points: (nextItems.length > 0 ? nextItems : [pickCategory('gap', 1)[0] ?? firstItem]).map(
        (item) => makePoint(item),
      ),
    });
    summary = overview[0]?.text ?? '';
  } else {
    // 带练习报告：概览 + 前提/公式辨析 + 缺口提醒 + 可核对练习
    const overview = uniqueSentenceItems(sentences, 2);
    sections.push({
      heading: '学习概览',
      points: overview.map((item) => makePoint(item)),
    });
    const distinction = uniqueSentenceItems(
      [...pickCategory('premise', 2), ...pickCategory('formula', 2)],
      4,
    );
    if (distinction.length > 0) {
      sections.push({
        heading: '前提与公式辨析',
        points: distinction.map((item) => makePoint(item)),
      });
    }
    const gapItems = pickCategory('gap', 2);
    if (gapItems.length > 0) {
      sections.push({
        heading: '缺口提醒',
        points: gapItems.map((item) => makePoint(item)),
      });
    }
    const practiceItems: ReportPracticeItem[] = [];
    const quiz = buildQuiz(docs, chunks, checkedIds, now);
    for (const question of quiz.slice(0, 4)) {
      const citation = question.citation;
      let versioned: Citation | undefined;
      if (citation) {
        const doc = docById.get(citation.docId);
        const chunk = chunkById.get(citation.chunkId);
        versioned =
          doc && chunk
            ? citeVersioned(citeIdx++, doc, chunk, question.explanation || citation.text, options)
            : { ...citation, index: citeIdx++ };
      }
      practiceItems.push({
        id: uid('practice'),
        question: question.stem,
        answer: question.options[question.answer] ?? '',
        explanation: question.explanation,
        citation: versioned,
      });
    }
    if (practiceItems.length === 0) {
      for (const item of uniqueSentenceItems(sentences, 3)) {
        const term = item.chunk.terms.find((t) => t.length >= 2 && item.text.includes(t));
        practiceItems.push({
          id: uid('practice'),
          question: term
            ? `请复述「${term}」在原文中的含义，并说明单位或条件。`
            : `请复述「${item.chunk.heading || item.doc.title}」的原文要点。`,
          answer: item.text,
          explanation: `原文依据：${item.text}`,
          citation: makeCitation(item),
        });
      }
    }
    practice = practiceItems;
    summary = `包含 ${practiceItems.length} 道可回原文核对的练习，覆盖 ${activeDocs.length} 份已勾选资料。`;
  }

  const label = reportLabel(kind);
  return {
    id: uid('report'),
    kind,
    title: `${label} · ${activeDocs[0].title}`,
    createdAt: now,
    provenance,
    ...(model ? { model } : {}),
    summary,
    sections,
    ...(practice ? { practice } : {}),
  };
}
