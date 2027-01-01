// V2.8c 整本个人笔记 + 平板手写页一键导出可打印/平板勾画 PDF
// 严格遵守档位 B 防扒站底线：白名单仅收「当前学习本名称、章节小节标题、本人文字笔记、本人短高亮摘录、本人平板手写页」，
// 绝不读取或倾倒官方课包正文、标准答案、通式卡、错因解析或题库内容。
import { boundsOf, decodePoints, polylineSvgPath, type InkDocV1, type InkRow, type InkStroke } from './inkCodec.ts';
import { protectMath, splitMathTextSegments } from './mathText.ts';
import { liveInk } from './notebookBackup.ts';
import { formatNoteEntryBlock } from './noteProvenance.ts';
import { formatDate, formatDateTime } from './provenance.ts';
import { isSectionInk, sectionInkId } from './sectionInk.ts';
import { parseBucket, type StudyPrefs } from './studyPrefs.ts';
import type { GuideNode } from './guide.ts';
import type { Note, NoteEntry, Notebook, WorkspaceState } from './types.ts';

export const EMPTY_PDF_EXPORT_NOTICE = '这本还没有写下文字笔记或手写页，记一笔就能导出整本 PDF';
export const MAX_HIGHLIGHT_QUOTE_CHARS = 180;
export const MAX_HIGHLIGHTS_PER_SECTION = 12;
export const MAX_HIGHLIGHTS_TOTAL = 60;
export const INK_SLICE_HEIGHT = 960;

const PRINT_INK_COLORS: Record<InkStroke['c'], string> = {
  ink: '#1F2328',
  accent: '#395EAA',
  hl: '#F6BE43',
};

export interface NotebookPdfGuideNodeRef {
  id: string;
  title: string;
}

export interface NotebookPdfInput {
  notebookName: string;
  notes: readonly Note[];
  ink: readonly InkRow[];
  guideNodes?: readonly NotebookPdfGuideNodeRef[];
  highlights?: StudyPrefs['highlights'];
  exportedAt?: number;
}

export interface PdfInkSlice {
  pageIndex: number;
  pageTotal: number;
  top: number;
  height: number;
  strokes: InkStroke[];
}

export interface PdfNoteItem {
  id: string;
  anchorId: string;
  indexLabel: string;
  title: string;
  body: string;
  entries: NoteEntry[];
  updatedAt: number;
  createdAt: number;
  kind: 'text' | 'ink' | 'mixed';
  isSectionDrill: boolean;
  sectionId?: string;
  sectionTitle?: string;
  strokeCount: number;
  inkSlices: PdfInkSlice[];
}

export interface PdfHighlightItem {
  id: string;
  quote: string;
  surface: 'source' | 'lesson';
}

export interface PdfSectionGroup {
  id: string;
  title: string;
  kind: 'standalone' | 'section' | 'other_highlights';
  sectionOrder?: number;
  notes: PdfNoteItem[];
  highlights: PdfHighlightItem[];
}

export interface PdfTocEntry {
  indexLabel: string;
  anchorId: string;
  title: string;
  groupTitle: string;
  badge: string;
}

export interface NotebookPdfModel {
  notebookName: string;
  exportedAt: number;
  textNoteCount: number;
  inkPageCount: number;
  highlightCount: number;
  hasContent: boolean;
  groups: PdfSectionGroup[];
  toc: PdfTocEntry[];
}

export interface KatexLike {
  renderToString: (
    tex: string,
    options?: {
      displayMode?: boolean;
      trust?: boolean;
      throwOnError?: boolean;
      strict?: 'ignore' | 'warn' | 'error';
      maxSize?: number;
      maxExpand?: number;
      errorColor?: string;
    },
  ) => string;
}

export interface NotebookPdfRenderOptions {
  katex?: KatexLike | null;
  strokePathRenderer?: ((stroke: InkStroke) => string) | null;
  baseHref?: string;
  extraHeadHtml?: string;
}

/** 仅按档位 B 白名单提取当前学习本的本人内容，绝不传入 docs/chunks/qaTurns/lesson/drill/cards。 */
export function collectNotebookPdfInput(
  notebook: Pick<Notebook, 'name'>,
  ws: WorkspaceState,
  ink?: readonly InkRow[],
  draftOverride?: { noteId: string; body: string } | null,
  exportedAt = Date.now(),
): NotebookPdfInput {
  const notes = draftOverride
    ? ws.notes.map((n) => (n.id === draftOverride.noteId ? { ...n, body: draftOverride.body } : n))
    : ws.notes;
  const guideNodes: NotebookPdfGuideNodeRef[] = (ws.guide?.nodes ?? []).map((node: GuideNode) => ({
    id: node.id,
    title: node.title,
  }));
  return {
    notebookName: notebook.name?.trim() || '学习本',
    notes,
    ink: ink ?? liveInk(ws),
    guideNodes,
    highlights: ws.studyPrefs?.highlights,
    exportedAt,
  };
}

function buildInkMap(notes: readonly Note[], ink: readonly InkRow[]): Map<string, InkDocV1> {
  const noteIds = new Set(notes.map((n) => n.id));
  const map = new Map<string, InkDocV1>();
  for (const row of ink) {
    if (!row || typeof row.key !== 'string' || !row.key.startsWith('ink:') || !row.value) continue;
    const noteId = row.key.slice(4);
    if (!noteIds.has(noteId)) continue;
    if (Array.isArray(row.value.strokes) && row.value.strokes.length > 0) {
      map.set(noteId, row.value);
    }
  }
  return map;
}

/** 判断学习本是否有至少一条非空文字笔记或至少一页含笔迹的手写草稿。 */
export function hasExportableNotebookContent(input: NotebookPdfInput): boolean {
  if (input.notes.some((note) => (note.body ?? '').trim().length > 0)) return true;
  return buildInkMap(input.notes, input.ink).size > 0;
}

