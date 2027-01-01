// R7-2 逐页讲义与独立可打印单页信息图：本地规则编排、证据索引、离线导出回读校验与阶段任务状态机
// 不调用任何在线模型或网络接口；全部内容取自已勾选资料原文
import {
  citeVersioned,
  classifyOutlineSentence,
  splitSentences,
} from './generators.ts';
import { buildSourceVersionIndex } from './export.ts';
import { formatDateTime, provenanceLabel, uid } from './provenance.ts';
import { sourceRevisionOf } from './sourceAnchor.ts';
import type {
  Chunk,
  Citation,
  Doc,
  HandoutArtifact,
  HandoutBlock,
  HandoutEvidenceEntry,
  HandoutJob,
  HandoutJobKind,
  HandoutJobStage,
  HandoutJobStageState,
  HandoutLayout,
  HandoutPage,
  HandoutProvenance,
  HandoutSelfCheck,
  HandoutTempCopy,
  InfographicArtifact,
  InfographicMetric,
  InfographicPoint,
  WorkspaceState,
} from './types.ts';

export const HANDOUT_LAYOUTS: { id: HandoutLayout; label: string; detail: string }[] = [
  {
    id: 'paper-classic',
    label: '双栏讲义版',
    detail: '页眉主标题、左侧正文、右侧证据索引栏',
  },
  {
    id: 'paper-margin',
    label: '边注工作纸版',
    detail: '左侧批注线、分块正文与页脚核对栏',
  },
];

export const HANDOUT_EXPORT_NOTICE =
  '逐页讲义与单页信息图支持离线 HTML（自包含样式，可离线打开与打印）和 Markdown；不提供 PDF、DOCX、PPTX，也不会靠改后缀伪装格式转换。';

export const HANDOUT_STAGES: HandoutJobStage[] = [
  'collect_sources',
  'compose_pages',
  'layout_check',
  'export_check',
];

const STAGE_LABELS: Record<HandoutJobKind, Record<HandoutJobStage, string>> = {
  handout: {
    collect_sources: '核对已勾选资料与版本索引',
    compose_pages: '按页编排正文与证据角标',
    layout_check: '应用纸本版式并检查裁切',
    export_check: '回读离线导出：中文/来源/单位/标识',
  },
  infographic: {
    collect_sources: '核对已勾选资料与版本索引',
    compose_pages: '抽取单页要点、数字、单位与证据',
    layout_check: '检查单页打印排版与裁切',
    export_check: '回读离线导出：中文/来源/单位/标识',
  },
};

export function handoutLayoutLabel(layout: HandoutLayout): string {
  return HANDOUT_LAYOUTS.find((item) => item.id === layout)?.label ?? HANDOUT_LAYOUTS[0].label;
}

function normalizeLayout(layout: unknown): HandoutLayout {
  return layout === 'paper-margin' ? 'paper-margin' : 'paper-classic';
}

interface SourceSentence {
  text: string;
  doc: Doc;
  chunk: Chunk;
  category: 'premise' | 'formula' | 'gap' | null;
}

function activeSourceSentences(
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
): SourceSentence[] {
  const checked = new Set(checkedIds);
  const activeDocs = docs.filter((doc) => checked.has(doc.id));
  const docById = new Map(activeDocs.map((doc) => [doc.id, doc]));
  const docChunks = chunks.filter((chunk) => docById.has(chunk.docId));
  const nonCsv = docChunks.filter((chunk) => docById.get(chunk.docId)?.type !== 'csv');
  const sourceChunks = nonCsv.length > 0 ? nonCsv : docChunks;
  const result: SourceSentence[] = [];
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
      result.push({
        text: clean,
        doc,
        chunk,
        category: classifyOutlineSentence(clean),
      });
    }
  }
  return result;
}

const NUMERIC_UNIT_RE =
  /\d+(?:\.\d+)?\s*(?:%|‰|°C|℃|kPa|MPa|Pa|mmHg|mm|cm|km|kg|mg|mL|min|分钟|小时|天|条|份|人|次|元)/;

function isNumericSentence(item: SourceSentence): boolean {
  return NUMERIC_UNIT_RE.test(item.text) || item.category === 'formula';
}

const PAGE_PLANS: {
  kicker: string;
  title: string;
  lead: string;
  pick: (sentences: SourceSentence[], variant: number) => SourceSentence[];
}[] = [
  {
    kicker: '第 1 页 · 导读',
    title: '本讲要解决的问题',
    lead: '先用两段原文界定主题与口径，所有角标对应文末证据索引，请对照原文复核。',
    pick: (sentences, variant) => rotatePick(sentences, variant * 2, 2),
  },
  {
    kicker: '第 2 页 · 前提',
    title: '前提、条件与口径',
    lead: '把前提与公式口径单独列出，避免脱离条件直接套用结论。',
    pick: (sentences, variant) =>
      rotatePick(
        sentences.filter(
          (item) =>
            item.category === 'premise' ||
            item.category === 'formula' ||
            /前提|公式|口径|分母|单位/.test(item.text),
        ),
        variant * 2,
        2,
      ),
  },
  {
    kicker: '第 3 页 · 证据',
    title: '关键数字与证据',
    lead: '数字与单位按原文保留，不换算、不补零；缺失字段不改写成零。',
    pick: (sentences, variant) => {
      const measured = sentences.filter(
        (item) => NUMERIC_UNIT_RE.test(item.text) && !/[=×÷]/.test(item.text),
      );
      const numericPool = sentences.filter((item) => NUMERIC_UNIT_RE.test(item.text));
      const pool =
        measured.length >= 2
          ? measured
          : numericPool.length >= 2
            ? numericPool
            : sentences.filter(isNumericSentence);
      return rotatePick(pool, variant * 2, 2);
    },
  },
  {
    kicker: '第 4 页 · 辨析',
    title: '易错点与待补缺口',
    lead: '把缺口与易混辨析放到最后一页，便于回原文核对后再作答。',
    pick: (sentences, variant) => {
      const gapPool = sentences.filter(
        (item) => item.category === 'gap' || /缺口|缺失|缺少|尚无|待补|待确认/.test(item.text),
      );
      const pool = gapPool.length >= 2 ? gapPool : sentences;
      return rotatePick(pool, variant * 2, 2);
    },
  },
];

function rotatePick<T>(pool: T[], offset: number, count: number): T[] {
  if (pool.length === 0) return [];
  const start = ((offset % pool.length) + pool.length) % pool.length;
  const result: T[] = [];
  for (let i = 0; i < Math.min(count, pool.length); i += 1) {
    result.push(pool[(start + i) % pool.length]);
  }
  return result;
}

function buildPageBlocks(
  items: SourceSentence[],
  pageNo: number,
  startCite: number,
): { blocks: HandoutBlock[]; nextCite: number } {
  let citeIndex = startCite;
  const blocks: HandoutBlock[] = items.map((item, index) => {
    const citation = citeVersioned(citeIndex++, item.doc, item.chunk, item.text);
    const heading =
      item.chunk.heading?.trim() ||
      (item.category === 'premise'
        ? '前提'
        : item.category === 'formula'
          ? '口径'
          : item.category === 'gap'
            ? '缺口'
            : `要点 ${index + 1}`);
    return {
      id: `hb-${pageNo}-${index + 1}`,
      heading: heading.slice(0, 28),
      body: item.text,
      citation,
    };
  });
  return { blocks, nextCite: citeIndex };
}

