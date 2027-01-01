// R4-2 证据驱动的顺序步进图（非概率算法资料）
// 仅按原文原句顺序抽取步骤与中间变量；不套用百格、不联网、不执行任何脚本
import { protectMath } from './mathText.ts';
import { createSourceAnchor } from './sourceAnchor.ts';
import type { Chunk, Citation, Doc } from './types.ts';

export interface StepVariableState {
  name: string;
  value: string;
  numeric: number | null;
  changed: boolean;
  action: string;
  quote: string;
}

export interface StepItem {
  id: string;
  order: number;
  text: string;
  docId: string;
  docTitle: string;
  heading: string;
  chunkId: string;
  citation: Citation;
  variables: StepVariableState[];
  start: number;
  end: number;
}

export interface StepDiagramData {
  id: string;
  title: string;
  docId: string;
  docTitle: string;
  kind: 'algorithm';
  steps: StepItem[];
  note: string;
}

export interface StepNavState {
  index: number;
  history: number[];
}

export function createStepNav(): StepNavState {
  return { index: 0, history: [] };
}

function clampIndex(index: number, total: number): number {
  if (!Number.isFinite(index) || total <= 0) return 0;
  return Math.min(Math.max(0, Math.trunc(index)), total - 1);
}

export function stepNavigate(state: StepNavState, target: number, total: number): StepNavState {
  if (total <= 0) return { index: 0, history: [] };
  const next = clampIndex(target, total);
  if (next === state.index) return state;
  return {
    index: next,
    history: [...state.history, state.index].slice(-24),
  };
}

export function stepPrev(state: StepNavState, total: number): StepNavState {
  return stepNavigate(state, state.index - 1, total);
}

export function stepNext(state: StepNavState, total: number): StepNavState {
  return stepNavigate(state, state.index + 1, total);
}

// 退回：回到上一次查看过的步骤（不是简单上一步，而是导航历史回退）
export function stepBack(state: StepNavState, total: number): StepNavState {
  if (state.history.length === 0) return state;
  const history = state.history.slice(0, -1);
  const previous = state.history[state.history.length - 1];
  return { index: clampIndex(previous, total), history };
}

export function stepRestart(total: number): StepNavState {
  return { index: total > 0 ? 0 : 0, history: [] };
}

interface LineSpan {
  text: string;
  start: number;
  end: number;
}

function lineSpansFromChunk(doc: Doc, chunk: Chunk): LineSpan[] {
  const slice = doc.readerText.slice(chunk.start, chunk.end);
  const lines = chunk.text.split('\n');
  const spans: LineSpan[] = [];
  let cursor = 0;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!isStepLine(trimmed)) continue;
    let local = slice.indexOf(trimmed, cursor);
    if (local < 0) local = slice.indexOf(trimmed);
    if (local < 0) local = 0;
    const start = chunk.start + local;
    const end = Math.min(doc.readerText.length, start + trimmed.length);
    spans.push({ text: trimmed, start, end });
    if (local >= 0) cursor = local + trimmed.length;
  }
  return spans;
}

function splitSentenceSpans(text: string, baseStart: number): LineSpan[] {
  const out: LineSpan[] = [];
  const enders = new Set(['。', '！', '？', '!', '?']);
  const closers = new Set(['”', '’', '」', '』', '）', ')', '】', ']', '》', '"', "'"]);
  let start = 0;
  let i = 0;
  const push = (s: number, e: number) => {
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    if (e > s) out.push({ text: text.slice(s, e), start: baseStart + s, end: baseStart + e });
  };
  while (i < text.length) {
    const ch = text[i];
    if (enders.has(ch)) {
      let end = i + 1;
      while (end < text.length && closers.has(text[end])) end++;
      push(start, end);
      i = end;
      start = end;
      continue;
    }
    i++;
  }
  push(start, text.length);
  return out;
}