/** 按 A4 竖版友好比例切分长手写纸（每页最多 720×960），裁剪底部空白半页并杜绝跨页腰斩。 */
export function paginateInkDoc(doc: InkDocV1): PdfInkSlice[] {
  if (!doc || !Array.isArray(doc.strokes) || doc.strokes.length === 0) return [];
  const boxes = doc.strokes.map((stroke) => {
    const pts = decodePoints(stroke.pts);
    const pad = Math.max(4, stroke.size * 1.2);
    const raw = pts.length ? boundsOf(pts) : { left: 0, top: 0, right: 0, bottom: 0 };
    return {
      stroke,
      top: Math.max(0, raw.top - pad),
      bottom: Math.min(doc.h, raw.bottom + pad),
    };
  });
  let maxBottom = 0;
  for (const item of boxes) {
    if (item.bottom > maxBottom) maxBottom = item.bottom;
  }
  const effectiveHeight = Math.min(
    Math.max(INK_SLICE_HEIGHT, doc.h),
    Math.max(INK_SLICE_HEIGHT, Math.ceil((maxBottom + 48) / 480) * 480),
  );

  const rawSlices: Array<{ top: number; height: number; strokes: InkStroke[] }> = [];
  for (let top = 0; top < effectiveHeight; top += INK_SLICE_HEIGHT) {
    const height = Math.min(INK_SLICE_HEIGHT, effectiveHeight - top);
    const bottom = top + height;
    const strokes = boxes
      .filter((item) => item.bottom >= top - 16 && item.top <= bottom + 16)
      .map((item) => item.stroke);
    rawSlices.push({ top, height, strokes });
  }
  // 去掉尾部完全空白的切片，但保留中间或首张有笔迹前的空间连续性
  while (rawSlices.length > 1 && rawSlices[rawSlices.length - 1].strokes.length === 0) {
    rawSlices.pop();
  }
  const pageTotal = rawSlices.length;
  return rawSlices.map((slice, idx) => ({
    pageIndex: idx + 1,
    pageTotal,
    top: slice.top,
    height: slice.height,
    strokes: slice.strokes,
  }));
}

function normalizeHighlightQuote(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const chars = [...cleaned];
  if (chars.length <= MAX_HIGHLIGHT_QUOTE_CHARS) return cleaned;
  return chars.slice(0, MAX_HIGHLIGHT_QUOTE_CHARS).join('').trimEnd() + '…';
}

function collectShortHighlights(
  highlights: StudyPrefs['highlights'],
): Map<string, PdfHighlightItem[]> {
  const byNode = new Map<string, PdfHighlightItem[]>();
  if (!highlights || typeof highlights !== 'object') return byNode;
  let total = 0;
  for (const [key, records] of Object.entries(highlights)) {
    if (total >= MAX_HIGHLIGHTS_TOTAL) break;
    const parsed = parseBucket(key);
    if (!parsed || !Array.isArray(records)) continue;
    const [nodeId, surface] = parsed;
    const list = byNode.get(nodeId) ?? [];
    const seenQuotes = new Set(list.map((item) => item.quote));
    for (const rec of records) {
      if (total >= MAX_HIGHLIGHTS_TOTAL || list.length >= MAX_HIGHLIGHTS_PER_SECTION) break;
      if (!rec || typeof rec.quote !== 'string') continue;
      const quote = normalizeHighlightQuote(rec.quote);
      if (!quote || seenQuotes.has(quote)) continue;
      seenQuotes.add(quote);
      list.push({ id: rec.id || `${nodeId}-${list.length}`, quote, surface });
      total += 1;
    }
    if (list.length > 0) byNode.set(nodeId, list);
  }
  return byNode;
}

/** 仅折叠逐字匹配的系统生成块头，与 NotesTab.readingBody 保持一致。 */
export function cleanNoteReadingBody(body: string, entries: readonly NoteEntry[] = []): string {
  let out = body;
  for (const entry of entries) {
    if (entry.kind !== 'generated' || entry.origin !== 'answer' || !entry.sourceRefs?.length) continue;
    const saved = formatNoteEntryBlock(entry);
    if (!out.includes(saved)) continue;
    const main = entry.text.split('\n原句与出处\n')[0].replace(/^【AI 整理 · 请对照原文】\s*/, '');
    if (main.trim()) {
      out = out.replace(saved, () => (entry.prompt ? '## ' + entry.prompt + '\n' : '') + main);
    }
  }
  return out;
}