function renumberPages(
  pages: HandoutPage[],
  docs: Doc[],
): { pages: HandoutPage[]; evidence: HandoutEvidenceEntry[] } {
  let nextIndex = 1;
  const citations: Citation[] = [];
  const renumbered = pages.map((page, pageIdx) => ({
    ...page,
    pageNo: pageIdx + 1,
    blocks: page.blocks.map((block) => {
      if (!block.citation) return { ...block };
      const citation: Citation = {
        ...block.citation,
        index: nextIndex++,
        ...(block.citation.snapshot
          ? { snapshot: { ...block.citation.snapshot } }
          : {}),
      };
      citations.push(citation);
      return { ...block, citation };
    }),
  }));
  const evidence: HandoutEvidenceEntry[] = buildSourceVersionIndex(citations, docs).map(
    (entry) => ({ ...entry }),
  );
  return { pages: renumbered, evidence };
}

function buildSinglePage(
  planIndex: number,
  variant: number,
  sentences: SourceSentence[],
  startCite: number,
  pageId?: string,
): { page: HandoutPage; nextCite: number } {
  const plan = PAGE_PLANS[planIndex] ?? PAGE_PLANS[0];
  const picked = plan.pick(sentences, variant);
  const { blocks, nextCite } = buildPageBlocks(picked, planIndex + 1, startCite);
  return {
    page: {
      id: pageId ?? `handout-page-${planIndex + 1}`,
      pageNo: planIndex + 1,
      kicker: plan.kicker,
      title: plan.title,
      lead: plan.lead,
      blocks,
      ...(variant > 0 ? { redoCount: variant } : {}),
    },
    nextCite,
  };
}

export interface HandoutBuildOptions {
  now?: number;
  id?: string;
  title?: string;
  layout?: HandoutLayout;
  provenance?: HandoutProvenance;
}

export function buildHandoutArtifact(
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
  options: HandoutBuildOptions = {},
): HandoutArtifact | null {
  if (!Array.isArray(checkedIds) || checkedIds.length === 0) return null;
  const sentences = activeSourceSentences(docs, chunks, checkedIds);
  if (sentences.length === 0) return null;
  const checked = new Set(checkedIds);
  const activeDocs = docs.filter((doc) => checked.has(doc.id));
  if (activeDocs.length === 0) return null;
  const now = options.now ?? Date.now();
  let cite = 1;
  const rawPages: HandoutPage[] = [];
  for (let i = 0; i < PAGE_PLANS.length; i += 1) {
    const built = buildSinglePage(i, 0, sentences, cite);
    cite = built.nextCite;
    rawPages.push(built.page);
  }
  const { pages, evidence } = renumberPages(rawPages, activeDocs);
  return {
    id: options.id ?? uid('handout'),
    title: options.title?.trim() || `逐页讲义 · ${activeDocs[0].title}`,
    subtitle: `据 ${activeDocs.length} 份已勾选资料 · 本地规则编排 · 共 ${pages.length} 页`,
    createdAt: now,
    updatedAt: now,
    provenance: options.provenance ?? 'local_compose',
    layout: normalizeLayout(options.layout),
    pages,
    evidence,
    checkedDocIds: [...checkedIds],
  };
}

export function editHandoutTitle(
  handout: HandoutArtifact,
  title: string,
  now = Date.now(),
): HandoutArtifact {
  return { ...handout, title, updatedAt: now, selfCheck: undefined };
}

export function editHandoutPage(
  handout: HandoutArtifact,
  pageId: string,
  patch: Partial<Pick<HandoutPage, 'title' | 'lead' | 'kicker'>>,
  now = Date.now(),
): HandoutArtifact {
  return {
    ...handout,
    pages: handout.pages.map((page) =>
      page.id === pageId
        ? {
            ...page,
            ...(typeof patch.title === 'string' ? { title: patch.title } : {}),
            ...(typeof patch.lead === 'string' ? { lead: patch.lead } : {}),
            ...(typeof patch.kicker === 'string' ? { kicker: patch.kicker } : {}),
          }
        : page,
    ),
    updatedAt: now,
    selfCheck: undefined,
  };
}

export function editHandoutBlock(
  handout: HandoutArtifact,
  pageId: string,
  blockId: string,
  patch: Partial<Pick<HandoutBlock, 'heading' | 'body'>>,
  now = Date.now(),
): HandoutArtifact {
  return {
    ...handout,
    pages: handout.pages.map((page) =>
      page.id === pageId
        ? {
            ...page,
            blocks: page.blocks.map((block) =>
              block.id === blockId
                ? {
                    ...block,
                    ...(typeof patch.heading === 'string' ? { heading: patch.heading } : {}),
                    ...(typeof patch.body === 'string' ? { body: patch.body } : {}),
                    edited: true,
                  }
                : block,
            ),
          }
        : page,
    ),
    updatedAt: now,
    selfCheck: undefined,
  };
}

export function setHandoutLayout(
  handout: HandoutArtifact,
  layout: HandoutLayout,
  now = Date.now(),
): HandoutArtifact {
  return { ...handout, layout: normalizeLayout(layout), updatedAt: now, selfCheck: undefined };
}

export interface HandoutRedoResult {
  ok: boolean;
  handout?: HandoutArtifact;
  message?: string;
}

export function reviseHandoutPage(
  handout: HandoutArtifact,
  pageIndex: number,
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
  now = Date.now(),
): HandoutRedoResult {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= handout.pages.length) {
    return { ok: false, message: '指定的讲义页不存在，无法重做。' };
  }
  const sentences = activeSourceSentences(docs, chunks, checkedIds);
  if (sentences.length === 0) {
    return { ok: false, message: '已勾选资料中没有可重做的原文句子。' };
  }
  const checked = new Set(checkedIds);
  const activeDocs = docs.filter((doc) => checked.has(doc.id));
  const target = handout.pages[pageIndex];
  const variant = (target.redoCount ?? 0) + 1;
  const built = buildSinglePage(pageIndex, variant, sentences, 1, target.id);
  const rawPages = handout.pages.map((page, index) =>
    index === pageIndex ? { ...built.page, redoCount: variant } : page,
  );
  const { pages, evidence } = renumberPages(rawPages, activeDocs);
  return {
    ok: true,
    handout: {
      ...handout,
      pages,
      evidence,
      updatedAt: now,
      selfCheck: undefined,
    },
  };
}

// ============ 单页信息图 ============
const METRIC_RE =
  /(\d+(?:\.\d+)?)\s*(%|‰|°C|℃|kPa|MPa|Pa|mmHg|mm|cm|km|kg|mg|mL|min|分钟|小时|天|条|份|人|次|元)/g;

function metricLabelOf(sentence: string, match: RegExpExecArray, fallback: string): string {
  const before = sentence
    .slice(0, match.index)
    .replace(/[，。；：:、\s]+$/g, '')
    .split(/[，。；：:\n]/)
    .pop()
    ?.trim();
  if (before && before.length >= 2) return before.slice(-12);
  return fallback || '原文指标';
}

