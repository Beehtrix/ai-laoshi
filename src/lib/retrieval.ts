// R3-1 检索特征与重排辅助：中文双字 BM25 之上补英文标识、数字单位、表头、邻句、否定、定义与反例
import type { QaScopeSummary, RetrievalMode, SearchHit, SearchResponse } from './types.ts';
import {
  extractNumberUnits,
  normalizeIdentifierKey,
  tokenize,
  type NumberUnit,
} from './tokenize.ts';

export const RETRIEVAL_TOP_K = 8;
export const CHAPTER_TOP_K = 10;
export const LOCAL_ANSWER_TOP_K = 5;
export const LEXICAL_MODE_LABEL = '词法检索模式';
export const HYBRID_MODE_LABEL = '混合检索模式';

export interface RetrievalModeInfo {
  mode: RetrievalMode;
  label: string;
  vectorAvailable: boolean;
}

export interface VectorCandidate {
  chunkId: string;
  score: number;
}

export interface VectorModule {
  name?: string;
  available?: boolean;
  isAvailable?: () => boolean;
  search: (
    query: string,
    options: { docIds: string[]; limit: number },
  ) => VectorCandidate[] | Promise<VectorCandidate[]>;
}

// 向量模块只有被显式传入且自报可用时才参与；默认与异常情况均退回词法检索
export function resolveRetrievalMode(vectorModule?: VectorModule | null): RetrievalModeInfo {
  let available = false;
  if (vectorModule) {
    try {
      available =
        typeof vectorModule.isAvailable === 'function'
          ? vectorModule.isAvailable() === true
          : vectorModule.available === true;
    } catch {
      available = false;
    }
  }
  return available
    ? { mode: 'hybrid', label: HYBRID_MODE_LABEL, vectorAvailable: true }
    : { mode: 'lexical', label: LEXICAL_MODE_LABEL, vectorAvailable: false };
}

export const NEGATION_TERMS = [
  '并不是',
  '不是',
  '并非',
  '而非',
  '而不是',
  '不能',
  '不得',
  '不会',
  '不可',
  '不为',
  '不包括',
  '不属于',
  '不含',
  '没有',
  '未能',
  '未经',
  '无需',
  '不必',
  '不要',
  '严禁',
  '禁止',
  '避免',
  '错误',
  '不对',
  '不成立',
  '未提醒',
  '未命中',
  '未读',
  '无条件',
  '无依据',
];

export function locateNegations(text: string): string[] {
  const found: { term: string; index: number }[] = [];
  for (const term of NEGATION_TERMS) {
    const index = text.indexOf(term);
    if (index >= 0) found.push({ term, index });
  }
  found.sort((a, b) => a.index - b.index || b.term.length - a.term.length);
  return [...new Set(found.map((item) => item.term))];
}

export interface SentenceSpan {
  text: string;
  start: number;
  end: number;
}

export function splitSentencesWithOffsets(text: string): SentenceSpan[] {
  const out: SentenceSpan[] = [];
  const re = /[^。！？；!?;\n]+[。！？；!?;]?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const raw = match[0];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lead = raw.indexOf(trimmed);
    out.push({
      text: trimmed,
      start: match.index + lead,
      end: match.index + lead + trimmed.length,
    });
  }
  if (out.length === 0 && text.trim()) {
    const trimmed = text.trim();
    out.push({ text: trimmed, start: 0, end: trimmed.length });
  }
  return out;
}

const NON_DEFINITION_LABELS =
  /^(?:反例|错例|错误|示例|例|例如|注意|提示|说明|边界|结论|步骤|原因|问题|条件|限制|风险|做法|流程|场景|结果|备注|补充|答案|选项|解析|口诀|误区|例外|待办|记录)/;

export function isDefinitionSentence(sentence: string): boolean {
  const t = sentence.trim();
  if (!t) return false;
  if (/(?:是指|指的是|定义为|叫做|称为|又称|简称|意思是)/.test(t)) return true;
  const colon = t.search(/[：:]/);
  if (colon >= 2 && colon <= 18) {
    const label = t.slice(0, colon).trim();
    if (!NON_DEFINITION_LABELS.test(label)) return true;
  }
  if (/^(?:所谓|其中)[^。]{0,18}(?:是指|指的是|是|即)/.test(t)) return true;
  if (
    /^[\u4e00-\u9fffA-Za-z0-9_（）()·\-]{2,14}(?:是|即)[^。]{4,}/.test(t) &&
    !NON_DEFINITION_LABELS.test(t) &&
    !/^(?:这|那|它|他|她|但|而|可|却|就|都|也|还|只|不)/.test(t)
  ) {
    return true;
  }
  return false;
}