export function buildNotebookPdfModel(input: NotebookPdfInput): NotebookPdfModel {
  const exportedAt = input.exportedAt ?? Date.now();
  const notebookName = input.notebookName?.trim() || '学习本';
  const inkMap = buildInkMap(input.notes, input.ink);

  const guideNodes = input.guideNodes ?? [];
  const sectionByDrillNoteId = new Map<string, { id: string; title: string; order: number }>();
  const sectionById = new Map<string, { id: string; title: string; order: number }>();
  guideNodes.forEach((node, order) => {
    if (!node?.id || !node?.title) return;
    const info = { id: node.id, title: node.title, order };
    sectionById.set(node.id, info);
    sectionByDrillNoteId.set(sectionInkId(node.id), info);
  });

  const standaloneRaw: Array<{
    note: Note;
    body: string;
    inkSlices: PdfInkSlice[];
    strokeCount: number;
    arrayIdx: number;
  }> = [];
  const sectionNotesMap = new Map<
    string,
    Array<{
      note: Note;
      body: string;
      inkSlices: PdfInkSlice[];
      strokeCount: number;
      sectionTitle: string;
      arrayIdx: number;
    }>
  >();

  let textNoteCount = 0;
  let inkPageCount = 0;

  input.notes.forEach((note, arrayIdx) => {
    const body = (note.body ?? '').trim();
    const inkDoc = inkMap.get(note.id);
    const inkSlices = inkDoc ? paginateInkDoc(inkDoc) : [];
    const strokeCount = inkDoc?.strokes.length ?? 0;
    if (!body && inkSlices.length === 0) return;

    if (body) textNoteCount += 1;
    inkPageCount += inkSlices.length;

    const matchedSection = sectionByDrillNoteId.get(note.id);
    if (matchedSection) {
      const list = sectionNotesMap.get(matchedSection.id) ?? [];
      list.push({
        note,
        body: note.body ?? '',
        inkSlices,
        strokeCount,
        sectionTitle: matchedSection.title,
        arrayIdx,
      });
      sectionNotesMap.set(matchedSection.id, list);
    } else if (isSectionInk(note.id)) {
      // 孤立随题演算页（无对应路线节点时仍保留用户笔迹，归入独立草稿区）
      standaloneRaw.push({ note, body: note.body ?? '', inkSlices, strokeCount, arrayIdx });
    } else {
      standaloneRaw.push({ note, body: note.body ?? '', inkSlices, strokeCount, arrayIdx });
    }
  });

  const hasContent = textNoteCount > 0 || inkPageCount > 0;
  const highlightsByNode = hasContent ? collectShortHighlights(input.highlights) : new Map<string, PdfHighlightItem[]>();

  // 独立笔记按创建时间先后排序（时间相同保持数组顺序）
  standaloneRaw.sort((a, b) => (a.note.createdAt || 0) - (b.note.createdAt || 0) || a.arrayIdx - b.arrayIdx);

  const groups: PdfSectionGroup[] = [];
  const toc: PdfTocEntry[] = [];
  let seq = 0;
  let highlightCount = 0;

  const makeNoteItem = (
    raw: { note: Note; body: string; inkSlices: PdfInkSlice[]; strokeCount: number },
    isSectionDrill: boolean,
    sectionId?: string,
    sectionTitle?: string,
  ): PdfNoteItem => {
    seq += 1;
    const indexLabel = String(seq).padStart(2, '0');
    const anchorId = `pdf-note-${seq}`;
    const hasText = raw.body.trim().length > 0;
    const hasInk = raw.inkSlices.length > 0;
    const kind: PdfNoteItem['kind'] = hasText && hasInk ? 'mixed' : hasInk ? 'ink' : 'text';
    const title = raw.note.title?.trim() || (isSectionDrill && sectionTitle ? `演算 · ${sectionTitle}` : '未命名笔记');
    const badge =
      kind === 'mixed'
        ? `${isSectionDrill ? '随题图文' : '文字 + 手写'} · ${raw.inkSlices.length} 页`
        : kind === 'ink'
          ? `${isSectionDrill ? '随题演算' : '手写草稿'} · ${raw.inkSlices.length} 页`
          : isSectionDrill
            ? '随题文字'
            : '文字笔记';

    toc.push({
      indexLabel,
      anchorId,
      title,
      groupTitle: sectionTitle || '我的笔记与草稿',
      badge,
    });

    return {
      id: raw.note.id,
      anchorId,
      indexLabel,
      title,
      body: raw.body,
      entries: raw.note.entries ?? [],
      updatedAt: raw.note.updatedAt || raw.note.createdAt || exportedAt,
      createdAt: raw.note.createdAt || raw.note.updatedAt || exportedAt,
      kind,
      isSectionDrill,
      ...(sectionId ? { sectionId } : {}),
      ...(sectionTitle ? { sectionTitle } : {}),
      strokeCount: raw.strokeCount,
      inkSlices: raw.inkSlices,
    };
  };

  if (standaloneRaw.length > 0) {
    const items = standaloneRaw.map((raw) => makeNoteItem(raw, isSectionInk(raw.note.id)));
    groups.push({
      id: 'group-standalone',
      title: guideNodes.length > 0 ? '我的笔记与草稿' : '全部笔记与手写草稿',
      kind: 'standalone',
      notes: items,
      highlights: [],
    });
  }

  // 按课程路线章节顺序组织随题演算与个人短高亮
  const consumedHighlightNodes = new Set<string>();
  for (const [order, node] of guideNodes.entries()) {
    const rawNotes = sectionNotesMap.get(node.id) ?? [];
    const secHighlights = highlightsByNode.get(node.id) ?? [];
    if (rawNotes.length === 0 && secHighlights.length === 0) continue;
    consumedHighlightNodes.add(node.id);
    highlightCount += secHighlights.length;
    const items = rawNotes.map((raw) => makeNoteItem(raw, true, node.id, node.title));
    if (items.length === 0 && secHighlights.length > 0) {
      seq += 1;
      const indexLabel = String(seq).padStart(2, '0');
      const anchorId = `pdf-sec-${order + 1}`;
      toc.push({
        indexLabel,
        anchorId,
        title: node.title,
        groupTitle: '章节高亮摘录',
        badge: `${secHighlights.length} 条高亮`,
      });
    }
    groups.push({
      id: `pdf-sec-${order + 1}`,
      title: node.title,
      kind: 'section',
      sectionOrder: order + 1,
      notes: items,
      highlights: secHighlights,
    });
  }

  // 未映射到当前路线节点的个人短高亮
  const unmappedHighlights: PdfHighlightItem[] = [];
  for (const [nodeId, list] of highlightsByNode.entries()) {
    if (consumedHighlightNodes.has(nodeId)) continue;
    unmappedHighlights.push(...list);
  }
  if (unmappedHighlights.length > 0) {
    highlightCount += unmappedHighlights.length;
    seq += 1;
    const indexLabel = String(seq).padStart(2, '0');
    const anchorId = 'pdf-sec-other-highlights';
    toc.push({
      indexLabel,
      anchorId,
      title: '个人高亮摘录',
      groupTitle: '站内划选',
      badge: `${unmappedHighlights.length} 条高亮`,
    });
    groups.push({
      id: anchorId,
      title: '个人高亮摘录',
      kind: 'other_highlights',
      notes: [],
      highlights: unmappedHighlights,
    });
  }

  return {
    notebookName,
    exportedAt,
    textNoteCount,
    inkPageCount,
    highlightCount,
    hasContent,
    groups,
    toc,
  };
}

export function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderTexHtml(tex: string, source: string, display: boolean, katex?: KatexLike | null): string {
  if (!katex) {
    return display
      ? `<div class="pdf-math-block pdf-math-fallback">${escapeHtml(source)}</div>`
      : `<span class="pdf-math-inline pdf-math-fallback">${escapeHtml(source)}</span>`;
  }
  const options = {
    displayMode: display,
    trust: false,
    throwOnError: false,
    strict: 'ignore' as const,
    maxSize: 20,
    maxExpand: 1000,
    errorColor: 'currentColor',
  };
  try {
    // 复刻 MathText.tsx 的 \qquad 并列多式分行逻辑，避免宽公式溢出纸面
    const equations = display ? tex.split(/\\qquad\b/) : [];
    let html: string;
    if (
      equations.length > 1 &&
      equations.length <= 4 &&
      equations.every((s) => s.includes('=') && !/\\(begin|end)\b/.test(s))
    ) {
      const renderedRows = equations.map((part) => katex.renderToString(part.trim(), options));
      if (renderedRows.every((r) => !r.includes('katex-error') && !r.includes('mathcolor="currentColor"'))) {
        html = renderedRows.map((r) => `<span class="pdf-math-row">${r}</span>`).join('');
      } else {
        html = katex.renderToString(tex, options);
      }
    } else {
      html = katex.renderToString(tex, options);
    }
    if (html.includes('katex-error') || html.includes('mathcolor="currentColor"')) {
      return display
        ? `<div class="pdf-math-block pdf-math-fallback">${escapeHtml(source)}</div>`
        : `<span class="pdf-math-inline pdf-math-fallback">${escapeHtml(source)}</span>`;
    }
    return display
      ? `<div class="pdf-math-block" data-math-rendered="true">${html}</div>`
      : `<span class="pdf-math-inline" data-math-rendered="true">${html}</span>`;
  } catch {
    return display
      ? `<div class="pdf-math-block pdf-math-fallback">${escapeHtml(source)}</div>`
      : `<span class="pdf-math-inline pdf-math-fallback">${escapeHtml(source)}</span>`;
  }
}

function displayText(value: string): string {
  return value.replace(/(?<=\s)::(?=\s)/g, '：\u200b');
}