export function buildInfographicArtifact(
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
  options: HandoutBuildOptions = {},
): InfographicArtifact | null {
  if (!Array.isArray(checkedIds) || checkedIds.length === 0) return null;
  const sentences = activeSourceSentences(docs, chunks, checkedIds);
  if (sentences.length === 0) return null;
  const checked = new Set(checkedIds);
  const activeDocs = docs.filter((doc) => checked.has(doc.id));
  if (activeDocs.length === 0) return null;
  const now = options.now ?? Date.now();
  let citeIndex = 1;
  const citationBySentence = new Map<string, Citation>();
  const citationFor = (item: SourceSentence): Citation => {
    const key = `${item.doc.id}|${item.chunk.id}|${item.text}`;
    const cached = citationBySentence.get(key);
    if (cached) return cached;
    const citation = citeVersioned(citeIndex++, item.doc, item.chunk, item.text);
    citationBySentence.set(key, citation);
    return citation;
  };
  const takeawayItem =
    sentences.find((item) => item.category === 'premise') ?? sentences[0];
  const takeaway = takeawayItem.text;
  const takeawayCitation = citationFor(takeawayItem);

  const metrics: InfographicMetric[] = [];
  for (const item of sentences) {
    METRIC_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    const citation = citationFor(item);
    const terms = item.chunk.terms ?? [];
    const matchedTerm = terms.find((term) => term.length >= 2 && item.text.includes(term));
    const fallbackLabel = matchedTerm || item.chunk.heading || item.doc.title;
    while ((match = METRIC_RE.exec(item.text)) && metrics.length < 7) {
      const value = match[1];
      const unit = match[2];
      const label = metricLabelOf(item.text, match, fallbackLabel);
      const duplicate = metrics.some(
        (metric) => metric.value === value && metric.unit === unit && metric.label === label,
      );
      if (duplicate) continue;
      metrics.push({
        id: `info-metric-${metrics.length + 1}`,
        label,
        value,
        unit,
        note: item.text,
        citation,
      });
    }
    if (metrics.length >= 7) break;
  }

  const pointItems: SourceSentence[] = [];
  const pointSeen = new Set<string>();
  for (const item of sentences) {
    if (pointItems.length >= 3) break;
    if (item.text === takeaway) continue;
    if (pointSeen.has(item.text)) continue;
    if (item.category === 'premise' || item.category === 'gap' || item.category === 'formula') {
      pointItems.push(item);
      pointSeen.add(item.text);
    }
  }
  for (const item of sentences) {
    if (pointItems.length >= 3) break;
    if (item.text === takeaway || pointSeen.has(item.text)) continue;
    pointItems.push(item);
    pointSeen.add(item.text);
  }
  const points: InfographicPoint[] = pointItems.map((item, index) => ({
    id: `info-point-${index + 1}`,
    heading:
      item.category === 'premise'
        ? '前提'
        : item.category === 'formula'
          ? '口径'
          : item.category === 'gap'
            ? '缺口'
            : item.chunk.heading || `要点 ${index + 1}`,
    text: item.text,
    citation: citationFor(item),
  }));

  const citations: Citation[] = [takeawayCitation];
  for (const metric of metrics) citations.push(metric.citation);
  for (const point of points) citations.push(point.citation);
  const evidence: HandoutEvidenceEntry[] = buildSourceVersionIndex(citations, activeDocs).map(
    (entry) => ({ ...entry }),
  );

  return {
    id: options.id ?? uid('infographic'),
    title: options.title?.trim() || `单页信息图 · ${activeDocs[0].title}`,
    subtitle: `据 ${activeDocs.length} 份已勾选资料 · 单页可打印 · 本地规则编排`,
    createdAt: now,
    updatedAt: now,
    provenance: options.provenance ?? 'local_compose',
    takeaway,
    takeawayCitation,
    metrics,
    points,
    evidence,
    checkedDocIds: [...checkedIds],
  };
}

// ============ 导出与回读校验 ============
export interface ExportCheckResult {
  ok: boolean;
  checks: {
    chinese: boolean;
    sources: boolean;
    units: boolean;
    provenance: boolean;
    clipping: boolean;
  };
  issues: string[];
}