function buildCitation(
  index: number,
  doc: Doc,
  chunk: Chunk,
  quote: string,
  start: number,
  end: number,
  notebookId?: string,
): Citation {
  const anchor =
    notebookId && start >= 0 && end > start && end <= doc.readerText.length
      ? createSourceAnchor(doc, notebookId, start, end) ?? undefined
      : undefined;
  return {
    index,
    chunkId: chunk.id,
    docId: doc.id,
    docTitle: doc.title,
    heading: chunk.heading,
    text: quote,
    ...(anchor ? { anchor } : {}),
  };
}

const STEP_HEADING_RE = /(算法|步骤|流程|操作步骤|操作流程|排序|查找)/;
const STEP_MARKER_RE = /^(?:第\s*[一二三四五六七八九十百\d]+\s*步|步骤\s*\d+|step\s*\d+)/i;
const NUMBERED_ITEM_RE = /^(?:\d+[.、)]|[（(]\d+[）)]|[-*•])\s*/;

function isStepLine(line: string): boolean {
  return Boolean(line) && !/[｜|]|!\[\[|!\[[^\]]*\]\s*\(/.test(protectMath(line).masked);
}

export function isStepQuestion(question: string): boolean {
  return /步骤|算法|流程|步进|中间变量|窗口去重/.test(question);
}

export function hasStepSequence(hit: Pick<Citation, 'text' | 'heading'>): boolean {
  const lines = hit.text.split('\n').map(line => line.trim()).filter(isStepLine);
  return lines.filter(line => STEP_HEADING_RE.test(hit.heading ?? '') || STEP_MARKER_RE.test(line)).length >= 2;
}

function findAlgorithmSectionSteps(doc: Doc, docChunks: Chunk[]): LineSpan[] {
  const out: LineSpan[] = [];
  for (const chunk of docChunks) {
    if (!STEP_HEADING_RE.test(chunk.heading)) continue;
    const lines = lineSpansFromChunk(doc, chunk).filter(
      (line) => line.text.length >= 3 && !/^#{1,6}\s/.test(line.text),
    );
    if (lines.length >= 1) out.push(...lines);
  }
  return out;
}

// —— 受控算术解析：只允许数字、已赋值的数值变量与 + - * / 括号，绝不执行脚本 ——
function tokenizeExpression(input: string): string[] | null {
  const s = input.replace(/\s+/g, '');
  if (!s) return null;
  const tokens: string[] = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < s.length && /[0-9.]/.test(s[j])) j++;
      const piece = s.slice(i, j);
      if (!/^\d+(?:\.\d+)?$/.test(piece)) return null;
      tokens.push(piece);
      i = j;
    } else if (/[A-Za-z_\u4e00-\u9fa5]/.test(ch)) {
      let j = i;
      while (j < s.length && /[A-Za-z0-9_\u4e00-\u9fa5]/.test(s[j])) j++;
      tokens.push(s.slice(i, j));
      i = j;
    } else if ('+-*/×÷()（）'.includes(ch)) {
      tokens.push(ch === '×' ? '*' : ch === '÷' ? '/' : ch === '（' ? '(' : ch === '）' ? ')' : ch);
      i++;
    } else {
      return null;
    }
  }
  return tokens;
}

function evaluateExpression(input: string, numericVars: Map<string, number>): number | null {
  const tokens = tokenizeExpression(input);
  if (!tokens) return null;
  let pos = 0;
  const peek = () => tokens[pos];
  const parseFactor = (): number | null => {
    const token = peek();
    if (!token) return null;
    if (token === '+' || token === '-') {
      pos++;
      const value = parseFactor();
      if (value === null) return null;
      return token === '-' ? -value : value;
    }
    if (token === '(') {
      pos++;
      const value = parseExpr();
      if (value === null || peek() !== ')') return null;
      pos++;
      return value;
    }
    if (/^\d+(?:\.\d+)?$/.test(token)) {
      pos++;
      return Number(token);
    }
    if (/^[A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5]*$/.test(token)) {
      if (!numericVars.has(token)) return null;
      pos++;
      return numericVars.get(token)!;
    }
    return null;
  };
  const parseTerm = (): number | null => {
    let value = parseFactor();
    if (value === null) return null;
    while (peek() === '*' || peek() === '/') {
      const op = peek();
      pos++;
      const right = parseFactor();
      if (right === null) return null;
      if (op === '/' && right === 0) return null;
      value = op === '*' ? value * right : value / right;
    }
    return value;
  };
  const parseExpr = (): number | null => {
    let value = parseTerm();
    if (value === null) return null;
    while (peek() === '+' || peek() === '-') {
      const op = peek();
      pos++;
      const right = parseTerm();
      if (right === null) return null;
      value = op === '+' ? value + right : value - right;
    }
    return value;
  };
  const result = parseExpr();
  if (result === null || pos !== tokens.length || !Number.isFinite(result)) return null;
  return result;
}