function renderInlineTextWithMath(text: string, katex?: KatexLike | null): string {
  if (!text) return '';
  if (!text.includes('$') && !text.includes('\\')) {
    return escapeHtml(displayText(text));
  }
  const segments = splitMathTextSegments(text);
  let out = '';
  for (const seg of segments) {
    if (seg.kind === 'text') {
      out += escapeHtml(displayText(seg.text));
      continue;
    }
    const formula = renderTexHtml(seg.tex, seg.source, seg.display, katex);
    if (seg.tail && !seg.display) {
      out += `<span class="pdf-math-keep">${formula}${escapeHtml(seg.tail)}</span>`;
    } else {
      out += formula;
    }
  }
  return out;
}

function renderInlineMarkdown(maskedLine: string, restore: (s: string) => string, katex?: KatexLike | null): string {
  // 依次处理行内代码、加粗、斜体，再还原数学公式交给 KaTeX
  const codeParts = maskedLine.split(/(`[^`\n]+`)/g);
  return codeParts
    .map((part, idx) => {
      if (idx % 2 === 1) {
        return `<code class="pdf-inline-code">${escapeHtml(restore(part.slice(1, -1)))}</code>`;
      }
      const styleParts = part.split(/(\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g);
      return styleParts
        .map((token, j) => {
          if (j % 2 === 0) return renderInlineTextWithMath(restore(token), katex);
          if (token.startsWith('**')) {
            return `<strong>${renderInlineTextWithMath(restore(token.slice(2, -2)), katex)}</strong>`;
          }
          return `<em>${renderInlineTextWithMath(restore(token.slice(1, -1)), katex)}</em>`;
        })
        .join('');
    })
    .join('');
}

function parseTableCells(line: string): string[] | null {
  if (!line.includes('|')) return null;
  const trimmed = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  const parts = trimmed.split(/(?<!\\)\|/);
  return parts.length > 1 || line.trim().startsWith('|')
    ? parts.map((c) => c.trim().replace(/\\\|/g, '|'))
    : null;
}

/** 复用 mathText.ts 的 protectMath / splitMathTextSegments，支持标题、列表、引用、代码、表格与 KaTeX 公式。 */
export function renderNoteMarkdownToHtml(
  rawBody: string,
  entries: readonly NoteEntry[] = [],
  katex?: KatexLike | null,
): string {
  const cleaned = cleanNoteReadingBody(rawBody, entries).replace(/\r\n?/g, '\n');
  if (!cleaned.trim()) return '';
  const lines = cleaned.split('\n');
  const htmlBlocks: string[] = [];

  const renderProseChunk = (chunkLines: string[]) => {
    const chunkText = chunkLines.join('\n');
    if (!chunkText.trim()) return;
    const { masked, restore } = protectMath(chunkText);
    const mLines = masked.split('\n');
    let i = 0;

    while (i < mLines.length) {
      const line = mLines[i];
      const trimmed = line.trim();
      if (!trimmed) {
        i += 1;
        continue;
      }

      // 分隔线
      if (/^([-*_]\s*){3,}$/.test(trimmed)) {
        htmlBlocks.push('<hr class="pdf-hr" />');
        i += 1;
        continue;
      }

      // 标题
      const heading = line.match(/^(#{1,4})\s+(.+)$/);
      if (heading) {
        const level = heading[1].length <= 2 ? 'h3' : 'h4';
        htmlBlocks.push(
          `<${level} class="pdf-md-${level}">${renderInlineMarkdown(heading[2].trim(), restore, katex)}</${level}>`,
        );
        i += 1;
        continue;
      }

      // 独立块级公式行（仅由单个块级公式构成）
      const restoredTrimmed = restore(trimmed);
      if (
        (restoredTrimmed.startsWith('$$') && restoredTrimmed.endsWith('$$')) ||
        (restoredTrimmed.startsWith('\\[') && restoredTrimmed.endsWith('\\]'))
      ) {
        const segs = splitMathTextSegments(restoredTrimmed);
        if (segs.length === 1 && segs[0].kind === 'math' && segs[0].display) {
          htmlBlocks.push(renderTexHtml(segs[0].tex, segs[0].source, true, katex));
          i += 1;
          continue;
        }
      }

      // Markdown 表格
      const headerCells = parseTableCells(line);
      const ruleCells = headerCells && i + 1 < mLines.length ? parseTableCells(mLines[i + 1]) : null;
      if (
        headerCells &&
        ruleCells &&
        ruleCells.length === headerCells.length &&
        ruleCells.every((c) => /^:?-{2,}:?$/.test(c))
      ) {
        const bodyRows: string[][] = [];
        i += 2;
        while (i < mLines.length) {
          const row = parseTableCells(mLines[i]);
          if (!row || row.length !== headerCells.length) break;
          bodyRows.push(row);
          i += 1;
        }
        const thead = `<thead><tr>${headerCells
          .map((c) => `<th>${renderInlineMarkdown(c, restore, katex)}</th>`)
          .join('')}</tr></thead>`;
        const tbody = bodyRows.length
          ? `<tbody>${bodyRows
              .map(
                (row) =>
                  `<tr>${row.map((c) => `<td>${renderInlineMarkdown(c, restore, katex)}</td>`).join('')}</tr>`,
              )
              .join('')}</tbody>`
          : '';
        htmlBlocks.push(`<table class="pdf-table">${thead}${tbody}</table>`);
        continue;
      }

      // 引用块
      if (/^\s*>\s?/.test(line)) {
        const quoteLines: string[] = [];
        while (i < mLines.length && /^\s*>\s?/.test(mLines[i])) {
          quoteLines.push(mLines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        htmlBlocks.push(
          `<blockquote class="pdf-quote">${quoteLines
            .map((ql) => `<p>${renderInlineMarkdown(ql, restore, katex)}</p>`)
            .join('')}</blockquote>`,
        );
        continue;
      }

      // 无序列表
      if (/^\s*[-*+]\s+/.test(line)) {
        const items: string[] = [];
        while (i < mLines.length && /^\s*[-*+]\s+/.test(mLines[i])) {
          items.push(mLines[i].replace(/^\s*[-*+]\s+/, ''));
          i += 1;
        }
        htmlBlocks.push(
          `<ul class="pdf-list">${items
            .map((item) => `<li>${renderInlineMarkdown(item, restore, katex)}</li>`)
            .join('')}</ul>`,
        );
        continue;
      }

      // 有序列表
      if (/^\s*\d+\.\s+/.test(line)) {
        const items: string[] = [];
        while (i < mLines.length && /^\s*\d+\.\s+/.test(mLines[i])) {
          items.push(mLines[i].replace(/^\s*\d+\.\s+/, ''));
          i += 1;
        }
        htmlBlocks.push(
          `<ol class="pdf-list pdf-list-ordered">${items
            .map((item) => `<li>${renderInlineMarkdown(item, restore, katex)}</li>`)
            .join('')}</ol>`,
        );
        continue;
      }

      // 普通段落（保持原始行结构，标注来源/标签行用弱化元信息字色）
      const isMetaLine = /^\[\d+\]\s+《|^【(?:生成内容|原文引文|原文摘录|假设推演|受控计算)|^来源：/.test(trimmed);
      htmlBlocks.push(
        `<p class="${isMetaLine ? 'pdf-md-meta' : 'pdf-md-p'}">${renderInlineMarkdown(line, restore, katex)}</p>`,
      );
      i += 1;
    }
  };

  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(/^ {0,3}(`{3,}|~{3,})/);
    if (!fence) continue;
    renderProseChunk(lines.slice(start, i));
    const first = ++i;
    while (i < lines.length) {
      const candidate = lines[i].trim();
      if (
        candidate.length >= fence[1].length &&
        candidate[0] === fence[1][0] &&
        /^(?:`+|~+)$/.test(candidate)
      ) {
        break;
      }
      i += 1;
    }
    const code = lines.slice(first, i).join('\n');
    htmlBlocks.push(`<pre class="pdf-code"><code>${escapeHtml(code)}</code></pre>`);
    start = i + 1;
  }
  renderProseChunk(lines.slice(start));

  return htmlBlocks.join('\n');
}

/** 将单页手写切片渲染为高清晰度矢量 SVG（带轻点阵底纹、原画布纵横比、荧光笔正片叠底）。 */
export function renderInkSliceSvg(
  slice: PdfInkSlice,
  uniqueId: string,
  strokePathRenderer?: ((stroke: InkStroke) => string) | null,
  ariaLabel = '手写草稿页',
): string {
  const safeId = uniqueId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const patternId = `dot-${safeId}`;
  const clipId = `clip-${safeId}`;
  const paths: string[] = [];

  for (const stroke of slice.strokes) {
    const color = PRINT_INK_COLORS[stroke.c] ?? PRINT_INK_COLORS.ink;
    const isHl = stroke.c === 'hl';
    const filledPath = strokePathRenderer ? strokePathRenderer(stroke) : '';
    if (filledPath) {
      paths.push(
        `<path d="${filledPath}" fill="${color}"${isHl ? ' fill-opacity="0.45" style="mix-blend-mode:multiply"' : ''} />`,
      );
    } else {
      const fallback = polylineSvgPath(stroke.pts);
      if (fallback) {
        paths.push(
          `<path d="${fallback}" fill="none" stroke="${color}" stroke-width="${stroke.size}" stroke-linecap="round" stroke-linejoin="round"${isHl ? ' stroke-opacity="0.45" style="mix-blend-mode:multiply"' : ''} />`,
        );
      }
    }
  }

  return [
    `<svg class="pdf-ink-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 ${slice.top} 720 ${slice.height}" width="720" height="${slice.height}" style="aspect-ratio:720/${slice.height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${escapeHtml(ariaLabel)}">`,
    `<defs>`,
    `<pattern id="${patternId}" width="24" height="24" patternUnits="userSpaceOnUse">`,
    `<circle cx="12" cy="12" r="0.85" fill="#D5D2CA" />`,
    `</pattern>`,
    `<clipPath id="${clipId}"><rect x="0" y="${slice.top}" width="720" height="${slice.height}" /></clipPath>`,
    `</defs>`,
    `<rect x="0" y="${slice.top}" width="720" height="${slice.height}" fill="#FFFFFF" />`,
    `<rect x="0" y="${slice.top}" width="720" height="${slice.height}" fill="url(#${patternId})" />`,
    `<g clip-path="url(#${clipId})">${paths.join('')}</g>`,
    `</svg>`,
  ].join('');
}

const PRINT_STYLES = `
@page {
  size: A4 portrait;
  margin: 16mm 14mm;
}
:root {
  color-scheme: light only;
}
*, *::before, *::after {
  box-sizing: border-box;
}
html, body {
  height: auto !important;
  min-height: 0 !important;
  max-height: none !important;
  overflow: visible !important;
  position: static !important;
  margin: 0 !important;
  padding: 0 !important;
  background: #FFFFFF !important;
  color: #1D1D1F !important;
  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei UI', 'Segoe UI', sans-serif;
  font-size: 10.5pt;
  line-height: 1.72;
  -webkit-font-smoothing: antialiased;
  print-color-adjust: exact;
  -webkit-print-color-adjust: exact;
}
.pdf-doc {
  max-width: 182mm;
  margin: 0 auto;
  background: #FFFFFF;
  color: #1D1D1F;
}
/* 紧凑型编辑部封面头 */
.pdf-cover {
  padding-bottom: 12pt;
  margin-bottom: 14pt;
  border-bottom: 1px solid #E5E4E0;
  break-inside: avoid;
  page-break-inside: avoid;
}
.pdf-eyebrow {
  font-size: 8.5pt;
  letter-spacing: 0.08em;
  color: #66666D;
  margin: 0 0 4pt;
}
.pdf-title {
  margin: 0 0 6pt;
  font-size: 19pt;
  font-weight: 600;
  line-height: 1.28;
  color: #1D1D1F;
}
.pdf-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 6pt 14pt;
  font-size: 9pt;
  color: #5C5C63;
}
.pdf-stats strong {
  font-weight: 600;
  color: #1D1D1F;
}
/* 目录概览 */
.pdf-toc {
  margin: 0 0 18pt;
  padding: 10pt 12pt;
  background: #FCFCFA;
  border: 1px solid #ECEAE4;
  border-radius: 6pt;
  break-inside: avoid;
  page-break-inside: avoid;
}
.pdf-toc-head {
  font-size: 9pt;
  font-weight: 600;
  color: #4F4F55;
  margin: 0 0 6pt;
  letter-spacing: 0.04em;
}
.pdf-toc-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(76mm, 1fr));
  gap: 3pt 14pt;
}
.pdf-toc-item {
  display: flex;
  align-items: baseline;
  gap: 6pt;
  font-size: 9pt;
  line-height: 1.5;
  padding: 2pt 0;
  border-bottom: 1px solid #F2F1ED;
}
.pdf-toc-num {
  font-variant-numeric: tabular-nums;
  color: #85858C;
  font-size: 8.5pt;
  flex: none;
}
.pdf-toc-title {
  color: #1D1D1F;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pdf-toc-badge {
  flex: none;
  font-size: 8pt;
  color: #66666D;
}
/* 分组标题 */
.pdf-group {
  margin-bottom: 16pt;
}
.pdf-group:last-of-type {
  margin-bottom: 8pt;
}
.pdf-group-head {
  display: flex;
  align-items: baseline;
  gap: 8pt;
  padding-bottom: 4pt;
  margin: 0 0 10pt;
  border-bottom: 1px solid #ECEAE4;
  break-after: avoid;
  page-break-after: avoid;
}
.pdf-group-tag {
  font-size: 8.5pt;
  color: #66666D;
  font-variant-numeric: tabular-nums;
}
.pdf-group-title {
  margin: 0;
  font-size: 12.5pt;
  font-weight: 600;
  color: #1D1D1F;
}
/* 笔记卡片 */
.pdf-note-card {
  margin-bottom: 16pt;
  padding: 11pt 13pt;
  border: 1px solid #ECEAE4;
  border-radius: 6pt;
  background: #FFFFFF;
}
.pdf-note-card--compact {
  break-inside: avoid;
  page-break-inside: avoid;
}
.pdf-note-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8pt;
  padding-bottom: 6pt;
  margin-bottom: 8pt;
  border-bottom: 1px solid #F2F1ED;
  break-after: avoid;
  page-break-after: avoid;
}
.pdf-note-title-wrap {
  display: flex;
  align-items: baseline;
  gap: 6pt;
  min-width: 0;
}
.pdf-note-index {
  font-size: 8.5pt;
  font-variant-numeric: tabular-nums;
  color: #85858C;
}
.pdf-note-title {
  margin: 0;
  font-size: 11.5pt;
  font-weight: 600;
  color: #1D1D1F;
}
.pdf-note-meta {
  display: flex;
  align-items: center;
  gap: 6pt;
  flex: none;
  font-size: 8.5pt;
  color: #66666D;
}
.pdf-pill {
  display: inline-block;
  padding: 1pt 6pt;
  border: 1px solid #E5E4E0;
  border-radius: 999px;
  font-size: 8pt;
  color: #4F4F55;
  background: #FAF9F7;
}
/* 文字笔记排版 */
.pdf-note-body {
  color: #1D1D1F;
  overflow-wrap: anywhere;
}
.pdf-md-p {
  margin: 0 0 6pt;
  white-space: pre-wrap;
}
.pdf-md-meta {
  margin: 0 0 5pt;
  font-size: 9pt;
  color: #66666D;
  white-space: pre-wrap;
}
.pdf-md-h3 {
  margin: 10pt 0 5pt;
  font-size: 11pt;
  font-weight: 600;
  color: #1D1D1F;
  break-after: avoid;
  page-break-after: avoid;
}
.pdf-md-h4 {
  margin: 8pt 0 4pt;
  font-size: 10.5pt;
  font-weight: 600;
  color: #36363B;
  break-after: avoid;
  page-break-after: avoid;
}
.pdf-list {
  margin: 0 0 7pt;
  padding-left: 16pt;
  list-style: disc outside;
}
.pdf-list-ordered {
  list-style: decimal outside;
}
.pdf-list li {
  margin: 0 0 3pt;
}
.pdf-quote {
  margin: 6pt 0 8pt;
  padding: 5pt 10pt;
  border-left: 2pt solid #C8D6EE;
  background: #FAFBFD;
  color: #3A3A40;
  break-inside: avoid;
  page-break-inside: avoid;
}
.pdf-quote p {
  margin: 0 0 3pt;
}
.pdf-quote p:last-child {
  margin-bottom: 0;
}
.pdf-inline-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 9pt;
  padding: 0.5pt 3.5pt;
  border-radius: 3pt;
  background: #F4F3F0;
  color: #1D1D1F;
}
.pdf-code {
  margin: 6pt 0 8pt;
  padding: 8pt 10pt;
  border: 1px solid #EAE8E3;
  border-radius: 5pt;
  background: #FAF9F7;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 8.8pt;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  break-inside: avoid;
  page-break-inside: avoid;
}
.pdf-table {
  width: 100%;
  border-collapse: collapse;
  margin: 7pt 0 9pt;
  font-size: 9.5pt;
  break-inside: avoid;
  page-break-inside: avoid;
}
.pdf-table th, .pdf-table td {
  border: 1px solid #E6E4DF;
  padding: 4.5pt 7pt;
  text-align: left;
  vertical-align: top;
}
.pdf-table th {
  background: #FAF9F7;
  font-weight: 600;
  color: #1D1D1F;
}
.pdf-hr {
  border: 0;
  border-top: 1px solid #ECEAE4;
  margin: 8pt 0;
}
/* KaTeX 打印保护 */
.pdf-math-keep {
  white-space: nowrap;
}
.pdf-math-inline .katex {
  font-size: 1em;
  color: #1D1D1F;
}
.pdf-math-block {
  margin: 7pt 0 9pt;
  text-align: center;
  break-inside: avoid;
  page-break-inside: avoid;
  overflow: visible;
}
.pdf-math-block .katex-display {
  margin: 0;
  overflow: visible !important;
}
.pdf-math-row {
  display: block;
  margin: 3pt 0;
}
.pdf-math-fallback {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 9.5pt;
}
/* 手写草稿矢量页（平板二次勾画友好） */
.pdf-ink-wrap {
  margin-top: 8pt;
}
.pdf-ink-sheet {
  margin: 0 0 10pt;
  border: 1px solid #E4E2DC;
  border-radius: 6pt;
  background: #FFFFFF;
  break-inside: avoid;
  page-break-inside: avoid;
}
.pdf-ink-sheet:last-child {
  margin-bottom: 0;
}
.pdf-ink-caption {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 4pt 9pt;
  font-size: 8.2pt;
  color: #66666D;
  background: #FCFBF9;
  border-bottom: 1px solid #EFECE6;
  border-radius: 6pt 6pt 0 0;
}
.pdf-ink-stage {
  padding: 6pt;
  background: #FFFFFF;
  border-radius: 0 0 6pt 6pt;
  display: flex;
  justify-content: center;
}
.pdf-ink-svg {
  display: block;
  width: auto;
  max-width: 100%;
  height: auto;
  max-height: 192mm;
}
/* 个人短高亮摘录 */
.pdf-highlights {
  margin: 8pt 0 14pt;
  padding: 9pt 12pt;
  border: 1px solid #EFECE3;
  border-radius: 6pt;
  background: #FFFEFA;
  break-inside: avoid;
  page-break-inside: avoid;
}
.pdf-highlights-title {
  margin: 0 0 6pt;
  font-size: 9pt;
  font-weight: 600;
  color: #5C5642;
}
.pdf-highlights-list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.pdf-highlight-item {
  margin: 0 0 5pt;
  padding: 2pt 0 2pt 8pt;
  border-left: 2pt solid #E6D59A;
  font-size: 9.5pt;
  color: #2B2B30;
  break-inside: avoid;
  page-break-inside: avoid;
}
.pdf-highlight-item:last-child {
  margin-bottom: 0;
}
/* 诚实页脚 */
.pdf-footer {
  margin-top: 10pt;
  padding-top: 7pt;
  border-top: 1px solid #ECEAE4;
  display: flex;
  justify-content: space-between;
  font-size: 8.2pt;
  color: #85858C;
  break-inside: avoid;
  page-break-inside: avoid;
}
@media print {
  html, body {
    background: #FFFFFF !important;
    color: #1D1D1F !important;
  }
  .pdf-doc {
    max-width: none;
  }
}
`;

export function buildNotebookPdfHtml(
  model: NotebookPdfModel,
  options: NotebookPdfRenderOptions = {},
): string {
  const { katex, strokePathRenderer, baseHref, extraHeadHtml } = options;

  const statsParts = [
    `<span>导出日期：<strong>${escapeHtml(formatDateTime(model.exportedAt))}</strong></span>`,
    `<span>共 <strong>${model.textNoteCount}</strong> 篇文字笔记 · <strong>${model.inkPageCount}</strong> 页手写草稿${
      model.highlightCount > 0 ? ` · <strong>${model.highlightCount}</strong> 条个人高亮` : ''
    }</span>`,
  ];

  const tocHtml =
    model.toc.length > 0
      ? `<nav class="pdf-toc" aria-label="笔记目录">
  <div class="pdf-toc-head">目录概览</div>
  <ol class="pdf-toc-list">
    ${model.toc
      .map(
        (item) =>
          `<li class="pdf-toc-item"><span class="pdf-toc-num">${escapeHtml(item.indexLabel)}</span><span class="pdf-toc-title">${escapeHtml(item.title)}</span><span class="pdf-toc-badge">${escapeHtml(item.badge)}</span></li>`,
      )
      .join('\n    ')}
  </ol>
