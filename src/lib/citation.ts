// R3-2 带版本的原句接口：把问答角标接到精确原句/单元格/页段与修订，旧答保留快照且不误跳同名替代
import {
  SOURCE_REVISION_UPDATE_REASON,
  createSourceAnchor,
  csvCellSegment,
  csvTableOf,
  resolveSourceAnchor,
  sourceRevisionOf,
  tableLocator,
  type CsvCellSegment,
  type SourceAnchorResolution,
} from './sourceAnchor.ts';
import { analyzeQuery } from './retrieval.ts';
import { findReliableArchiveRevision } from './noteProvenance.ts';
import { tokenize } from './tokenize.ts';
import type {
  ArchivedSourceRevision,
  Citation,
  CitationSnapshot,
  CitationTimeRange,
  ClaimEvidenceRef,
  Doc,
  SourceAnchorRef,
  TurnVerification,
} from './types.ts';

export type CitationEvidenceMode = 'live' | 'archived' | 'snapshot' | 'invalid';

export interface CitationEvidenceInput {
  notebookId: string;
  docs: Doc[];
  validIndices?: number[];
  validIndexNumbers?: number[];
  archive?: ArchivedSourceRevision[];
}

export interface CitationEvidenceResult {
  ok: boolean;
  mode: CitationEvidenceMode;
  canJump: boolean;
  reason?: string;
  index: number | null;
  sourceTitle: string;
  fileLabel: string;
  heading: string;
  revisionNo?: number;
  revisionId?: string;
  versionLabel: string;
  locator: string;
  quote: string;
  shortQuote: string;
  timeRange?: CitationTimeRange;
  timeLabel?: string;
  statusLabel: string;
  message: string;
  anchor?: SourceAnchorRef;
  resolution?: SourceAnchorResolution;
  snapshot?: CitationSnapshot;
}

export interface BuildCitationOptions {
  query?: string;
  matchedTerms?: string[];
  heading?: string;
  chunkId?: string;
  startSec?: number;
  endSec?: number;
  timeRange?: CitationTimeRange;
}

export interface BuiltCitationEvidence {
  anchor: SourceAnchorRef;
  locator: string;
  quote: string;
  snapshot: CitationSnapshot;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.trunc(value) === value && value >= 1;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function compactText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, '');
}

function collectQueryTokens(query?: string, matchedTerms?: string[]): string[] {
  const tokens = new Set<string>();
  if (query && query.trim()) {
    for (const token of analyzeQuery(query).tokens) tokens.add(token);
  }
  for (const term of matchedTerms ?? []) {
    if (typeof term !== 'string') continue;
    const trimmed = term.trim().toLowerCase();
    if (trimmed) tokens.add(trimmed);
  }
  return [...tokens];
}

function scoreText(text: string, tokens: string[], rawQuery?: string): number {
  if (!text) return 0;
  const tokenSet = new Set(tokenize(text));
  let score = 0;
  for (const token of tokens) {
    if (tokenSet.has(token)) {
      score += token.length >= 3 && /[a-z0-9]/.test(token) ? 3 : token.length >= 2 ? 2 : 1;
    }
  }
  const queryCompact = rawQuery ? compactText(rawQuery) : '';
  if (queryCompact.length >= 2 && compactText(text).includes(queryCompact)) score += 8;
  return score;
}

function blockOverlapsChunk(doc: Doc, blockIndex: number, start: number, end: number): boolean {
  const block = doc.blocks[blockIndex];
  if (!block) return false;
  return block.end > start && block.start < end;
}

interface SentenceCandidate {
  start: number;
  end: number;
  text: string;
  score: number;
  order: number;
}

const SENTENCE_ENDERS = new Set(['。', '！', '？', '；', '!', '?', ';']);
const SENTENCE_CLOSERS = new Set(['”', '’', '」', '』', '）', ')', '】', ']', '》', '"', "'"]);

