// R3-3 三种问法的本地检索整理与资料概览/三条建议（纯本地确定性逻辑，不调用外部服务）
import { splitSentencesWithOffsets, stripQuestionWords } from './retrieval.ts';
import { questionConditionLabels } from './conditionMatch.ts';
import { protectMath } from './mathText.ts';
import { tokenize } from './tokenize.ts';
import { hasStepSequence, isStepQuestion } from './stepDiagram.ts';
import { parseThresholdChange } from './thresholdChange.ts';
import { summarizeCurrentReading } from './scope.ts';
import type {
  Chunk,
  Citation,
  Doc,
  DocType,
  LocalAnswer,
  LocalAnswerLine,
  QaMode,
  QaTurn,
  ReadRange,
} from './types.ts';

export interface QaModeOption {
  id: QaMode;
  label: string;
  hint: string;
}

export const QA_MODE_OPTIONS: QaModeOption[] = [
  { id: 'brief', label: '简答', hint: '先给一句紧贴原文的短答' },
  { id: 'explain', label: '从头讲', hint: '按定义、要点与边界分步梳理' },
  { id: 'think', label: '先让我想', hint: '先看提示，想好再核对原句' },
];

export const DEFAULT_QA_MODE: QaMode = 'brief';

export function normalizeQaMode(value: unknown): QaMode {
  return value === 'explain' || value === 'think' || value === 'brief' ? value : DEFAULT_QA_MODE;
}

export function qaModeLabel(mode: QaMode): string {
  return QA_MODE_OPTIONS.find((item) => item.id === normalizeQaMode(mode))?.label ?? '简答';
}

function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

// 短引句：优先使用带版本快照中冻结的原句，其次锚点原文，最后取命中块首句
export function quoteOfCitation(hit: Citation): string {
  const snap = hit.snapshot?.quote;
  if (typeof snap === 'string' && snap.trim()) return normalizeSpace(snap);
  const anchor = hit.anchor?.quote;
  if (typeof anchor === 'string' && anchor.trim()) return normalizeSpace(anchor);
  const text = typeof hit.text === 'string' ? hit.text : '';
  if (!text.trim()) return '';
  const first = splitSentencesWithOffsets(text).find((span) => span.text.trim());
  const quote = normalizeSpace(first?.text ?? text);
  return quote.length > 120 ? `${quote.slice(0, 119)}…` : quote;
}

export function wantsDeduction(question: string): boolean {
  if (/不(?:要|用|必)?(?:改|调|推演|提高|降低)|别(?:改|调|推演)/.test(question)) return false;
  if (/什么是|是什么意思|定义|如何理解|概念|有什么区别/.test(question) && !/调到|改到|调至|改为|推演一下/.test(question)) return false;
  if (/推演|模拟一下|(?:用|看|展示|画出|打开).*百格|百格图.*(?:看|展示|变化)/.test(question)) return true;
  return /(?:阈值|门槛|风险分).{0,16}(?:调|改|降|升|提高|提到|变为|变成|设为|减到)|(?:调|改|降|升|提高|改变).{0,6}(?:阈值|门槛)/.test(question);
}

export function turnHasConclusion(turn: QaTurn): boolean {
  return turn.freqDeduce?.status === 'ready' && Boolean(parseThresholdChange(turn.question, turn.freqDeduce.source));
}

export function hasUsableAnswer(turn: QaTurn): boolean {
  if (turn.weakMatch) return false;
  if (turn.qaMode === 'think' && !turn.revealed) return false;
  if (turnHasConclusion(turn)) return true;
  if (turn.verification) {
    return turn.verification.items.some(item => !item.incomplete && item.kind !== 'missing' &&
      item.block?.kind !== 'h' && !['withdrawn', 'checking', 'conflict'].includes(item.status) &&
      Boolean(item.text.replace(/\[\d+\]|\*\*/g, '').trim()));
  }
  if (turn.mode === 'live_ai') return Boolean(turn.answer?.trim());
  const answer = turn.localAnswer;
  return Boolean(answer?.summary || answer?.lines.length || (turn.revealed && answer?.revealLines?.length));
}

function quoteSentences(text: string): string[] {
  const { masked, restore } = protectMath(text);
  return splitSentencesWithOffsets(masked).map(part => restore(part.text).trim()).filter(Boolean);
}