</nav>`
      : '';

  let svgCounter = 0;
  const groupsHtml = model.groups
    .map((group) => {
      const showGroupHeader = model.groups.length > 1 || group.kind === 'section';
      const groupTag =
        group.kind === 'section' && group.sectionOrder
          ? `第 ${group.sectionOrder} 节`
          : group.kind === 'standalone'
            ? '笔记'
            : '摘录';
      const headerHtml = showGroupHeader
        ? `<div class="pdf-group-head" id="${escapeHtml(group.id)}"><span class="pdf-group-tag">${escapeHtml(groupTag)}</span><h2 class="pdf-group-title">${escapeHtml(group.title)}</h2></div>`
        : '';

      const notesHtml = group.notes
        .map((note) => {
          const badge =
            note.kind === 'mixed'
              ? note.isSectionDrill
                ? '随题图文'
                : '文字 + 手写'
              : note.kind === 'ink'
                ? note.isSectionDrill
                  ? '随题演算'
                  : '手写草稿'
                : note.isSectionDrill
                  ? '随题文字'
                  : '文字笔记';

          const bodyHtml = note.body.trim()
            ? `<div class="pdf-note-body">${renderNoteMarkdownToHtml(note.body, note.entries, katex)}</div>`
            : '';

          const inkHtml =
            note.inkSlices.length > 0
              ? `<div class="pdf-ink-wrap">${note.inkSlices
                  .map((slice) => {
                    svgCounter += 1;
                    const pageText =
                      slice.pageTotal > 1
                        ? `手写页 · 第 ${slice.pageIndex}/${slice.pageTotal} 页`
                        : '手写草稿';
                    const svg = renderInkSliceSvg(
                      slice,
                      `ink-${svgCounter}`,
                      strokePathRenderer,
                      `${note.title} ${pageText}`,
                    );
                    return `<figure class="pdf-ink-sheet"><figcaption class="pdf-ink-caption"><span>${escapeHtml(pageText)}</span><span>${slice.strokes.length} 笔 · 720×${slice.height}</span></figcaption><div class="pdf-ink-stage">${svg}</div></figure>`;
                  })
                  .join('')}</div>`
              : '';

          // 短文字卡片避免分页腰斩；长文字或多手写页允许卡片跨页，单个手写页仍由 .pdf-ink-sheet 保底防腰斩
          const compact = note.body.length < 480 && note.inkSlices.length === 0;
          return `<article class="pdf-note-card${compact ? ' pdf-note-card--compact' : ''}" id="${escapeHtml(note.anchorId)}" data-pdf-note-kind="${note.kind}">
  <header class="pdf-note-head">
    <div class="pdf-note-title-wrap">
      <span class="pdf-note-index">${escapeHtml(note.indexLabel)}</span>
      <h3 class="pdf-note-title">${escapeHtml(note.title)}</h3>
    </div>
    <div class="pdf-note-meta">
      <span class="pdf-pill">${escapeHtml(badge)}</span>
      <time>${escapeHtml(formatDate(note.updatedAt))}</time>
    </div>
  </header>
  ${bodyHtml}
  ${inkHtml}