// 中英文句界切片：英文句点需避开小数与缩写点，确保 PDF/英文资料也只引用命中原句
function splitCitationSentences(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const pushSpan = (rawStart: number, rawEnd: number) => {
    let start = rawStart;
    let end = rawEnd;
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    if (end > start) out.push({ start, end });
  };
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') {
      pushSpan(start, i);
      i++;
      start = i;
      continue;
    }
    let isEnd = SENTENCE_ENDERS.has(ch);
    if (ch === '.') {
      const prev = text[i - 1] ?? '';
      const next = text[i + 1] ?? '';
      const decimal = /\d/.test(prev) && /\d/.test(next);
      const midWord = Boolean(next) && !/[\s”’」』）】》"']/.test(next);
      isEnd = !decimal && !midWord;
    }
    if (isEnd) {
      let end = i + 1;
      while (end < text.length && SENTENCE_CLOSERS.has(text[end])) end++;
      pushSpan(start, end);
      i = end;
      start = end;
      continue;
    }
    i++;
  }
  pushSpan(start, text.length);
  return out;
}

function pickTextRange(
  doc: Doc,
  chunkStart: number,
  chunkEnd: number,
  tokens: string[],
  rawQuery?: string,
): { start: number; end: number; quote: string } | null {
  const candidates: SentenceCandidate[] = [];
  let order = 0;
  doc.blocks.forEach((block, blockIndex) => {
    if (!blockOverlapsChunk(doc, blockIndex, chunkStart, chunkEnd)) return;
    if (block.end <= block.start || !block.text.trim()) return;
    const spans = splitCitationSentences(block.text);
    for (const span of spans) {
      const absStart = block.start + span.start;
      const absEnd = block.start + span.end;
      if (absEnd <= chunkStart || absStart >= chunkEnd) continue;
      const quote = doc.readerText.slice(absStart, absEnd);
      if (!quote.trim()) continue;
      const score =
        scoreText(quote, tokens, rawQuery) +
        (block.type === 'p' ? 0.1 : 0) +
        (absStart >= chunkStart && absEnd <= chunkEnd ? 0.05 : 0);
      candidates.push({ start: absStart, end: absEnd, text: quote, score, order: order++ });
    }
  });
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || a.order - b.order);
  const best = candidates[0];
  return { start: best.start, end: best.end, quote: best.text };
}

interface CellCandidate {
  cell: CsvCellSegment;
  score: number;
  headerBonus: number;
  order: number;
}