function formatNumeric(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(4)));
}

interface VarInternal {
  name: string;
  value: string;
  numeric: number | null;
  changed: boolean;
  action: string;
  quote: string;
}

interface StepChange {
  name: string;
  value: string;
  numeric: number | null;
  action: string;
  quote: string;
}

const IDENT_STOPWORDS = new Set([
  'if',
  'then',
  'else',
  'for',
  'while',
  'in',
  'of',
  'and',
  'or',
  'not',
  'true',
  'false',
  'null',
  'step',
  'steps',
  'return',
  'to',
  'by',
  'at',
  'least',
  'most',
  'is',
  'are',
  'be',
  'as',
  'on',
  'off',
  'o',
  'n',
  'log',
]);

const CHINESE_VARIABLE_TERMS = [
  '有效记录数',
  '窗口有效记录数',
  '窗口跨度',
  '窗口长度',
  '去重命中数',
  '命中数',
  '命中率',
  '召回率',
  '覆盖率',
  '提醒总数',
  '真实问题总数',
  '提醒阈值',
  '阈值',
];

function extractStepChanges(
  stepText: string,
  numericVars: Map<string, number>,
): { changes: StepChange[]; mentioned: string[] } {
  const changes: StepChange[] = [];
  const mentioned: string[] = [];
  const changedNames = new Set<string>();
  const pushChange = (change: StepChange) => {
    if (!change.name) return;
    changes.push(change);
    changedNames.add(change.name);
  };
  const conditional = /(若|如果|当(?!前)|否则|直至|直到)/.test(stepText);

  // 1) 显式赋值：x = 0 / left = 0 / y = x * 3 / 覆盖率记为“条件未定义”
  const assignRe =
    /([A-Za-z_][A-Za-z0-9_]*|[\u4e00-\u9fa5][\u4e00-\u9fa5A-Za-z0-9_]{1,11})\s*(?:=|＝|←|<-|初始化为|初值为|初始值为|赋值为|置为|设为|记为)\s*([^\s，。；,;]+(?:\s*[+\-*/×÷]\s*[^\s，。；,;]+)*)/g;
  for (const match of stepText.matchAll(assignRe)) {
    const name = match[1].trim();
    if (maskedStopword(name) || name.length > 12) continue;
    const rawRhs = match[2].trim().replace(/^[“"'「『]+|[”"'」』]+$/g, '');
    if (!rawRhs) continue;
    const numeric = evaluateExpression(rawRhs, numericVars);
    if (numeric !== null) {
      pushChange({
        name,
        value: formatNumeric(numeric),
        numeric,
        action: `赋值 ${rawRhs} = ${formatNumeric(numeric)}`,
        quote: stepText,
      });
      numericVars.set(name, numeric);
    } else {
      pushChange({
        name,
        value: rawRhs,
        numeric: null,
        action: `赋值为 ${rawRhs}`,
        quote: stepText,
      });
      numericVars.delete(name);
    }
  }

  // 2) 空集合/空列表初始化
  for (const match of stepText.matchAll(
    /(?:空集合|空列表|空数组|空映射)\s*([A-Za-z_][A-Za-z0-9_]*|[\u4e00-\u9fa5]{1,8})/g,
  )) {
    const name = match[1].trim();
    if (!name || changedNames.has(name)) continue;
    pushChange({
      name,
      value: '空集合',
      numeric: null,
      action: '初始化为空集合',
      quote: stepText,
    });
    numericVars.delete(name);
  }

  // 3) 指针/序号移动（保留条件语义，不伪造无条件数值）
  const rightMovePatterns = [
    /(?:向右扩展|右移|向右移动|递增|加一)\s*([A-Za-z_][A-Za-z0-9_]*)/g,
    /([A-Za-z_][A-Za-z0-9_]*)\s*(?:向右扩展|右移|向右移动)/g,
  ];
  for (const pattern of rightMovePatterns) {
    for (const match of stepText.matchAll(pattern)) {
      const name = match[1].trim();
      if (!name || changedNames.has(name)) continue;
      const previous = numericVars.get(name);
      pushChange({
        name,
        value:
          previous !== undefined
            ? `${formatNumeric(previous)} + 1${conditional ? '（条件满足时）' : ''}`
            : `${name} + 1${conditional ? '（条件满足时）' : ''}`,
        numeric: null,
        action: conditional ? `右移/扩展（条件满足时）` : '右移/扩展（每步 +1）',
        quote: stepText,
      });
      numericVars.delete(name);
    }
  }
  for (const match of stepText.matchAll(
    /(?:向左收缩|左移|向左移动|递减|减一)\s*([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)\s*(?:向左收缩|左移|向左移动)/g,
  )) {
    const name = (match[1] ?? match[2] ?? '').trim();
    if (!name || changedNames.has(name)) continue;
    const previous = numericVars.get(name);
    pushChange({
      name,
      value:
        previous !== undefined
          ? `${formatNumeric(previous)} - 1${conditional ? '（条件满足时）' : ''}`
          : `${name} - 1${conditional ? '（条件满足时）' : ''}`,
      numeric: null,
      action: conditional ? '左移（条件满足时）' : '左移（每步 -1）',
      quote: stepText,
    });
    numericVars.delete(name);
  }

  // 4) 加入/移除/累加
  for (const match of stepText.matchAll(
    /(?:把|将)([^，。；]{1,24}?)(?:加入|放入|插入到?|记入)\s*([A-Za-z_][A-Za-z0-9_]*|[\u4e00-\u9fa5]{1,8})/g,
  )) {
    const what = match[1].trim();
    const name = match[2].trim();
    if (!name) continue;
    pushChange({
      name,
      value: `加入${what}（随输入变化）`,
      numeric: null,
      action: `加入${what}`,
      quote: stepText,
    });
    numericVars.delete(name);
  }
  for (const match of stepText.matchAll(
    /从\s*([A-Za-z_][A-Za-z0-9_]*|[\u4e00-\u9fa5]{1,8})\s*中?移除\s*([^，。；并]{1,24})/g,
  )) {
    const name = match[1].trim();
    const what = match[2].trim();
    if (!name) continue;
    pushChange({
      name,
      value: `移除${what}（随输入变化）`,
      numeric: null,
      action: `移除${what}`,
      quote: stepText,
    });
    numericVars.delete(name);
  }
  for (const match of stepText.matchAll(
    /累加\s*([A-Za-z_][A-Za-z0-9_]*|[\u4e00-\u9fa5][\u4e00-\u9fa5A-Za-z0-9_]{1,10})/g,
  )) {
    const name = match[1].trim();
    if (!name || changedNames.has(name)) continue;
    const previous = numericVars.get(name);
    pushChange({
      name,
      value:
        previous !== undefined
          ? `${formatNumeric(previous)} + 1（累加时）`
          : `${name} + 1（累加时，随输入变化）`,
      numeric: null,
      action: '累加（随输入变化）',
      quote: stepText,
    });
    numericVars.delete(name);
  }

  // 5) 变量引用：已知中文变量词 + 英文标识符（长词优先，避免“命中数”重复命中“去重命中数”）
  const sortedTerms = [...CHINESE_VARIABLE_TERMS].sort((a, b) => b.length - a.length);
  let spendText = stepText;
  for (const term of sortedTerms) {
    if (!spendText.includes(term)) continue;
    mentioned.push(term);
    spendText = spendText.split(term).join(' ');
  }
  for (const match of stepText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const ident = match[1];
    if (IDENT_STOPWORDS.has(ident.toLowerCase())) continue;
    if (mentioned.includes(ident)) continue;
    mentioned.push(ident);
  }
  return { changes, mentioned };
}

function maskedStopword(name: string): boolean {
  return IDENT_STOPWORDS.has(name.toLowerCase());
}

function advanceVariables(
  stepText: string,
  previous: Map<string, VarInternal>,
): StepVariableState[] {
  const numericVars = new Map<string, number>();
  for (const [name, state] of previous) {
    if (state.numeric !== null) numericVars.set(name, state.numeric);
    state.changed = false;
  }
  if (/[$\\]/.test(stepText)) return [];
  const { changes, mentioned } = extractStepChanges(stepText, numericVars);
  for (const change of changes) {
    const prior = previous.get(change.name);
    previous.set(change.name, {
      name: change.name,
      value: change.value,
      numeric: change.numeric,
      changed: true,
      action: change.action,
      quote: change.quote,
    });
    void prior;
  }
  const changedThisStep = new Set(changes.map((change) => change.name));
  for (const name of mentioned) {
    if (changedThisStep.has(name)) continue;
    const existing = previous.get(name);
    if (existing) continue;
    previous.set(name, {
      name,
      value: '随输入变化',
      numeric: null,
      changed: true,
      action: '本步首次出现（原文未给具体值）',
      quote: stepText,
    });
  }
  return Array.from(previous.values()).map((state) => ({ ...state }));
}

interface RawStep {
  text: string;
  start: number;
  end: number;
  chunk: Chunk;
}

function collectStepsForDoc(doc: Doc, docChunks: Chunk[]): RawStep[] {
  const out: RawStep[] = [];
  const algorithmLines = findAlgorithmSectionSteps(doc, docChunks);
  if (algorithmLines.length >= 2) {
    // 回查所属 chunk（保持原句与证据 chunk 对应）
    for (const chunk of docChunks) {
      if (!STEP_HEADING_RE.test(chunk.heading)) continue;
      for (const line of lineSpansFromChunk(doc, chunk)) {
        if (line.text.length < 3 || /^#{1,6}\s/.test(line.text)) continue;
        out.push({ ...line, chunk });
      }
    }
    return out;
  }
  for (const chunk of docChunks) {
    for (const line of lineSpansFromChunk(doc, chunk)) {
      if (!STEP_MARKER_RE.test(line.text)) continue;
      // 公式可能含句号、竖线和反斜杠。整行保留，变量提取同样按整行禁用。
      if (/[$\\]/.test(line.text)) {
        out.push({ ...line, chunk });
        continue;
      }
      const sentences = splitSentenceSpans(line.text, line.start);
      if (sentences.length > 0) {
        for (const sentence of sentences) out.push({ ...sentence, chunk });
      } else {
        out.push({ ...line, chunk });
      }
    }
  }
  if (out.length >= 2) return out;
  const numbered: RawStep[] = [];
  for (const chunk of docChunks) {
    for (const line of lineSpansFromChunk(doc, chunk)) {
      if (!NUMBERED_ITEM_RE.test(line.text)) continue;
      const cleaned = line.text.replace(NUMBERED_ITEM_RE, '').trim();
      if (cleaned.length < 3) continue;
      numbered.push({ ...line, chunk });
    }
  }
  return numbered.length >= 2 ? numbered : [];
}

// 只使用回答实际引用的段落，不能用同一本书里的其他段落补齐步骤。
export function freezeStepDiagram(
  question: string, docs: Doc[], chunks: Chunk[], citations: Citation[], notebookId: string,
): StepDiagramData | null {
  if (!isStepQuestion(question)) return null;
  const cited = new Map(citations.map(hit => [hit.chunkId, hit]));
  const matching = chunks.filter(chunk => {
    const hit = cited.get(chunk.id);
    return hit?.docId === chunk.docId && Boolean(hit.text.trim()) && chunk.text.includes(hit.text.trim());
  }).map(chunk => {
    const text = cited.get(chunk.id)!.text.trim();
    const start = chunk.start + chunk.text.indexOf(text);
    return { ...chunk, text, start, end: start + text.length };
  });
  const ids = [...new Set(citations.map(c => c.docId))];
  const inRankOrder = ids.flatMap(id => docs.filter(doc => doc.id === id));
  const diagram = buildStepDiagram(inRankOrder, matching, ids, notebookId);
  if (!diagram) return null;
  for (const step of diagram.steps) {
    // 同一命中段在本地可能有多个句级引用，联网则可能整段只有一个编号。
    const sameChunk = citations.filter(hit => hit.docId === step.docId && hit.chunkId === step.chunkId);
    const source = sameChunk.find(hit => hit.snapshot?.quote === step.text ||
      (hit.anchor?.start === step.start && hit.anchor.end === step.end)) ?? sameChunk[0];
    if (!source) return null;
    step.citation.index = source.index;
  }
  return diagram;
}

export function buildStepDiagram(
  docs: Doc[],
  chunks: Chunk[],
  checkedDocIds: string[],
  notebookId?: string,
): StepDiagramData | null {
  const scope = new Set(checkedDocIds);
  const activeDocs = docs.filter((doc) => scope.has(doc.id) && doc.type !== 'csv');
  if (activeDocs.length === 0) return null;
  const scopedChunks = chunks.filter((chunk) => scope.has(chunk.docId));

  let chosen: { doc: Doc; rawSteps: RawStep[] } | null = null;
  // 优先显式“算法/步骤/流程”小节，其次“第一步/第二步”等原句标记
  for (const doc of activeDocs) {
    const docChunks = scopedChunks
      .filter((chunk) => chunk.docId === doc.id)
      .sort((a, b) => a.order - b.order || a.start - b.start);
    if (docChunks.length === 0) continue;
    const algorithmLines = findAlgorithmSectionSteps(doc, docChunks);
    if (algorithmLines.length >= 2) {
      const steps = collectStepsForDoc(doc, docChunks);
      if (steps.length >= 2) {
        chosen = { doc, rawSteps: steps };
        break;
      }
    }
  }
  if (!chosen) {
    for (const doc of activeDocs) {
      const docChunks = scopedChunks
        .filter((chunk) => chunk.docId === doc.id)
        .sort((a, b) => a.order - b.order || a.start - b.start);
      if (docChunks.length === 0) continue;
      const steps = collectStepsForDoc(doc, docChunks);
      if (steps.length >= 2) {
        chosen = { doc, rawSteps: steps };
        break;
      }
    }
  }
  if (!chosen) return null;

  let citeIdx = 1;
  const state = new Map<string, VarInternal>();
  const steps: StepItem[] = [];
  for (const raw of chosen.rawSteps) {
    if (steps.length >= 24) break;
    const variables = advanceVariables(raw.text, state);
    const citation = buildCitation(
      citeIdx++,
      chosen.doc,
      raw.chunk,
      raw.text,
      raw.start,
      raw.end,
      notebookId,
    );
    steps.push({
      id: `step-${chosen.doc.id}-${steps.length + 1}`,
      order: steps.length + 1,
      text: raw.text,
      docId: chosen.doc.id,
      docTitle: chosen.doc.title,
      heading: raw.chunk.heading,
      chunkId: raw.chunk.id,
      citation,
      variables: variables.map((variable) => ({ ...variable })),
      start: raw.start,
      end: raw.end,
    });
  }
  if (steps.length < 2) return null;
  return {
    id: `stepdiagram-${chosen.doc.id}`,
    title: `顺序步进图 · ${chosen.doc.title}`,
    docId: chosen.doc.id,
    docTitle: chosen.doc.title,
    kind: 'algorithm',
    steps,
    note: '按原句顺序前后步进；中间变量只取自原文可核对的赋值与更新，不套用固定格图。',
  };
}