</article>`;
        })
        .join('\n');

      const highlightsHtml =
        group.highlights.length > 0
          ? `<aside class="pdf-highlights" aria-label="个人高亮摘录">
  <div class="pdf-highlights-title">个人高亮摘录（${group.highlights.length} 条）</div>
  <ul class="pdf-highlights-list">
    ${group.highlights
      .map(
        (hl) =>
          `<li class="pdf-highlight-item">${renderInlineTextWithMath(hl.quote, katex)}</li>`,
      )
      .join('\n    ')}
  </ul>
</aside>`
          : '';

      return `<section class="pdf-group" data-pdf-group="${group.kind}">${headerHtml}\n${notesHtml}\n${highlightsHtml}</section>`;
    })
    .join('\n');

  const docTitle = `${model.notebookName} · 个人笔记与手写草稿`;

  return [
    '<!doctype html>',
    '<html lang="zh-CN" data-print-theme="light">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>${escapeHtml(docTitle)}</title>`,
    baseHref ? `<base href="${escapeHtml(baseHref)}" />` : '',
    extraHeadHtml ?? '',
    `<style>${PRINT_STYLES}</style>`,
    '</head>',
    '<body>',
    '<main class="pdf-doc">',
    `<header class="pdf-cover">`,
    `<p class="pdf-eyebrow">艾老师 · 个人学习本导出（可打印 / 平板二次勾画）</p>`,
    `<h1 class="pdf-title">${escapeHtml(model.notebookName)}</h1>`,
    `<div class="pdf-stats">${statsParts.join('')}</div>`,
    `</header>`,
    tocHtml,
    groupsHtml,
    `<footer class="pdf-footer">`,
    `<span>由「艾老师」本地生成 · 仅包含本人笔记、短高亮与手写笔迹</span>`,
    `<span>${escapeHtml(formatDate(model.exportedAt))}</span>`,
    `</footer>`,
    '</main>',
    '</body>',
    '</html>',
  ]
    .filter(Boolean)
    .join('\n');
}