export function isCounterexampleSentence(sentence: string): boolean {
  return /反例|错误示例|错例|反面例子|常见错误|不成立|不能硬写成|不能写成|不能当作|不得写成|不等于/.test(
    sentence,
  );
}

export function detectTableHeader(text: string): string | undefined {
  const lines = text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  const first = lines[0];
  if (/^表头[：:]/.test(first)) return first.replace(/^表头[：:]\s*/, '').trim() || undefined;
  const delimiter = first.includes('｜') ? '｜' : first.includes('|') ? '|' : first.includes('\t') ? '\t' : '';
  if (!delimiter) return undefined;
  const columns = first.split(delimiter).filter((cell) => cell.trim()).length;
  if (columns < 2 || lines.length < 2) return undefined;
  const secondCols = lines[1].split(delimiter).filter((cell) => cell.trim()).length;
  if (secondCols === columns) return first;
  // 抽检记录等按“表头 ｜ 值 · 表头 值”展开的行：表头列数 = 第二行 “·” 数 + 1
  const dotCols = lines[1].split('·').length;
  if (delimiter === '｜' && lines[1].includes('·') && dotCols === columns) return first;
  return undefined;
}

export interface QueryAnalysis {
  raw: string;
  lower: string;
  compact: string;
  tokens: string[];
  chineseBigrams: string[];
  identifiers: string[];
  identifierKeys: string[];
  numbers: string[];
  units: string[];
  numberUnits: NumberUnit[];
  negationTerms: string[];
  asksDefinition: boolean;
  asksNegation: boolean;
  asksCounterexample: boolean;
  asksTable: boolean;
}