export interface PreparedExport {
  ok: boolean;
  filename: string;
  html: string;
  markdown: string;
  check: ExportCheckResult;
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function compact(value: string): string {
  return String(value ?? '').replace(/\s+/g, '');
}

function plainTextOfHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function safeFilename(title: string, fallback: string): string {
  const cleaned = title.replace(/[\\/:*?"<>|\s·]+/g, '_').slice(0, 40);
  return cleaned || fallback;
}

export function handoutProvenanceMark(
  provenance: HandoutArtifact['provenance'],
  createdAt: number,
): string[] {
  return [
    `来源标识：${provenanceLabel(provenance, { createdAt })}`,
    `生成标识：艾老师 · ${provenance === 'live_ai' ? 'AI 生成' : provenance === 'preset' ? '预制演示' : '本地规则编排'} · 未调用在线模型`,
    `生成时间：${formatDateTime(createdAt)}`,
  ];
}

function lineUnits(text: string, charsPerLine: number): number {
  const paragraphs = String(text ?? '')
    .replace(/\r/g, '')
    .split('\n');
  return paragraphs.reduce(
    (sum, paragraph) =>
      sum + Math.max(1, Math.ceil(Math.max(1, paragraph.trim().length) / charsPerLine)),
    0,
  );
}

const HANDOUT_PAGE_BUDGET = 24;

export function estimateHandoutPageUnits(page: HandoutPage, layout: HandoutLayout): number {
  const charsPerLine = layout === 'paper-classic' ? 28 : 32;
  let units = 3;
  units += lineUnits(page.kicker, 20);
  units += lineUnits(page.title, 18);
  units += lineUnits(page.lead, charsPerLine);
  for (const block of page.blocks) {
    units += 1;
    units += lineUnits(block.heading, 18);
    units += lineUnits(block.body, charsPerLine);
    units += 1;
  }
  units += 2;
  return units;
}

export function checkHandoutClipping(handout: HandoutArtifact): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  const layout = normalizeLayout(handout.layout);
  for (const page of handout.pages) {
    const units = estimateHandoutPageUnits(page, layout);
    if (units > HANDOUT_PAGE_BUDGET) {
      issues.push(
        `第 ${page.pageNo} 页内容预计占 ${units} 行单位，超出单页可打印上限 ${HANDOUT_PAGE_BUDGET}，请精简后再导出。`,
      );
    }
  }
  if (handout.evidence.length > 24) {
    issues.push(`证据索引共 ${handout.evidence.length} 条，超过单页索引核对上限 24 条，请精简来源。`);
  }
  return { ok: issues.length === 0, issues };
}

const INFO_BUDGET = 44;

export function estimateInfographicUnits(info: InfographicArtifact): number {
  let units = 3;
  units += lineUnits(info.title, 20);
  units += lineUnits(info.subtitle, 34);
  units += 1;
  units += lineUnits(info.takeaway, 30);
  units += 1;
  const rows = Math.ceil(info.metrics.length / 2);
  units += rows * 4;
  for (const point of info.points) {
    units += 1 + lineUnits(point.text, 36);
  }
  units += 3;
  units += 2;
  return units;
}

export function checkInfographicFit(info: InfographicArtifact): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  const units = estimateInfographicUnits(info);
  if (units > INFO_BUDGET) {
    issues.push(
      `单页信息图预计占 ${units} 行单位，超出单页可打印上限 ${INFO_BUDGET}，请减少指标或要点后再导出。`,
    );
  }
  return { ok: issues.length === 0, issues };
}

function formatEvidenceLine(entry: HandoutEvidenceEntry): string {
  const version = entry.revisionNo > 0 ? `v${entry.revisionNo}` : 'v未记录';
  const locator = entry.locator || entry.heading || '未定位';
  return `[${entry.index}] 《${entry.docTitle}》 · ${version} · revisionId ${entry.revisionId || '未记录'} · 类型 ${entry.docType ?? '未知'} · 章节 ${entry.heading || '无'} · 段落 ${entry.chunkId || '无'} · ${locator}`;
}

function handoutExportCss(layout: HandoutLayout): string {
  const layoutClass = layout === 'paper-margin' ? 'paper-margin' : 'paper-classic';
  return `
@page { size: A4; margin: 12mm; }
* { box-sizing: border-box; }
body { margin: 0; background: #F6F3EC; color: #1E1C19; font-family: "Noto Serif SC", "Source Han Serif SC", "SimSun", serif; font-size: 14px; line-height: 1.75; text-align: left; }
.toolbar-note { padding: 10px 14px; border-bottom: 1px solid #CFC7B8; font-family: "Noto Sans SC", "Microsoft YaHei UI", sans-serif; font-size: 12.5px; }
.sheet { width: 186mm; min-height: 273mm; margin: 10mm auto; padding: 12mm; background: #FCFAF5; border: 1px solid #CFC7B8; page-break-after: always; break-after: page; }
.sheet:last-child { page-break-after: auto; break-after: auto; }
.kicker { font-family: "Noto Sans SC", "Microsoft YaHei UI", sans-serif; font-size: 12.5px; color: #55504A; }
h1 { margin: 4px 0 6px; font-size: 24px; line-height: 1.35; font-weight: 600; overflow-wrap: anywhere; }
.subtitle { margin: 0 0 10px; font-family: "Noto Sans SC", "Microsoft YaHei UI", sans-serif; font-size: 12.5px; color: #55504A; }
.lead { margin: 0 0 12px; padding: 8px 10px; background: #EFEBE2; border-left: 2px solid #2D5B88; overflow-wrap: anywhere; }
.paper-classic .page-grid { display: grid; grid-template-columns: minmax(0, 1fr) 48mm; gap: 6mm; align-items: start; }
.paper-margin .page-grid { display: block; padding-left: 6mm; border-left: 2px solid #847B6C; }
.block { margin: 0 0 12px; overflow-wrap: anywhere; }
.block h3 { margin: 0 0 2px; font-size: 15px; line-height: 1.5; font-weight: 600; }
.block p { margin: 0; font-size: 14px; line-height: 1.8; overflow-wrap: anywhere; }
.cite { font-family: "JetBrains Mono", "Consolas", monospace; font-size: 12px; color: #2D5B88; }
.edited { font-family: "Noto Sans SC", "Microsoft YaHei UI", sans-serif; font-size: 12px; color: #79510E; }
.evidence-rail, .evidence-foot { margin-top: 8px; padding-top: 8px; border-top: 1px solid #E3DDD1; font-family: "Noto Sans SC", "Microsoft YaHei UI", sans-serif; font-size: 12px; line-height: 1.55; color: #55504A; overflow-wrap: anywhere; }
.evidence-rail h4, .evidence-foot h4 { margin: 0 0 4px; font-size: 12.5px; color: #1E1C19; }
.evidence-rail ol, .evidence-foot ol { margin: 0; padding-left: 16px; }
.index-table { width: 100%; border-collapse: collapse; font-family: "Noto Sans SC", "Microsoft YaHei UI", sans-serif; font-size: 12px; line-height: 1.55; }
.index-table th, .index-table td { padding: 5px 6px; border-bottom: 1px solid #E3DDD1; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
.export-footer { margin-top: 12px; padding-top: 8px; border-top: 1px solid #CFC7B8; font-family: "Noto Sans SC", "Microsoft YaHei UI", sans-serif; font-size: 12px; color: #55504A; overflow-wrap: anywhere; }
@media print { body { background: #FCFAF5; } .toolbar-note { display: none; } .sheet { margin: 0; border: none; width: auto; min-height: auto; padding: 0; } }
`;
}

export function renderHandoutOfflineHtml(handout: HandoutArtifact): string {
  const layout = normalizeLayout(handout.layout);
  const layoutClass = layout === 'paper-margin' ? 'layout-paper-margin' : 'layout-paper-classic';
  const marks = handoutProvenanceMark(handout.provenance, handout.createdAt);
  const citationIndexByBlock = new Map<string, number>();
  const pagesHtml = handout.pages
    .map((page) => {
      const pageEntries: HandoutEvidenceEntry[] = [];
      const blocksHtml = page.blocks
        .map((block) => {
          const index = block.citation?.index;
          if (typeof index === 'number') citationIndexByBlock.set(`${page.id}|${block.id}`, index);
          const entry = index !== undefined ? handout.evidence.find((item) => item.index === index) : undefined;
          if (entry && !pageEntries.some((item) => item.index === entry.index)) pageEntries.push(entry);
          const cite = index !== undefined ? `<sup class="cite">[${index}]</sup>` : '';
          const edited = block.edited ? ' <span class="edited">（已手改）</span>' : '';
          return `<article class="block" data-block-id="${escapeHtml(block.id)}"><h3>${escapeHtml(block.heading)}${edited}</h3><p>${escapeHtml(block.body)}${cite}</p></article>`;
        })
        .join('');
      const railHtml =
        pageEntries.length > 0
          ? `<aside class="${layout === 'paper-margin' ? 'evidence-foot' : 'evidence-rail'}"><h4>本页证据索引</h4><ol>${pageEntries
              .map(
                (entry) =>
                  `<li value="${entry.index}">[${entry.index}] 《${escapeHtml(entry.docTitle)}》 v${entry.revisionNo} · ${escapeHtml(entry.revisionId)} · ${escapeHtml(entry.locator || entry.heading)}</li>`,
              )
              .join('')}</ol></aside>`
          : '';
      return `<section class="sheet page-${page.pageNo} ${layoutClass}" data-page-no="${page.pageNo}"><div class="kicker">${escapeHtml(page.kicker)} · 第 ${page.pageNo} 页</div><h1>${escapeHtml(page.title)}</h1><p class="subtitle">${escapeHtml(handout.subtitle ?? '')} · 版式：${escapeHtml(handoutLayoutLabel(layout))}</p><p class="lead">${escapeHtml(page.lead)}</p><div class="page-grid"><div class="main-col">${blocksHtml}</div>${railHtml}</div></section>`;
    })
    .join('');
  const indexRows = handout.evidence
    .map(
      (entry) =>
        `<tr><td>[${entry.index}]</td><td>《${escapeHtml(entry.docTitle)}》</td><td>v${entry.revisionNo}</td><td>${escapeHtml(entry.revisionId)}</td><td>${escapeHtml(entry.docType ?? '未知')}</td><td>${escapeHtml(entry.locator || entry.heading)}</td><td>${escapeHtml(entry.quote ?? '')}</td></tr>`,
    )
    .join('');
  const marksHtml = marks.map((line) => `<div>${escapeHtml(line)}</div>`).join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(handout.title)}</title>
<style>${handoutExportCss(layout)}</style>
</head>
<body>
<div class="toolbar-note">${escapeHtml(HANDOUT_EXPORT_NOTICE)}</div>
<h1 style="width:186mm;margin:10mm auto 0;padding:0 12mm;">${escapeHtml(handout.title)}</h1>
<div style="width:186mm;margin:0 auto 6mm;padding:0 12mm;" class="subtitle">${escapeHtml(handout.subtitle ?? '')} · 版式：${escapeHtml(handoutLayoutLabel(layout))} · 更新：${formatDateTime(handout.updatedAt)}</div>
${pagesHtml}
<section class="sheet evidence-sheet ${layoutClass}" data-evidence-index="true"><div class="kicker">证据索引</div><h1>引用与来源版本索引</h1><p class="lead">以下条目与正文角标 [n] 一一对应，保留资料标题、版次、revisionId、段落定位与原文摘录。</p><table class="index-table"><thead><tr><th>角标</th><th>资料</th><th>版次</th><th>revisionId</th><th>类型</th><th>定位</th><th>原文摘录</th></tr></thead><tbody>${indexRows}</tbody></table></section>
<footer class="export-footer" style="width:186mm;margin:0 auto 10mm;padding:0 12mm;">${marksHtml}<div>导出格式：${escapeHtml(HANDOUT_EXPORT_NOTICE)}</div></footer>
</body>
</html>`;
}

export function serializeHandoutMarkdown(handout: HandoutArtifact): string {
  const layout = normalizeLayout(handout.layout);
  const lines: string[] = [
    `# ${handout.title}`,
    '',
    ...handoutProvenanceMark(handout.provenance, handout.createdAt).map((line) => `> ${line}`),
    `> 纸本版式：${handoutLayoutLabel(layout)} · 更新：${formatDateTime(handout.updatedAt)}`,
    `> 导出格式：${HANDOUT_EXPORT_NOTICE}`,
    '',
  ];
  for (const page of handout.pages) {
    lines.push(`## 第 ${page.pageNo} 页 · ${page.title}`, '');
    lines.push(`> ${page.kicker}`, `> ${page.lead}`, '');
    for (const block of page.blocks) {
      const cite = block.citation ? ` [${block.citation.index}]` : '';
      const edited = block.edited ? '（已手改）' : '';
      lines.push(`- **${block.heading}**${edited}：${block.body}${cite}`);
    }
    const pageEntries = handout.evidence.filter((entry) =>
      page.blocks.some((block) => block.citation?.index === entry.index),
    );
    if (pageEntries.length > 0) {
      lines.push('', '本页证据：');
      for (const entry of pageEntries) {
        lines.push(`- [${entry.index}] 《${entry.docTitle}》 v${entry.revisionNo} · ${entry.revisionId} · ${entry.locator || entry.heading}`);
      }
    }
    lines.push('');
  }
  lines.push('## 证据索引', '');
  for (const entry of handout.evidence) lines.push(formatEvidenceLine(entry));
  lines.push('', `> ${HANDOUT_EXPORT_NOTICE}`, '');
  return lines.join('\n');
}