// 只排序、摘录和标出处。命中弱或条件不同也不声称已经作答。
export function buildExplainLines(hits: Citation[], question = ''): LocalAnswerLine[] {
  const query = stripQuestionWords(question).toLowerCase();
  const terms = [...new Set(tokenize(query))];
  const conditions = questionConditionLabels(question);
  const stepQuestion = isStepQuestion(question);
  const orderedSteps = stepQuestion && hits.find(hit => hasStepSequence(hit) &&
    terms.some(term => hit.heading?.toLowerCase().includes(term.toLowerCase())));
  const candidates = hits.flatMap((hit, i) => {
    const primary = hit.snapshot?.quote || hit.anchor?.quote;
    const sentences = quoteSentences(hit.text || primary || '');
    const excerpts = primary ? quoteSentences(primary) : [];
    const choices = new Set(orderedSteps === hit ? sentences : [...excerpts, ...sentences]);
    return [...choices].map(text => {
      const lower = text.toLowerCase();
      const overlap = terms.filter(term => lower.includes(term.toLowerCase())).length;
      // 相同词出现在不同语序时，优先保留与问题连续相同的词组。
      let phrases = 0;
      for (let j = 0; j + 4 <= query.length; j++) if (lower.includes(query.slice(j, j + 4))) phrases++;
      const context = conditions.filter(label => text.includes(label)).length;
      const prefix = query.length >= 3 && lower.startsWith(query.slice(0, 3));
      const score = orderedSteps === hit ? Number.MAX_SAFE_INTEGER :
        context * 16 + Number(prefix) * 6 + overlap * 3 + phrases * 2 +
        2 * Number(excerpts.includes(text)) + Number(Boolean(hit.signals?.definition));
      return { text, hit, ref: hit.index ?? i + 1, score };
    });
  });
  candidates.sort((a, b) => b.score - a.score || a.hit.docTitle.localeCompare(b.hit.docTitle, 'zh-Hans-CN'));
  const seen = new Set<string>();
  const lines: LocalAnswerLine[] = [];
  for (const { text, hit, ref } of candidates) {
    const key = normalizeSpace(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const label = ['《' + hit.docTitle + '》', hit.revisionNo && 'v' + hit.revisionNo, hit.locator || hit.heading].filter(Boolean).join(' · ');
    lines.push({ text, refs: [ref], label });
    if (lines.length === 3) break;
  }
  return lines;
}

export function buildLocalAnswer(mode: QaMode, question: string, hits: Citation[]): LocalAnswer {
  const label = qaModeLabel(mode);
  const lines = buildExplainLines(hits, question);
  if (lines.length === 0) return { mode, label, lines, note: '没找到相关原句。' };
  const note = '这些原句不一定直接回答问题。';
  if (mode !== 'think') return { mode, label, note, lines, format: 'excerpts' };
  const first = hits.find(hit => hit.index === lines[0].refs[0]) ?? hits[0];
  // 章节名也可能是完整的结论。遇到句子式标题时仅给出位置。
  const section = first.heading && first.heading.length <= 36 && !/[。！？=＝]|是指|由.+构成|等于/.test(first.heading)
    ? '「' + first.heading + '」' : first.locator?.match(/第\s*\d+\s*[段页行]/)?.[0] ?? '相关章节';
  const guide = /分母|比率|区别|不同/.test(question) ? '要比较的两项各自以什么为基准？'
    : /构成|组成|部分/.test(question) ? '这个概念可以拆成哪几部分，它们有什么联系？'
    : /计算|怎么算|阈值|门槛/.test(question) ? '哪些条件保持不变，哪一个量需要重新计算？'
    : '用自己的话说，这一节的关键条件是什么？';
  return { mode, label, note, format: 'excerpts', lines: [], revealLines: lines,
    clues: ['先看《' + first.docTitle + '》的' + section + '。', guide] };
}

const DOC_TYPE_LABELS: Record<DocType, string> = {
  pdf: 'PDF',
  md: 'Markdown',
  txt: '纯文本',
  csv: '表格',
  docx: 'Word',
  pptx: '演示文稿',
};

export function selectionAfterUserImport(
  workspace: { userImportSeen?: boolean; checkedDocIds: string[] },
  previousDocs: Doc[], importedId: string, updating = false,
) {
  const switched = !workspace.userImportSeen && !previousDocs.some(doc => doc.source === 'user');
  const demos = new Set(previousDocs.filter(doc => doc.source === 'demo').map(doc => doc.id));
  const ids = workspace.checkedDocIds.filter(id => !switched || !demos.has(id));
  if ((switched || !updating) && !ids.includes(importedId)) ids.push(importedId);
  return { switched, checkedDocIds: ids };
}

export interface QaOverview {
  hasUserMaterial: boolean;
  checkedCount: number;
  incompleteCount?: number;
  chunkCount: number;
  charCount: number;
  typesLabel: string;
  readLabel: string;
  summaryText: string;
  suggestions: string[];
  suggestionNotes?: Array<string | null>;
}

function docCharCount(doc: Doc): number {
  if (typeof doc.charCount === 'number' && Number.isFinite(doc.charCount)) return doc.charCount;
  return typeof doc.readerText === 'string' ? doc.readerText.length : 0;
}

function topicOfDoc(doc: Doc, chunks: Chunk[]): string | null {
  const own = chunks.filter((chunk) => chunk.docId === doc.id);
  const heading = own
    .map((chunk) => (typeof chunk.heading === 'string' ? chunk.heading.trim() : ''))
    .find((text) => text.length >= 2 && text.length <= 18 && text !== doc.title);
  if (heading) return heading;
  for (const chunk of own) {
    for (const term of chunk.terms ?? []) {
      if (typeof term === 'string' && term.trim().length >= 2 && term.trim().length <= 12) {
        return term.trim();
      }
    }
  }
  return null;
}

// 资料概览与三条建议严格基于当前实际勾选范围计算，勾选变化时立即变化
export function buildQaOverview(
  docs: Doc[],
  chunks: Chunk[],
  checkedDocIds: string[],
  readRanges: ReadRange[] | undefined,
): QaOverview {
  const ids = [...new Set((checkedDocIds ?? []).filter(Boolean))];
  const idSet = new Set(ids);
  const checkedDocs = ids
    .map((id) => (docs ?? []).find((doc) => doc.id === id))
    .filter((doc): doc is Doc => Boolean(doc));
  const checkedChunks = (chunks ?? []).filter((chunk) => idSet.has(chunk.docId));
  const charCount = checkedDocs.reduce((sum, doc) => sum + docCharCount(doc), 0);
  const typeCounts = new Map<DocType, number>();
  for (const doc of checkedDocs) {
    typeCounts.set(doc.type, (typeCounts.get(doc.type) ?? 0) + 1);
  }
  const typesLabel =
    [...typeCounts.entries()]
      .map(([type, count]) => `${DOC_TYPE_LABELS[type] ?? type} ${count} 份`)
      .join('、') || '未勾选';
  const reading = summarizeCurrentReading(docs, ids, readRanges ?? []);
  let readLabel = '未勾选资料';
  if (checkedDocs.length > 0) {
    if (reading.incompleteCount === 0) {
      readLabel = `已读 ${reading.readCount} 份（全部读过）`;
    } else if (reading.readCount === 0 && reading.partialCount === 0) {
      readLabel = `尚未读过（未读 ${reading.unreadCount} 份）`;
    } else {
      const parts = [`已读 ${reading.readCount} 份`];
      if (reading.partialCount > 0) parts.push(`部分读过 ${reading.partialCount} 份`);
      if (reading.unreadCount > 0) parts.push(`未读 ${reading.unreadCount} 份`);
      readLabel = parts.join(' · ');
    }
  }
  const summaryText =
    checkedDocs.length === 0
      ? '尚未勾选资料：先在左侧勾选要检索的资料，概览与三条建议会随勾选即时更新。'
      : `已勾选 ${checkedDocs.length} 份资料（${typesLabel}），共 ${charCount} 字。${readLabel}。`;

  let suggestions: string[] = [];
  let suggestionNotes: Array<string | null> = [];
  const uploaded = checkedDocs.filter(doc => doc.source === 'user');
  const personal = checkedDocs.filter(doc => doc.source !== 'demo');
  const preferred = uploaded.length ? uploaded : personal.length ? personal : checkedDocs;
  const presetDemoOnly =
    checkedDocs.length > 0 && checkedDocs.every((doc) => doc.source === 'demo');
  const hasSamplingGrid = checkedDocs.some((doc) => doc.title === '抽检记录_100条');
  const hasReviewNote = checkedDocs.some((doc) => doc.title === '筛查规则复盘笔记');
  if (checkedDocs.length > 0 && presetDemoOnly && hasSamplingGrid && hasReviewNote) {
    suggestions = [
      '把抽检规则的阈值从 3 调到 4，命中率和召回率会怎么变？',
      '命中率和召回率的分母有什么不同？',
      '这份资料里的规则在明年还适用吗？',
    ];
    suggestionNotes = [null, null, '资料没写，看它会不会硬答'];
  } else if (checkedDocs.length > 0) {
    const d1 = preferred[0];
    const d2 = preferred[1];
    const last = preferred[preferred.length - 1];
    const topic = topicOfDoc(d1, checkedChunks);
    const csvDoc = preferred.find(doc => doc.type === 'csv');
    suggestions = [
      topic
        ? `《${d1.title}》里的“${topic}”是什么意思？`
        : `《${d1.title}》的核心结论是什么？`,
      d2
        ? `《${d1.title}》和《${d2.title}》在关键概念上有什么区别？`
        : `《${d1.title}》里哪些地方最容易混淆？`,
      csvDoc
        ? `《${csvDoc.title}》的数据里有哪些边界情况需要注意？`
        : `《${last.title}》有哪些反例或容易出错的地方？`,
    ];
  }
  return {
    hasUserMaterial: personal.length > 0,
    checkedCount: checkedDocs.length,
    incompleteCount: reading.incompleteCount,
    chunkCount: checkedChunks.length,
    charCount,
    typesLabel,
    readLabel,
    summaryText,
    suggestions,
    suggestionNotes,
  };
}