function collectKatexHeadHtml(doc: Document): string {
  const tags: string[] = [];
  for (const node of Array.from(doc.head.querySelectorAll('link[rel="stylesheet"], style'))) {
    if (node.tagName === 'LINK') {
      const link = node as HTMLLinkElement;
      const href = link.href;
      if (!href) continue;
      // 仅复制独立的 KaTeX 样式表（文件名含 katex 或规则首条即 KaTeX 字体声明），绝不带入主站 app/base 样式表！
      if (/katex/i.test(href)) {
        tags.push(`<link rel="stylesheet" href="${escapeHtml(href)}" />`);
        continue;
      }
      try {
        const rules = link.sheet?.cssRules;
        if (rules) {
          let isPureKatex = false;
          for (let i = 0; i < Math.min(rules.length, 6); i++) {
            if (rules[i].cssText.includes('KaTeX_')) {
              isPureKatex = true;
              break;
            }
          }
          if (isPureKatex) {
            tags.push(`<link rel="stylesheet" href="${escapeHtml(href)}" />`);
          }
        }
      } catch {
        // 跨域样式表无需读取
      }
    } else if (node.tagName === 'STYLE') {
      const text = node.textContent ?? '';
      if (
        /katex/i.test(node.getAttribute('data-vite-dev-id') ?? '') ||
        text.includes('KaTeX_Main')
      ) {
        tags.push(`<style>${text}</style>`);
      }
    }
  }
  return tags.join('\n');
}