export function serializeInfographicMarkdown(info: InfographicArtifact): string {
  const lines: string[] = [
    `# ${info.title}`,
    '',
    ...handoutProvenanceMark(info.provenance, info.createdAt).map((line) => `> ${line}`),
    `> ${info.subtitle} · 更新：${formatDateTime(info.updatedAt)}`,
    `> 导出格式：${HANDOUT_EXPORT_NOTICE}`,
    '',
    `## 一句话结论`,
    '',
    `${info.takeaway}${info.takeawayCitation ? ` [${info.takeawayCitation.index}]` : ''}`,
    '',
    '## 关键指标',
    '',
  ];
  if (info.metrics.length === 0) {
    lines.push('- 资料未检出带单位数字，本页不虚构指标。');
  } else {
    for (const metric of info.metrics) {
      lines.push(
        `- **${metric.label}**：${metric.value} ${metric.unit} [${metric.citation.index}] —— ${metric.note}`,
      );
    }
  }
  lines.push('', '## 要点', '');
  for (const point of info.points) {
    lines.push(`- **${point.heading}**：${point.text} [${point.citation.index}]`);
  }
  lines.push('', '## 证据索引', '');
  for (const entry of info.evidence) lines.push(formatEvidenceLine(entry));
  lines.push('', `> ${HANDOUT_EXPORT_NOTICE}`, '');
  return lines.join('\n');
}

function uniqueCitationIndices(citations: Array<Citation | undefined>): number[] {
  const set = new Set<number>();
  for (const citation of citations) {
    if (citation && typeof citation.index === 'number') set.add(citation.index);
  }
  return [...set].sort((a, b) => a - b);
}

function sourceChecksPass(
  html: string,
  plain: string,
  evidence: HandoutEvidenceEntry[],
  usedIndices: number[],
): boolean {
  if (evidence.length === 0) return false;
  if (!usedIndices.every((index) => evidence.some((entry) => entry.index === index))) return false;
  for (const entry of evidence) {
    if (!compact(plain).includes(compact(entry.docTitle))) return false;
    if (!compact(plain).includes(compact(entry.revisionId))) return false;
    if (!compact(plain).includes(compact(entry.locator || entry.heading))) return false;
    if (entry.quote && !compact(plain).includes(compact(entry.quote))) return false;
    if (!plain.includes(`[${entry.index}]`) && !html.includes(`[${entry.index}]`)) return false;
  }
  return true;
}

function unitTokensOf(text: string): string[] {
  const regex =
    /\d+(?:\.\d+)?\s*(?:%|‰|°C|℃|kPa|MPa|Pa|mmHg|mm|cm|km|kg|mg|mL|min|分钟|小时|天|条|份|人|次|元)/g;
  return text.match(regex) ?? [];
}

function unitsChecksPass(plain: string, evidence: HandoutEvidenceEntry[], metricPairs: string[]): boolean {
  const compactPlain = compact(plain);
  const expected = new Set<string>();
  for (const entry of evidence) {
    for (const token of unitTokensOf(entry.quote ?? '')) expected.add(compact(token));
  }
  for (const pair of metricPairs) expected.add(compact(pair));
  for (const token of expected) {
    if (!compactPlain.includes(token)) return false;
  }
  return true;
}

function provenanceChecksPass(
  plain: string,
  provenance: HandoutArtifact['provenance'],
  createdAt: number,
): boolean {
  const expected = [
    '生成标识',
    '来源标识',
    provenanceLabel(provenance, { createdAt }),
    ...(provenance === 'local_compose' || provenance === 'preset' ? ['未调用在线模型'] : []),
    ...(provenance === 'preset' ? ['生成标识：艾老师 · 预制演示'] : []),
    '不提供 PDF',
  ];
  return expected.every((token) => plain.includes(token));
}

function chineseChecksPass(html: string, plain: string, title: string): boolean {
  if (!html.includes('<meta charset="utf-8">')) return false;
  if (html.includes('\uFFFD')) return false;
  const chinese = plain.match(/[\u4e00-\u9fff]/g) ?? [];
  if (chinese.length < 20) return false;
  return compact(plain).includes(compact(title));
}

function baseIssues(prefix: string, checks: ExportCheckResult['checks']): string[] {
  const issues: string[] = [];
  if (!checks.chinese) issues.push(`${prefix}中文/编码检查未通过：疑似乱码或缺少中文标题。`);
  if (!checks.sources) issues.push(`${prefix}来源检查未通过：角标与证据索引、来源版本或原文摘录不一致。`);
  if (!checks.units) issues.push(`${prefix}单位检查未通过：原文数值/单位未在导出中完整保留。`);
  if (!checks.provenance) issues.push(`${prefix}生成标识检查未通过：缺少来源/生成标识或格式边界说明。`);
  if (!checks.clipping) issues.push(`${prefix}裁切检查未通过：内容超出可打印范围或存在裁剪风险。`);
  return issues;
}