function pickCsvCell(
  doc: Doc,
  chunkStart: number,
  chunkEnd: number,
  tokens: string[],
  rawQuery?: string,
): CsvCellSegment | null {
  const table = csvTableOf(doc);
  if (!table || table.headers.length === 0) return null;
  const candidates: CellCandidate[] = [];
  let order = 0;
  for (let csvRow = 0; csvRow <= table.rows.length; csvRow++) {
    for (let col = 0; col < table.headers.length; col++) {
      const cell = csvCellSegment(doc, table, csvRow, col);
      if (!cell) continue;
      if (!blockOverlapsChunk(doc, cell.blockIndex, chunkStart, chunkEnd)) continue;
      if (!cell.displayText.trim()) continue;
      const valueScore = scoreText(cell.displayText, tokens, rawQuery);
      const columnScore = scoreText(cell.columnName, tokens) * 0.65;
      const queryCompact = rawQuery ? compactText(rawQuery) : '';
      const exactBonus =
        queryCompact.length >= 2 && compactText(cell.displayText) === queryCompact ? 3 : 0;
      const score = valueScore + columnScore + exactBonus;
      // 同等匹配时优先数据行单元格，其次更靠前的行/列
      const headerBonus = cell.header ? 0 : 0.35;
      candidates.push({ cell, score, headerBonus, order: order++ });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort(
    (a, b) =>
      b.score + b.headerBonus - (a.score + a.headerBonus) ||
      a.order - b.order ||
      a.cell.csvRow - b.cell.csvRow ||
      a.cell.col - b.cell.col,
  );
  return candidates[0].cell;
}

function tableDisplayQuote(cell: CsvCellSegment): string {
  if (cell.header) return cell.columnName || cell.displayText;
  return `${cell.columnName} ${cell.value}`.trim() || cell.displayText;
}

// 用本轮核验选中的句级证据覆盖原命中的显示引用，保留原命中编号、来源与版本
export function citationFromEvidence(
  baseCitation: Citation | undefined,
  ev: ClaimEvidenceRef,
): Citation | undefined {
  if (!baseCitation) return undefined;
  return {
    ...baseCitation,
    ...(ev.anchor ? { anchor: ev.anchor } : {}),
    ...(baseCitation.snapshot
      ? {
          snapshot: {
            ...baseCitation.snapshot,
            quote: ev.quote,
            ...(ev.docType ? { docType: ev.docType } : {}),
            ...(ev.heading ? { heading: ev.heading } : {}),
            ...(ev.locator ? { locator: ev.locator } : {}),
            ...(typeof ev.revisionNo === 'number' ? { revisionNo: ev.revisionNo } : {}),
          },
        }
      : {}),
  };
}

export function citationForHitWithVerification(
  hit: Citation,
  verification?: TurnVerification,
): Citation {
  if (!verification) return hit;
  const evidence = verification.items.flatMap((item) => [
    ...item.evidence,
    ...item.conflictEvidence,
  ]);
  const matched = evidence.find(
    (ev) =>
      ev.index === hit.index &&
      (!hit.docId || ev.docId === hit.docId) &&
      Boolean(ev.quote || ev.anchor),
  );
  if (!matched) return hit;
  return citationFromEvidence(hit, matched) ?? hit;
}

function normalizeTimeRange(
  source: { timeRange?: unknown; startSec?: unknown; endSec?: unknown },
): { range?: CitationTimeRange; invalid: boolean } {
  const raw =
    source.timeRange && typeof source.timeRange === 'object'
      ? (source.timeRange as { startSec?: unknown; endSec?: unknown })
      : source.startSec !== undefined || source.endSec !== undefined
        ? { startSec: source.startSec, endSec: source.endSec }
        : null;
  if (!raw) return { invalid: false };
  const startSec = raw.startSec;
  const endSec = raw.endSec;
  if (
    typeof startSec !== 'number' ||
    typeof endSec !== 'number' ||
    !Number.isFinite(startSec) ||
    !Number.isFinite(endSec) ||
    startSec < 0 ||
    endSec <= startSec
  ) {
    return { invalid: true };
  }
  return { range: { startSec, endSec }, invalid: false };
}

export function formatSeconds(sec: number): string {
  const value = Math.max(0, sec);
  const minutes = Math.floor(value / 60);
  const seconds = value - minutes * 60;
  const secText = Number.isInteger(seconds)
    ? String(seconds).padStart(2, '0')
    : seconds.toFixed(1).padStart(4, '0');
  return `${minutes}:${secText}`;
}

export function formatTimeLabel(range: CitationTimeRange): string {
  const raw = `${range.startSec}–${range.endSec} 秒`;
  return `${formatSeconds(range.startSec)}–${formatSeconds(range.endSec)}（${raw}）`;
}

export function shortenQuote(text: string, max = 96): string {
  const normalized = (text ?? '').replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, Math.max(1, max - 1))}…`;
}

function formatVersionLabel(revisionNo?: number, revisionId?: string): string {
  const parts: string[] = [];
  if (typeof revisionNo === 'number' && Number.isFinite(revisionNo)) parts.push(`v${revisionNo}`);
  if (isNonEmptyString(revisionId)) parts.push(revisionId);
  return parts.length > 0 ? parts.join(' · ') : '旧版引用（无版本）';
}

// 回答生成瞬间：从块内选出真正命中的原句或表格单元格，生成带修订的精确锚点与快照
export function buildCitationEvidence(
  doc: Doc,
  notebookId: string,
  chunk: { start: number; end: number },
  options: BuildCitationOptions = {},
): BuiltCitationEvidence | null {
  const len = doc.readerText.length;
  const chunkStart = Math.max(0, Math.min(Number.isFinite(chunk.start) ? chunk.start : 0, len));
  const chunkEnd = Math.max(
    chunkStart + 1,
    Math.min(Number.isFinite(chunk.end) ? chunk.end : len, len),
  );
  const tokens = collectQueryTokens(options.query, options.matchedTerms);
  const revision = sourceRevisionOf(doc);
  const time = normalizeTimeRange(options);

  let anchor: SourceAnchorRef | null = null;
  let resolution: SourceAnchorResolution | null = null;
  let displayQuote = '';
  let chosenCell: CsvCellSegment | null = null;

  if (doc.type === 'csv') {
    chosenCell = pickCsvCell(doc, chunkStart, chunkEnd, tokens, options.query);
    if (chosenCell) {
      const start = chosenCell.displayEnd > chosenCell.displayStart ? chosenCell.displayStart : chosenCell.segmentStart;
      const end = chosenCell.displayEnd > chosenCell.displayStart ? chosenCell.displayEnd : chosenCell.segmentEnd;
      const candidate = createSourceAnchor(doc, notebookId, start, end);
      if (candidate) {
        const resolved = resolveSourceAnchor(candidate, { notebookId, docs: [doc] });
        if (resolved.ok) {
          anchor = resolved.anchor ?? candidate;
          resolution = resolved;
          displayQuote = tableDisplayQuote(chosenCell);
        }
      }
    }
  } else {
    const picked = pickTextRange(doc, chunkStart, chunkEnd, tokens, options.query);
    if (picked) {
      const candidate = createSourceAnchor(doc, notebookId, picked.start, picked.end);
      if (candidate) {
        const resolved = resolveSourceAnchor(candidate, { notebookId, docs: [doc] });
        if (resolved.ok) {
          anchor = resolved.anchor ?? candidate;
          resolution = resolved;
          displayQuote = resolved.quote ?? picked.quote;
        }
      }
    }
  }

  if (!anchor || !resolution) {
    const fallback = createSourceAnchor(doc, notebookId, chunkStart, Math.min(chunkEnd, len));
    if (!fallback) return null;
    const resolved = resolveSourceAnchor(fallback, { notebookId, docs: [doc] });
    if (!resolved.ok) return null;
    anchor = resolved.anchor ?? fallback;
    resolution = resolved;
    displayQuote =
      resolved.kind === 'table' && chosenCell
        ? tableDisplayQuote(chosenCell)
        : resolved.quote ?? doc.readerText.slice(chunkStart, Math.min(chunkEnd, len));
  }

  const finalAnchor: SourceAnchorRef = anchor;
  const finalResolution: SourceAnchorResolution = resolution;
  const locator = finalResolution.locator ?? '位置未定义';
  const snapshot: CitationSnapshot = {
    docId: doc.id,
    ...(options.chunkId ? { chunkId: options.chunkId } : {}),
    docTitle: doc.title,
    docType: doc.type,
    heading: options.heading ?? '',
    revisionId: revision.revisionId,
    revisionNo: revision.revisionNo,
    locator,
    quote:
      displayQuote ||
      finalResolution.quote ||
      doc.readerText.slice(finalAnchor.start, finalAnchor.end),
    ...(time.range ? { startSec: time.range.startSec, endSec: time.range.endSec, timeRange: time.range } : {}),
  };
  return { anchor: finalAnchor, locator, quote: snapshot.quote, snapshot };
}

interface NormalizedSnapshot {
  docTitle: string;
  docType?: Citation['docType'];
  heading: string;
  revisionId?: string;
  revisionNo?: number;
  locator: string;
  quote: string;
  timeRange?: CitationTimeRange;
}

function normalizeCitationSnapshot(citation: Partial<Citation>): NormalizedSnapshot | null {
  const snap = citation.snapshot;
  const anchor = citation.anchor;
  const docTitle = [snap?.docTitle, citation.docTitle].find(isNonEmptyString)?.trim() ?? '';
  if (!docTitle) return null;
  const quote =
    [snap?.quote, anchor?.quote, citation.text].find(isNonEmptyString)?.trim() ?? '';
  if (!quote) return null;
  const time = normalizeTimeRange({
    timeRange: snap?.timeRange ?? citation.timeRange,
    startSec: snap?.timeRange ? undefined : (snap?.startSec ?? citation.startSec),
    endSec: snap?.timeRange ? undefined : (snap?.endSec ?? citation.endSec),
  });
  return {
    docTitle,
    docType: snap?.docType ?? citation.docType,
    heading: [snap?.heading, citation.heading].find(isNonEmptyString)?.trim() ?? '',
    revisionId: snap?.revisionId ?? anchor?.revisionId,
    revisionNo:
      typeof snap?.revisionNo === 'number'
        ? snap.revisionNo
        : typeof citation.revisionNo === 'number'
          ? citation.revisionNo
          : undefined,
    locator: [snap?.locator, citation.locator].find(isNonEmptyString)?.trim() ?? '',
    quote,
    timeRange: time.range,
  };
}

function invalidEvidence(
  index: number | null,
  reason: string,
  message: string,
): CitationEvidenceResult {
  return {
    ok: false,
    mode: 'invalid',
    canJump: false,
    reason,
    index,
    sourceTitle: '',
    fileLabel: '',
    heading: '',
    versionLabel: '',
    locator: '',
    quote: '',
    shortQuote: '',
    statusLabel: '引用校验未通过',
    message,
  };
}

const SNAPSHOT_FAILURE_MESSAGES: Record<string, string> = {
  source_not_found: '来源已移除，仅显示旧答快照，未跳转到同名资料',
  revision_mismatch: '来源版本已变化，仅显示旧答快照，未跳转到新版原文',
  notebook_mismatch: '这条引用属于其他学习本，仅显示旧答快照，未跳转',
  range_invalid: '原文区间已失效，仅显示旧答快照，未跳转',
  quote_mismatch: '原句校验未通过，仅显示旧答快照，未跳转',
  invalid: '原句锚点不完整，仅显示旧答快照，未跳转',
};

// 角标统一解析入口：先校验编号，再用带修订锚点定位当前原文；失效时只返回旧答快照，绝不按标题猜同名替代
export function resolveCitationEvidence(
  rawCitation: Citation | null | undefined,
  input: CitationEvidenceInput,
): CitationEvidenceResult {
  const citation = rawCitation as Partial<Citation> | null | undefined;
  if (!citation || typeof citation !== 'object') {
    return invalidEvidence(null, 'invalid_citation', '引用信息不完整，无法显示原文');
  }
  const rawIndex = citation.index;
  if (!isPositiveInteger(rawIndex)) {
    return invalidEvidence(null, 'invalid_index', '引用编号无效，未定位原文');
  }
  const allowedRaw = input.validIndices ?? input.validIndexNumbers;
  if (Array.isArray(allowedRaw)) {
    const allowed = new Set(allowedRaw.filter((value) => typeof value === 'number' && Number.isFinite(value)));
    if (!allowed.has(rawIndex)) {
      return invalidEvidence(rawIndex, 'invalid_index', '引用编号无效，未定位原文');
    }
  }
  const snapshot = normalizeCitationSnapshot(citation);
  if (!snapshot) {
    return invalidEvidence(rawIndex, 'invalid_citation', '引用信息不完整，无法显示原文');
  }
  const timeCheck = normalizeTimeRange({
    timeRange: citation.snapshot?.timeRange ?? citation.timeRange,
    startSec: citation.snapshot?.timeRange ? undefined : (citation.snapshot?.startSec ?? citation.startSec),
    endSec: citation.snapshot?.timeRange ? undefined : (citation.snapshot?.endSec ?? citation.endSec),
  });
  if (timeCheck.invalid) {
    return invalidEvidence(rawIndex, 'invalid_time', '引用起止秒无效，未定位原文');
  }
  const timeRange = timeCheck.range ?? snapshot.timeRange;

  const anchor = citation.anchor;
  if (anchor) {
    const resolution = resolveSourceAnchor(anchor, {
      notebookId: input.notebookId,
      docs: input.docs,
      ...(typeof snapshot.revisionNo === 'number' ? { expectedRevisionNo: snapshot.revisionNo } : {}),
    });
    if (resolution.ok && resolution.doc && resolution.revision) {
      const revisionId = resolution.revision.revisionId;
      const revisionNo = resolution.revision.revisionNo;
      const locator = resolution.locator ?? (snapshot.locator || '位置未定义');
      const liveQuote =
        resolution.kind === 'table' && resolution.table
          ? resolution.table.header
            ? resolution.table.columnName || snapshot.quote
            : snapshot.quote && snapshot.locator === locator
              ? snapshot.quote
              : resolution.table.value
                ? `${resolution.table.columnName} ${resolution.table.value}`.trim()
                : resolution.quote ?? snapshot.quote
          : resolution.quote ?? snapshot.quote;
      return {
        ok: true,
        mode: 'live',
        canJump: true,
        index: rawIndex,
        sourceTitle: resolution.doc.title,
        fileLabel: `${resolution.doc.title}.${resolution.doc.type}`,
        heading: snapshot.heading,
        revisionNo,
        revisionId,
        versionLabel: formatVersionLabel(revisionNo, revisionId),
        locator,
        quote: liveQuote,
        shortQuote: shortenQuote(liveQuote),
        ...(timeRange ? { timeRange, timeLabel: formatTimeLabel(timeRange) } : {}),
        statusLabel: '当前修订一致',
        message: '',
        anchor: resolution.anchor ?? anchor,
        resolution,
        snapshot: {
          docId: resolution.doc.id,
          ...(citation.chunkId ? { chunkId: citation.chunkId } : {}),
          docTitle: resolution.doc.title,
          docType: resolution.doc.type,
          heading: snapshot.heading,
          revisionId,
          revisionNo,
          locator,
          quote: liveQuote,
          ...(timeRange ? { startSec: timeRange.startSec, endSec: timeRange.endSec, timeRange } : {}),
        },
      };
    }
    const reason = resolution.reason ?? 'invalid';
    // 来源因同名改数而追加新版时，旧答角标回读保留的上一版本原修订（仅限资料修订归档）。
    // 修订标识与修订序号必须同时可核对；有冲突的旧归档宁可不认，也不冒认其他版本。
    const reliableArchive = findReliableArchiveRevision(
      input.archive,
      input.notebookId,
      anchor.sourceId,
      anchor.revisionId,
      snapshot.revisionNo,
    );
    const archiveIdentityConflict =
      !reliableArchive &&
      typeof snapshot.revisionNo === 'number' &&
      Boolean(
        input.archive?.some(
          (item) =>
            item.notebookId === input.notebookId &&
            item.sourceId === anchor.sourceId &&
            item.revisionId === anchor.revisionId &&
            (item.revisionNo ?? 1) !== snapshot.revisionNo,
        ),
      );
    const archived =
      reliableArchive && reliableArchive.reason === SOURCE_REVISION_UPDATE_REASON
        ? reliableArchive
        : undefined;
    if (archived) {
      const archivedNo = archived.revisionNo ?? snapshot.revisionNo ?? 1;
      const archivedQuote = (() => {
        const text = archived.readerText;
        if (anchor.start >= 0 && anchor.end > anchor.start && anchor.end <= text.length) {
          return text.slice(anchor.start, anchor.end);
        }
        if (anchor.quote && text.includes(anchor.quote)) return anchor.quote;
        return snapshot.quote;
      })();
      const archivedLocator = snapshot.locator || '上一版本原文位置';
      return {
        ok: true,
        mode: 'archived',
        canJump: true,
        reason: 'superseded_revision',
        index: rawIndex,
        sourceTitle: archived.docTitle,
        fileLabel: `${archived.docTitle}.${archived.docType}`,
        heading: snapshot.heading,
        revisionNo: archivedNo,
        revisionId: archived.revisionId,
        versionLabel: formatVersionLabel(archivedNo, archived.revisionId),
        locator: archivedLocator,
        quote: archivedQuote,
        shortQuote: shortenQuote(archivedQuote),
        ...(timeRange ? { timeRange, timeLabel: formatTimeLabel(timeRange) } : {}),
        statusLabel: `上一版本 v${archivedNo} · 原修订`,
        message: `来源已更新到新版，已保留上一版本 v${archivedNo} 原文，可回读原修订`,
        anchor,
        snapshot: {
          docId: archived.sourceId,
          ...(citation.chunkId ? { chunkId: citation.chunkId } : {}),
          docTitle: archived.docTitle,
          docType: archived.docType,
          heading: snapshot.heading,
          revisionId: archived.revisionId,
          revisionNo: archivedNo,
          locator: archivedLocator,
          quote: archivedQuote,
          ...(timeRange
            ? { startSec: timeRange.startSec, endSec: timeRange.endSec, timeRange }
            : {}),
        },
      };
    }
    return {
      ok: true,
      mode: 'snapshot',
      canJump: false,
      reason,
      index: rawIndex,
      sourceTitle: snapshot.docTitle,
      fileLabel: snapshot.docType ? `${snapshot.docTitle}.${snapshot.docType}` : snapshot.docTitle,
      heading: snapshot.heading,
      revisionNo: snapshot.revisionNo,
      revisionId: snapshot.revisionId,
      versionLabel: formatVersionLabel(snapshot.revisionNo, snapshot.revisionId),
      locator: snapshot.locator || '旧答快照未记录位置',
      quote: snapshot.quote,
      shortQuote: shortenQuote(snapshot.quote),
      ...(timeRange ? { timeRange, timeLabel: formatTimeLabel(timeRange) } : {}),
      statusLabel: '旧答快照 · 未跳转',
      message: archiveIdentityConflict
        ? '旧版归档与保存时修订序号不一致，仅显示旧答快照，未冒认其他版本原文'
        : SNAPSHOT_FAILURE_MESSAGES[reason] ?? '原句锚点不可用，仅显示旧答快照，未跳转',
      snapshot: {
        docId: citation.docId ?? citation.snapshot?.docId ?? '',
        ...(citation.chunkId ? { chunkId: citation.chunkId } : {}),
        docTitle: snapshot.docTitle,
        docType: snapshot.docType,
        heading: snapshot.heading,
        revisionId: snapshot.revisionId,
        revisionNo: snapshot.revisionNo,
        locator: snapshot.locator,
        quote: snapshot.quote,
        ...(timeRange ? { startSec: timeRange.startSec, endSec: timeRange.endSec, timeRange } : {}),
      },
    };
  }

  // 旧版引用无版本锚点：只展示旧答快照，不按 docId/chunkId/标题推断当前原文
  return {
    ok: true,
    mode: 'snapshot',
    canJump: false,
    reason: 'legacy_no_anchor',
    index: rawIndex,
    sourceTitle: snapshot.docTitle,
    fileLabel: snapshot.docType ? `${snapshot.docTitle}.${snapshot.docType}` : snapshot.docTitle,
    heading: snapshot.heading,
    revisionNo: snapshot.revisionNo,
    revisionId: snapshot.revisionId,
    versionLabel: formatVersionLabel(snapshot.revisionNo, snapshot.revisionId),
    locator: snapshot.locator || '旧版引用未记录位置',
    quote: snapshot.quote,
    shortQuote: shortenQuote(snapshot.quote),
    ...(timeRange ? { timeRange, timeLabel: formatTimeLabel(timeRange) } : {}),
    statusLabel: '旧版引用快照 · 未跳转',
    message: '旧版引用缺少版本锚点，仅显示旧答快照，未定位原文',
  };
}