// 问句词只从打分输入中去掉。否定、数字、单位及问题意图仍取自原问。
export function stripQuestionWords(question: string): string {
  const cleaned = question.replace(/为什么|为何|什么是|是什么意思|怎么计算|如何计算|怎么算|如何算|怎么变|怎么|如何|分别|是什么|有什么|有哪些|哪些|多少|哪几种|请问|请解释|请说明|能否|怎样|吗|呢/g, ' ')
    // 避免全大写缩写被重复打分为单个字母，保留驼峰标识和原始外发问题。
    .replace(/\b[A-Z]{2,}\b/g, acronym => acronym.toLowerCase())
    .replace(/[，、？?！!。；;：:]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length >= 2 ? cleaned : question.trim();
}

// 只判断本机原句能否直接回答。保留原始提问和检索结果供定位及发送前确认。
const genericTerms = new Set('公式 方法 规则 功能 结构 条件 影响 关系 区别 计算 问题 资料 部分 因素 第一 第二 等式 不等 不变 规定 提高'.split(' '));
export function offlineTerms(question: string) {
  const meaningful = stripQuestionWords(question).replace(/什么时候|会怎样|什么|时候|哪里|哪个|哪|啥|如果|自己|可以|需要|一下|意思|过程|作用|内容|做法|的|了|和|与|是|在/g, ' ');
  return [...new Set(tokenize(meaningful))].filter(t => t.length >= 2);
}
export function isSpecificTerm(term: string) {
  return !genericTerms.has(term);
}

export function analyzeQuery(rawQuery: string, scoringText = rawQuery): QueryAnalysis {
  const raw = rawQuery.trim();
  const lower = scoringText.trim().toLowerCase();
  const tokens = [...new Set(tokenize(scoringText))];
  const chineseBigrams = tokens.filter((t) => /^[\u4e00-\u9fff]{2}$/.test(t));
  const identifierSet = new Set<string>();
  for (const match of raw.matchAll(/[A-Za-z_][A-Za-z0-9_-]*/g)) {
    identifierSet.add(match[0].toLowerCase());
  }
  const identifiers = [...identifierSet];
  const identifierKeys = [...new Set(identifiers.map((id) => normalizeIdentifierKey(id)).filter(Boolean))];
  const numberUnits = extractNumberUnits(raw);
  const numbers = [...new Set(numberUnits.map((item) => item.number))];
  const units = [...new Set(numberUnits.map((item) => item.unit).filter(Boolean))];
  const negationTerms = locateNegations(raw);
  return {
    raw,
    lower,
    compact: lower.replace(/\s+/g, ''),
    tokens,
    chineseBigrams,
    identifiers,
    identifierKeys,
    numbers,
    units,
    numberUnits,
    negationTerms,
    asksDefinition: /什么是|是什么|啥是|定义|含义|意思|指的是|是指|口径|怎么算|如何算|怎么计算|如何计算|怎么数|区别|异同|联系|关系/.test(
      raw,
    ),
    asksNegation: /不是|并非|不能|不得|不应|不包括|不属于|错误的是|不正确|哪项不是|哪些不是|否定/.test(
      raw,
    ),
    asksCounterexample: /反例|错误示例|错例|边界|例外|不成立|不能写成|不能硬写|举一个例子|举个例子|举例|例子/.test(
      raw,
    ),
    asksTable: /表头|表格|列名|哪一行|行号|字段名|csv/i.test(raw),
  };
}

export function buildZeroHitSuggestions(summary?: QaScopeSummary | null): string[] {
  const tips = [
    '换用资料里出现过的原词、英文标识或“数字 + 单位”再试一次。',
    '到左侧核对勾选范围，确认相关章节所在的资料已勾选。',
    '把问题拆短：先问定义或口径，再追问条件、反例或表格里的具体行。',
  ];
  if (summary && summary.incompleteCount > 0) {
    tips.push('勾选范围里还有未读资料，可以先打开原文核对相关章节后再问。');
  }
  return tips;
}

export function selectLocalHits(hits: SearchHit[], limit = LOCAL_ANSWER_TOP_K): SearchHit[] {
  return hits.slice(0, Math.max(0, limit));
}

export function lexicalSearchResponse(
  hits: SearchHit[],
  info: RetrievalModeInfo = resolveRetrievalMode(null),
): SearchResponse {
  return {
    hits,
    mode: info.mode,
    modeLabel: info.label,
    vectorAvailable: info.vectorAvailable,
  };
}

// 显式传入可用向量模块时，用向量名次对词法候选做融合重排；否则保持纯词法结果
export async function fuseWithVectorModule(
  query: string,
  lexicalHits: SearchHit[],
  allowedDocIds: string[],
  vectorModule: VectorModule | null | undefined,
  limit: number,
): Promise<SearchResponse> {
  const info = resolveRetrievalMode(vectorModule);
  if (info.mode !== 'hybrid' || !vectorModule) {
    return lexicalSearchResponse(lexicalHits.slice(0, limit), resolveRetrievalMode(null));
  }
  try {
    const vectorHits = await vectorModule.search(query, {
      docIds: [...new Set(allowedDocIds)],
      limit: Math.max(limit * 3, 24),
    });
    if (!Array.isArray(vectorHits) || vectorHits.length === 0) {
      return lexicalSearchResponse(lexicalHits.slice(0, limit), resolveRetrievalMode(null));
    }
    const vectorRank = new Map<string, number>();
    vectorHits.forEach((candidate, index) => {
      if (!candidate || typeof candidate.chunkId !== 'string') return;
      if (!vectorRank.has(candidate.chunkId)) vectorRank.set(candidate.chunkId, index + 1);
    });
    const lexicalRank = new Map<string, number>();
    lexicalHits.forEach((hit, index) => {
      if (!lexicalRank.has(hit.chunkId)) lexicalRank.set(hit.chunkId, index + 1);
    });
    const fused = lexicalHits
      .map((hit, index) => {
        const lex = lexicalRank.get(hit.chunkId) ?? index + 1;
        const vec = vectorRank.get(hit.chunkId);
        const score = 1 / (60 + lex) + (vec ? 1 / (60 + vec) : 0);
        return { hit, score };
      })
      .sort((a, b) => b.score - a.score || b.hit.score - a.hit.score);
    return {
      hits: fused.slice(0, limit).map((entry) => entry.hit),
      mode: 'hybrid',
      modeLabel: HYBRID_MODE_LABEL,
      vectorAvailable: true,
    };
  } catch {
    // 向量模块自报可用但实际调用失败时，诚实退回词法模式
    return lexicalSearchResponse(lexicalHits.slice(0, limit), resolveRetrievalMode(null));
  }
}