function needsKatex(model: NotebookPdfModel): boolean {
  for (const group of model.groups) {
    for (const note of group.notes) {
      if (note.body.includes('$') || note.body.includes('\\')) return true;
    }
    for (const hl of group.highlights) {
      if (hl.quote.includes('$') || hl.quote.includes('\\')) return true;
    }
  }
  return false;
}

export interface ExportNotebookPdfDeps {
  loadKatex?: () => Promise<KatexLike>;
  loadStrokeSvgPath?: () => Promise<(stroke: InkStroke) => string>;
  /** 仅用于测试或无头打印注入；省略时走浏览器隔离 iframe.print()。 */
  printHtml?: (html: string, model: NotebookPdfModel) => Promise<void> | void;
}

export interface ExportNotebookPdfResult {
  ok: boolean;
  reason?: 'empty' | 'unsupported';
  message?: string;
  model?: NotebookPdfModel;
  html?: string;
}

/** 构造完整打印 HTML（自动按需懒加载 KaTeX 与 InkPad 矢量笔迹轮廓）。 */
export async function prepareNotebookPdfDocument(
  input: NotebookPdfInput,
  deps: Pick<ExportNotebookPdfDeps, 'loadKatex' | 'loadStrokeSvgPath'> = {},
): Promise<{ model: NotebookPdfModel; html: string } | null> {
  if (!hasExportableNotebookContent(input)) return null;
  const model = buildNotebookPdfModel(input);
  if (!model.hasContent) return null;

  const wantKatex = needsKatex(model);
  const wantInk = model.inkPageCount > 0;

  const [katex, strokePathRenderer] = await Promise.all([
    wantKatex && deps.loadKatex ? deps.loadKatex().catch(() => null) : Promise.resolve(null),
    wantInk && deps.loadStrokeSvgPath
      ? deps.loadStrokeSvgPath().catch(() => null)
      : Promise.resolve(null),
  ]);

  const baseHref =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin + '/'
      : undefined;
  const extraHeadHtml =
    typeof document !== 'undefined' && wantKatex ? collectKatexHeadHtml(document) : '';

  const html = buildNotebookPdfHtml(model, {
    katex,
    strokePathRenderer,
    baseHref,
    extraHeadHtml,
  });
  return { model, html };
}

function waitStylesAndFonts(win: Window, doc: Document): Promise<void> {
  const links = Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'));
  const cssWait = Promise.all(
    links.map(
      (link) =>
        new Promise<void>((resolve) => {
          if (link.sheet) {
            resolve();
            return;
          }
          const done = () => resolve();
          link.addEventListener('load', done, { once: true });
          link.addEventListener('error', done, { once: true });
          win.setTimeout(done, 2500);
        }),
    ),
  );
  const fontsWait =
    doc.fonts && typeof doc.fonts.ready?.then === 'function'
      ? Promise.race([
          doc.fonts.ready.then(() => undefined),
          new Promise<void>((resolve) => win.setTimeout(resolve, 2500)),
        ])
      : Promise.resolve();
  return Promise.all([cssWait, fontsWait]).then(
    () =>
      new Promise<void>((resolve) => {
        win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve()));
      }),
  );
}

/** 隔离隐藏 iframe 打印（亮暗主题下永远纯白纸黑字），打印后自动清理 DOM 零残留。 */
export function printIsolatedNotebookHtml(html: string): Promise<boolean> {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return Promise.resolve(false);
  }
  for (const stale of Array.from(document.querySelectorAll('iframe[data-xunye-pdf-print-frame]'))) {
    stale.remove();
  }
  return new Promise<boolean>((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.dataset.xunyePdfPrintFrame = 'true';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.tabIndex = -1;
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '210mm';
    iframe.style.height = '0';
    iframe.style.opacity = '0';
    iframe.style.pointerEvents = 'none';
    iframe.style.border = '0';

    let cleaned = false;
    let fallbackTimer = 0;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      window.clearTimeout(fallbackTimer);
      iframe.remove();
    };

    iframe.onload = () => {
      const win = iframe.contentWindow;
      const doc = iframe.contentDocument;
      if (!win || !doc) {
        cleanup();
        resolve(false);
        return;
      }
      win.addEventListener(
        'afterprint',
        () => {
          window.setTimeout(cleanup, 150);
        },
        { once: true },
      );
      fallbackTimer = window.setTimeout(cleanup, 60_000);
      void waitStylesAndFonts(win, doc).then(() => {
        try {
          win.focus();
          win.print();
          resolve(true);
        } catch {
          cleanup();
          resolve(false);
        }
      });
    };

    iframe.srcdoc = html;
    document.body.appendChild(iframe);
  });
}

export async function exportNotebookPdf(
  input: NotebookPdfInput,
  deps: ExportNotebookPdfDeps = {},
): Promise<ExportNotebookPdfResult> {
  const prepared = await prepareNotebookPdfDocument(input, deps);
  if (!prepared) {
    return { ok: false, reason: 'empty', message: EMPTY_PDF_EXPORT_NOTICE };
  }
  if (deps.printHtml) {
    await deps.printHtml(prepared.html, prepared.model);
    return { ok: true, model: prepared.model, html: prepared.html };
  }
  const printed = await printIsolatedNotebookHtml(prepared.html);
  if (!printed) {
    return { ok: false, reason: 'unsupported', message: '当前环境不支持打印导出，请稍后重试' };
  }
  return { ok: true, model: prepared.model, html: prepared.html };
}