export function inspectHandoutOfflineExport(
  handout: HandoutArtifact,
  overrideHtml?: string,
): ExportCheckResult {
  const html = overrideHtml ?? renderHandoutOfflineHtml(handout);
  const plain = plainTextOfHtml(html);
  const usedCitations = handout.pages.flatMap((page) =>
    page.blocks.map((block) => block.citation),
  );
  const usedIndices = uniqueCitationIndices(usedCitations);
  const clippingSpec = checkHandoutClipping(handout);
  const checks = {
    chinese: chineseChecksPass(html, plain, handout.title),
    sources: sourceChecksPass(html, plain, handout.evidence, usedIndices),
    units: unitsChecksPass(plain, handout.evidence, []),
    provenance: provenanceChecksPass(plain, handout.provenance, handout.createdAt),
    clipping:
      clippingSpec.ok &&
      html.includes('@page') &&
      !/overflow\s*:\s*hidden/i.test(html),
  };
  const issues = [...clippingSpec.issues, ...baseIssues('逐页讲义', checks)];
  return { ok: Object.values(checks).every(Boolean), checks, issues };
}

export function prepareHandoutOfflineExport(handout: HandoutArtifact): PreparedExport {
  const html = renderHandoutOfflineHtml(handout);
  const markdown = serializeHandoutMarkdown(handout);
  const check = inspectHandoutOfflineExport(handout, html);
  return {
    ok: check.ok,
    filename: `${safeFilename(handout.title, '逐页讲义')}.html`,
    html,
    markdown,
    check,
  };
}

function infographicCss(): string {
  return `
@page { size: A4; margin: 10mm; }
* { box-sizing: border-box; }
body { margin: 0; background: #F6F3EC; color: #1E1C19; font-family: "Noto Sans SC", "Microsoft YaHei UI", sans-serif; font-size: 14px; line-height: 1.65; text-align: left; }
.info-sheet { width: 190mm; min-height: 277mm; margin: 8mm auto; padding: 10mm; background: #FCFAF5; border: 1px solid #CFC7B8; }
.info-head { padding-bottom: 8px; border-bottom: 2px solid #1E1C19; margin-bottom: 10px; }
.info-kicker { font-size: 12px; color: #55504A; letter-spacing: 0.04em; }
.info-title { margin: 4px 0 4px; font-family: "Noto Serif SC", "SimSun", serif; font-size: 26px; line-height: 1.35; font-weight: 600; overflow-wrap: anywhere; }
.info-subtitle { margin: 0; font-size: 12.5px; color: #55504A; overflow-wrap: anywhere; }
.info-takeaway { margin: 0 0 12px; padding: 10px 12px; background: #EFEBE2; border-left: 2px solid #2D5B88; font-family: "Noto Serif SC", "SimSun", serif; font-size: 16px; line-height: 1.75; overflow-wrap: anywhere; }
.info-metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 12px; margin: 0 0 12px; }
.info-metric { padding: 8px 10px; border: 1px solid #E3DDD1; background: #F6F3EC; overflow-wrap: anywhere; }
.info-metric-label { margin: 0 0 2px; font-size: 12.5px; color: #55504A; }
.info-metric-value { font-family: "JetBrains Mono", "Consolas", monospace; font-size: 30px; line-height: 1.15; font-weight: 600; font-variant-numeric: tabular-nums; color: #1E1C19; }
.info-metric-unit { font-family: "Noto Sans SC", "Microsoft YaHei UI", sans-serif; font-size: 14px; margin-left: 3px; color: #1E1C19; }
.info-metric-note { margin: 3px 0 0; font-size: 12px; line-height: 1.5; color: #55504A; overflow-wrap: anywhere; }
.info-points { margin: 0 0 12px; padding: 0; list-style: none; }
.info-point { margin: 0 0 8px; padding-left: 10px; border-left: 2px solid #CFC7B8; overflow-wrap: anywhere; }
.info-point h2 { margin: 0 0 2px; font-size: 14px; line-height: 1.5; font-weight: 600; }
.info-point p { margin: 0; font-size: 14px; line-height: 1.7; overflow-wrap: anywhere; }
.info-cite { font-family: "JetBrains Mono", "Consolas", monospace; font-size: 12px; color: #2D5B88; }
.info-evidence { padding-top: 8px; border-top: 1px solid #CFC7B8; font-size: 12px; line-height: 1.55; color: #55504A; overflow-wrap: anywhere; }
.info-evidence h2 { margin: 0 0 4px; font-size: 12.5px; color: #1E1C19; }
.info-evidence ol { margin: 0; padding-left: 16px; }
.info-footer { margin-top: 10px; padding-top: 8px; border-top: 1px solid #CFC7B8; font-size: 12px; line-height: 1.55; color: #55504A; overflow-wrap: anywhere; }
@media print { body { background: #FCFAF5; } .info-sheet { margin: 0; border: none; width: auto; min-height: auto; padding: 0; } }
`;
}

export function renderInfographicOfflineHtml(info: InfographicArtifact): string {
  const metricsHtml =
    info.metrics.length > 0
      ? `<div class="info-metrics">${info.metrics
          .map(
            (metric) =>
              `<div class="info-metric" data-metric="${escapeHtml(metric.id)}"><p class="info-metric-label">${escapeHtml(metric.label)}</p><div><span class="info-metric-value">${escapeHtml(metric.value)}</span><span class="info-metric-unit">${escapeHtml(metric.unit)}</span><sup class="info-cite">[${metric.citation.index}]</sup></div><p class="info-metric-note">${escapeHtml(metric.note)}</p></div>`,
          )
          .join('')}</div>`
      : `<p class="info-takeaway">资料未检出带单位数字，本页不虚构指标。</p>`;
  const pointsHtml = info.points
    .map(
      (point) =>
        `<li class="info-point"><h2>${escapeHtml(point.heading)}</h2><p>${escapeHtml(point.text)}<sup class="info-cite">[${point.citation.index}]</sup></p></li>`,
    )
    .join('');
  const evidenceHtml = info.evidence
    .map(
      (entry) =>
        `<li>[${entry.index}] 《${escapeHtml(entry.docTitle)}》 v${entry.revisionNo} · revisionId ${escapeHtml(entry.revisionId)} · ${escapeHtml(entry.locator || entry.heading)} · ${escapeHtml(entry.quote ?? '')}</li>`,
    )
    .join('');
  const marksHtml = handoutProvenanceMark(info.provenance, info.createdAt)
    .map((line) => `<div>${escapeHtml(line)}</div>`)
    .join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(info.title)}</title>
<style>${infographicCss()}</style>
</head>
<body>
<article class="info-sheet" data-info-sheet="true">
<header class="info-head"><div class="info-kicker">独立单页信息图 · 可打印</div><h1 class="info-title">${escapeHtml(info.title)}</h1><p class="info-subtitle">${escapeHtml(info.subtitle)} · 更新：${formatDateTime(info.updatedAt)}</p></header>
<p class="info-takeaway">${escapeHtml(info.takeaway)}${info.takeawayCitation ? `<sup class="info-cite">[${info.takeawayCitation.index}]</sup>` : ''}</p>
${metricsHtml}
<ul class="info-points">${pointsHtml}</ul>
<section class="info-evidence"><h2>证据索引</h2><ol>${evidenceHtml}</ol></section>
<footer class="info-footer">${marksHtml}<div>导出格式：${escapeHtml(HANDOUT_EXPORT_NOTICE)}</div></footer>
</article>
</body>
</html>`;
}

export function inspectInfographicOfflineExport(
  info: InfographicArtifact,
  overrideHtml?: string,
): ExportCheckResult {
  const html = overrideHtml ?? renderInfographicOfflineHtml(info);
  const plain = plainTextOfHtml(html);
  const usedIndices = uniqueCitationIndices([
    info.takeawayCitation,
    ...info.metrics.map((metric) => metric.citation),
    ...info.points.map((point) => point.citation),
  ]);
  const clippingSpec = checkInfographicFit(info);
  const metricPairs = info.metrics.map((metric) => `${metric.value}${metric.unit}`);
  const checks = {
    chinese: chineseChecksPass(html, plain, info.title),
    sources: sourceChecksPass(html, plain, info.evidence, usedIndices),
    units: unitsChecksPass(plain, info.evidence, metricPairs),
    provenance: provenanceChecksPass(plain, info.provenance, info.createdAt),
    clipping:
      clippingSpec.ok &&
      html.includes('@page') &&
      html.includes('info-sheet') &&
      !/overflow\s*:\s*hidden/i.test(html),
  };
  const issues = [...clippingSpec.issues, ...baseIssues('单页信息图', checks)];
  return { ok: Object.values(checks).every(Boolean), checks, issues };
}

export function prepareInfographicOfflineExport(info: InfographicArtifact): PreparedExport {
  const html = renderInfographicOfflineHtml(info);
  const markdown = serializeInfographicMarkdown(info);
  const check = inspectInfographicOfflineExport(info, html);
  return {
    ok: check.ok,
    filename: `${safeFilename(info.title, '单页信息图')}.html`,
    html,
    markdown,
    check,
  };
}

// ============ 真实阶段任务、临时副本、取消/续做/删除 ============
export function createHandoutJobRecord(
  kind: HandoutJobKind,
  checkedDocIds: string[],
  options: { now?: number; notebookId?: string; title?: string } = {},
): { job: HandoutJob; tempCopy: HandoutTempCopy } {
  const now = options.now ?? Date.now();
  const jobId = uid('hjob');
  const tempId = uid('htemp');
  const title = options.title?.trim() || (kind === 'handout' ? '逐页讲义' : '单页信息图');
  const stages: HandoutJobStageState[] = HANDOUT_STAGES.map((stage) => ({
    stage,
    label: STAGE_LABELS[kind][stage],
    status: 'pending',
  }));
  return {
    job: {
      id: jobId,
      kind,
      title,
      notebookId: options.notebookId ?? '',
      status: 'queued',
      stages,
      currentStageIndex: 0,
      createdAt: now,
      updatedAt: now,
      tempCopyId: tempId,
      cancelRequested: false,
    },
    tempCopy: {
      id: tempId,
      jobId,
      kind,
      checkedDocIds: [...checkedDocIds],
      completedStages: [],
      partialHandout: null,
      partialInfographic: null,
      createdAt: now,
      updatedAt: now,
    },
  };
}

export interface HandoutStageOutcome {
  ok: boolean;
  job: HandoutJob;
  tempCopy: HandoutTempCopy;
  artifact?: HandoutArtifact | InfographicArtifact;
}

export function runHandoutStage(
  job: HandoutJob,
  tempCopy: HandoutTempCopy,
  docs: Doc[],
  chunks: Chunk[],
  now = Date.now(),
): HandoutStageOutcome {
  if (job.status === 'completed') {
    return {
      ok: true,
      job,
      tempCopy,
      artifact: tempCopy.partialHandout ?? tempCopy.partialInfographic ?? undefined,
    };
  }
  const stageIndex = job.stages.findIndex((stage) => stage.status !== 'done');
  if (stageIndex < 0) {
    const completed: HandoutJob = { ...job, status: 'completed', updatedAt: now };
    return {
      ok: true,
      job: completed,
      tempCopy,
      artifact: tempCopy.partialHandout ?? tempCopy.partialInfographic ?? undefined,
    };
  }
  const stageKey = job.stages[stageIndex].stage;
  let nextTemp: HandoutTempCopy = { ...tempCopy, updatedAt: now };
  let detail = '';
  let failure: string | null = null;
  let artifactOut: HandoutArtifact | InfographicArtifact | undefined;

  const checked = new Set(nextTemp.checkedDocIds);
  const activeDocs = docs.filter((doc) => checked.has(doc.id));
  const activeChunks = chunks.filter((chunk) => checked.has(chunk.docId));

  if (stageKey === 'collect_sources') {
    if (activeDocs.length === 0 || activeChunks.length === 0) {
      failure = '未找到已勾选资料，请先在左侧勾选至少一份资料再生成。';
    } else {
      detail = `已核对 ${activeDocs.length} 份资料 · ${activeChunks.length} 个段落`;
    }
  } else if (stageKey === 'compose_pages') {
    if (activeDocs.length === 0 || activeChunks.length === 0) {
      failure = '已勾选资料为空，无法编排内容。';
    } else if (job.kind === 'handout') {
      const artifact = buildHandoutArtifact(docs, chunks, nextTemp.checkedDocIds, {
        now,
        id: `handout-${job.id}`,
        title: job.title,
        layout: nextTemp.partialHandout?.layout ?? 'paper-classic',
      });
      if (!artifact) {
        failure = '已勾选资料中没有可编排的完整句子。';
      } else {
        nextTemp = { ...nextTemp, partialHandout: artifact };
        detail = `已编排 ${artifact.pages.length} 页 · ${artifact.evidence.length} 条证据索引`;
      }
    } else {
      const artifact = buildInfographicArtifact(docs, chunks, nextTemp.checkedDocIds, {
        now,
        id: `infographic-${job.id}`,
        title: job.title,
      });
      if (!artifact) {
        failure = '已勾选资料中没有可抽取的要点。';
      } else {
        nextTemp = { ...nextTemp, partialInfographic: artifact };
        detail = `已抽取 ${artifact.metrics.length} 个带单位指标 · ${artifact.points.length} 条要点`;
      }
    }
  } else if (stageKey === 'layout_check') {
    if (job.kind === 'handout') {
      const artifact = nextTemp.partialHandout;
      if (!artifact) {
        failure = '缺少临时讲义副本，无法检查版式。';
      } else {
        const layout = normalizeLayout(artifact.layout);
        const normalized: HandoutArtifact = {
          ...artifact,
          layout,
          updatedAt: now,
          selfCheck: undefined,
        };
        const fit = checkHandoutClipping(normalized);
        if (!fit.ok) {
          failure = fit.issues.join('；');
        } else {
          nextTemp = { ...nextTemp, partialHandout: normalized };
          detail = `${normalized.pages.length} 页均通过「${handoutLayoutLabel(layout)}」裁切检查`;
        }
      }
    } else {
      const artifact = nextTemp.partialInfographic;
      if (!artifact) {
        failure = '缺少临时信息图副本，无法检查单页排版。';
      } else {
        const fit = checkInfographicFit(artifact);
        if (!fit.ok) {
          failure = fit.issues.join('；');
        } else {
          nextTemp = { ...nextTemp, partialInfographic: { ...artifact, updatedAt: now, selfCheck: undefined } };
          detail = '单页 A4 打印范围通过裁切检查';
        }
      }
    }
  } else if (stageKey === 'export_check') {
    if (job.kind === 'handout') {
      const artifact = nextTemp.partialHandout;
      if (!artifact) {
        failure = '缺少临时讲义副本，无法回读导出。';
      } else {
        const html = renderHandoutOfflineHtml(artifact);
        const check = inspectHandoutOfflineExport(artifact, html);
        if (!check.ok) {
          failure = `回读校验未通过：${check.issues.join('；')}`;
        } else {
          const finalArtifact: HandoutArtifact = {
            ...artifact,
            updatedAt: now,
            selfCheck: {
              ok: true,
              checkedAt: now,
              checks: check.checks,
              issues: [],
              checkedCount: 5,
            },
          };
          nextTemp = { ...nextTemp, partialHandout: finalArtifact };
          artifactOut = finalArtifact;
          detail = '5 项回读校验通过：中文/来源/单位/生成标识/裁切';
        }
      }
    } else {
      const artifact = nextTemp.partialInfographic;
      if (!artifact) {
        failure = '缺少临时信息图副本，无法回读导出。';
      } else {
        const html = renderInfographicOfflineHtml(artifact);
        const check = inspectInfographicOfflineExport(artifact, html);
        if (!check.ok) {
          failure = `回读校验未通过：${check.issues.join('；')}`;
        } else {
          const finalArtifact: InfographicArtifact = {
            ...artifact,
            updatedAt: now,
            selfCheck: {
              ok: true,
              checkedAt: now,
              checks: check.checks,
              issues: [],
              checkedCount: 5,
            },
          };
          nextTemp = { ...nextTemp, partialInfographic: finalArtifact };
          artifactOut = finalArtifact;
          detail = '5 项回读校验通过：中文/来源/单位/生成标识/裁切';
        }
      }
    }
  }

  if (failure) {
    const failedStages = job.stages.map((stage, index) =>
      index === stageIndex ? { ...stage, status: 'failed' as const, detail: failure ?? undefined } : stage,
    );
    return {
      ok: false,
      job: {
        ...job,
        status: 'failed',
        error: failure,
        stages: failedStages,
        updatedAt: now,
      },
      tempCopy: nextTemp,
    };
  }

  const completedStages = nextTemp.completedStages.includes(stageKey)
    ? nextTemp.completedStages
    : [...nextTemp.completedStages, stageKey];
  const stages = job.stages.map((stage, index) =>
    index === stageIndex ? { ...stage, status: 'done' as const, detail } : stage,
  );
  const isComplete = stages.every((stage) => stage.status === 'done');
  const nextJob: HandoutJob = {
    ...job,
    status: isComplete ? 'completed' : 'running',
    stages,
    currentStageIndex: Math.min(stageIndex + 1, stages.length - 1),
    updatedAt: now,
    error: undefined,
  };
  nextTemp = { ...nextTemp, completedStages, updatedAt: now };
  return {
    ok: true,
    job: nextJob,
    tempCopy: nextTemp,
    artifact: artifactOut ?? (isComplete ? nextTemp.partialHandout ?? nextTemp.partialInfographic ?? undefined : undefined),
  };
}

export function cancelHandoutJobState(
  job: HandoutJob,
  tempCopy: HandoutTempCopy,
  now = Date.now(),
): { job: HandoutJob; tempCopy: HandoutTempCopy } {
  return {
    job: {
      ...job,
      status: 'cancelled',
      cancelRequested: false,
      updatedAt: now,
      stages: job.stages.map((stage) =>
        stage.status === 'running' || stage.status === 'failed'
          ? { ...stage, status: 'pending' as const }
          : stage,
      ),
    },
    tempCopy: { ...tempCopy, updatedAt: now },
  };
}

export function resumeHandoutJobState(job: HandoutJob, now = Date.now()): HandoutJob {
  const stages = job.stages.map((stage) =>
    stage.status === 'running' || stage.status === 'failed'
      ? { ...stage, status: 'pending' as const }
      : stage,
  );
  const firstPending = stages.findIndex((stage) => stage.status !== 'done');
  return {
    ...job,
    status: 'queued',
    cancelRequested: false,
    error: undefined,
    stages,
    currentStageIndex: firstPending < 0 ? Math.max(0, stages.length - 1) : firstPending,
    updatedAt: now,
  };
}

export function deleteHandoutTempCopyState(
  ws: Pick<WorkspaceState, 'handouts' | 'infographics' | 'handoutJobs' | 'handoutTempCopies'>,
  jobId: string,
): Pick<WorkspaceState, 'handouts' | 'infographics' | 'handoutJobs' | 'handoutTempCopies'> {
  const job = (ws.handoutJobs ?? []).find((item) => item.id === jobId);
  const tempId = job?.tempCopyId;
  return {
    handouts: ws.handouts ?? [],
    infographics: ws.infographics ?? [],
    handoutJobs: (ws.handoutJobs ?? []).filter((item) => item.id !== jobId),
    handoutTempCopies: (ws.handoutTempCopies ?? []).filter(
      (item) => item.jobId !== jobId && item.id !== tempId,
    ),
  };
}

export interface NormalizedHandoutState {
  handouts: HandoutArtifact[];
  activeHandoutId: string | null;
  infographics: InfographicArtifact[];
  activeInfographicId: string | null;
  handoutJobs: HandoutJob[];
  handoutTempCopies: HandoutTempCopy[];
}

export function normalizeHandoutState(
  raw: Partial<WorkspaceState> | null | undefined,
): NormalizedHandoutState {
  const handouts = Array.isArray(raw?.handouts)
    ? raw!.handouts.filter((item): item is HandoutArtifact => Boolean(item && item.id && Array.isArray(item.pages)))
    : [];
  const infographics = Array.isArray(raw?.infographics)
    ? raw!.infographics.filter(
        (item): item is InfographicArtifact => Boolean(item && item.id && Array.isArray(item.metrics)),
      )
    : [];
  const handoutJobs = Array.isArray(raw?.handoutJobs)
    ? raw!.handoutJobs
        .filter((item): item is HandoutJob => Boolean(item && item.id && Array.isArray(item.stages)))
        .map((job) => {
          if (job.status === 'running' || job.status === 'queued') {
            return {
              ...job,
              status: 'cancelled' as const,
              cancelRequested: false,
              stages: job.stages.map((stage) =>
                stage.status === 'running'
                  ? { ...stage, status: 'pending' as const }
                  : stage,
              ),
            };
          }
          return job;
        })
    : [];
  const handoutTempCopies = Array.isArray(raw?.handoutTempCopies)
    ? raw!.handoutTempCopies.filter((item): item is HandoutTempCopy =>
        Boolean(item && item.id && item.jobId && Array.isArray(item.completedStages)),
      )
    : [];
  const activeHandoutId =
    typeof raw?.activeHandoutId === 'string' && handouts.some((item) => item.id === raw.activeHandoutId)
      ? raw.activeHandoutId
      : handouts[0]?.id ?? null;
  const activeInfographicId =
    typeof raw?.activeInfographicId === 'string' &&
    infographics.some((item) => item.id === raw.activeInfographicId)
      ? raw.activeInfographicId
      : infographics[0]?.id ?? null;
  return {
    handouts,
    activeHandoutId,
    infographics,
    activeInfographicId,
    handoutJobs,
    handoutTempCopies,
  };
}
