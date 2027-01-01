import { maskSpoilerAnswer,type AnswerLeakGuard } from './answerMask.ts';
import { flattenMath } from './board.ts';
import { checkArithmetic } from './arithmeticCheck.ts';
import { expandMathRange, mathSpans, normalizeMath, protectMath } from './mathText.ts';
import { createSourceAnchor, locatorForChunk, sourceRevisionOf } from './sourceAnchor.ts';
import type {
  AnswerClaim, AnswerClaimStatus, Citation, ClaimEvidenceRef, Doc, Scope, TurnVerification,
} from './types.ts';

// 旧学习本可能在做题之前就保存过算式核验。正文和逐句对照共用同一个显示规则。
export function visibleClaims(items:AnswerClaim[],noSpoiler:boolean){
  if(!noSpoiler)return items;
  return items.map(item=>item.statusLabel?.startsWith('算式不符')
    ? {...item,statusLabel:'算式不符'} : item);
}

export interface VerifyAnswerInput {
  noSpoiler?: boolean;
  practice?: AnswerLeakGuard;
  board?: 'lesson' | 'photo';
  teach?: boolean;
  strictness?: import('./settings').Strictness;
  question: string;
  resolvedQuestion?: string;
  answer: string;
  hits: Citation[];
  scope?: Scope;
  docs?: Doc[];
  aborted?: boolean;
  streaming?: boolean;
  finishReason?: string;
}

type Block = NonNullable<AnswerClaim['block']>;
type Mark = { index: number; quote?: string };
type Sentence = { block: Block; text: string; marks: Mark[]; complete: boolean };
type Source = { hit: Citation; doc?: Doc; notebookId?: string; parts: string[] };
const width = (s: string) => s.replace(/[！-～]/gu, ch => ch.normalize('NFKC'));

// 同一套扫描器用于流、句子归属和落盘。引句中的 E[X] 不会提前关闭外层标记。
function* markers(text: string) {
  const prefix = /[\[［【][ \t]*([0-9０-９]+)[ \t]*(?:([|｜])|(?=[\]］】\r\n]|$))/gu;
  let match;
  while ((match = prefix.exec(text))) {
    const from = prefix.lastIndex;
    let end = from, nested = 0;
    while (end < text.length && !/[\n\r]/.test(text[end])) {
      if (/[［【[]/.test(text[end])) nested++;
      if (/[\]］】]/.test(text[end])) {
        if (!nested) break;
        nested--;
      }
      end++;
    }
    const closed = end < text.length && !/[\n\r]/.test(text[end]);
    const quote = match[2] && closed ? text.slice(from, end).trim() : undefined;
    if (closed) end++;
    yield { start: match.index, end, index: Number(width(match[1])), quote, closed };
    prefix.lastIndex = end;
  }
}

function renderMarkers(text: string, render: (index: number, closed: boolean) => string) {
  let result = '', from = 0;
  for (const mark of markers(text)) {
    result += text.slice(from, mark.start) + render(mark.index, mark.closed);
    from = mark.end;
  }
  return result + text.slice(from);
}

// 导入时要逐个核对，包括与有效编号并排出现的无效编号。
export function* answerReferences(text:string) {
  const {masked,restore}=protectMath(text);
  for (const mark of markers(masked)) {
    yield {index:mark.index,closed:mark.closed,quote:mark.quote===undefined?undefined:restore(mark.quote)};
  }
}

// 已存回合把 [编号|引句] 收成 [编号]。导出时只恢复逐句核对过、仍在对应节中的引句。
export function restoreEvidenceQuotes(text:string,verification:TurnVerification|undefined,hits:Citation[]) {
  if(!verification)return text;
  const evidence=verification.items.flatMap(item=>item.evidence);
  const {masked,restore}=protectMath(text);
  let offset=0,cursor=0;
  const output:string[]=[];
  for(const mark of markers(masked)){
    const ev=evidence[cursor++];
    if(!mark.closed||mark.quote!==undefined||!ev?.quote||ev.index!==mark.index)continue;
    const hit=hits.find(h=>h.index===ev.index&&h.docId===ev.docId);
    if(!hit || !hit.text.includes(ev.quote) || /[\r\n]/.test(ev.quote) || Array.from(ev.quote).length>160)continue;
    const length=Array.from(normalizeMath(ev.quote).text).length;
    if(length<6||length>40)continue;
    output.push(restore(masked.slice(offset,mark.start)),'['+mark.index+'|'+ev.quote+']');
    offset=mark.end;
  }
  return output.join('')+restore(masked.slice(offset));
}

export function stripQuoteMarkers(streamText: string): string {
  const { masked, restore } = protectMath(streamText);
  return restore(renderMarkers(masked, (n, closed) => closed ? '[' + n + ']' : '')
    .replace(/[\[［【][ \t]*$/gmu, ''));
}

function frozenSources({ hits, docs, scope }: VerifyAnswerInput): Map<number, Source> {
  const sources = new Map<number, Source>();
  for (const hit of hits) {
    const { index, docId, snapshot, anchor } = hit;
    if (!Number.isSafeInteger(index) || index < 1 || !docId) continue;
    if ((anchor && anchor.sourceId !== docId) || (snapshot && snapshot.docId !== docId)) continue;
    const doc = docs?.find(d => d.id === docId);
    const rev = scope?.revisions.find(r => r.sourceId === docId);
    if (docs && !doc) continue;
    if (scope && (!scope.docIds.includes(docId) || !rev ||
      (anchor && anchor.notebookId !== scope.notebookId) || !(anchor?.revisionId || snapshot?.revisionId))) continue;
    const current = doc && sourceRevisionOf(doc);
    const ids = [anchor?.revisionId, snapshot?.revisionId, rev?.revisionId, current?.revisionId];
    const nums = [hit.revisionNo, snapshot?.revisionNo, rev?.revisionNo, current?.revisionNo];
    if (new Set(ids.filter(v => v != null)).size > 1 || new Set(nums.filter(v => v != null)).size > 1) continue;
    // 与发送清单同源；标题、提示词、命中标记和未发送的正文不能作为依据。
    const parts = [hit.text, hit.prevSentence, hit.nextSentence, hit.tableHeader]
      .filter((s): s is string => Boolean(s));
    sources.set(index, { hit, doc, notebookId: scope?.notebookId ?? anchor?.notebookId, parts });
  }
  return sources;
}

// 保留归一化字符到原始 UTF-16 偏移的映射。仅匹配同一实际片段，不跨段拼接。
function project(text: string) {
  let key = '';
  const offsets: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = width(text[i]);
    // 数值单位和紧邻数字的符号不能按行文标点抹掉。
    const symbol = ch === '%' || ch === '‰' || (/[.-]/.test(ch) && /[0-9０-９]/.test(text[i + 1] ?? ''));
    if (!symbol && /[\s\p{P}]/u.test(ch)) continue;
    key += ch;
    offsets.push(i);
  }
  return { key, offsets };
}

function nearest(text: string, part: string, hint: number): number {
  const before = text.lastIndexOf(part, hint);
  const after = text.indexOf(part, hint);
  return before < 0 || (after >= 0 && after - hint < hint - before) ? after : before;
}

// 逐字优先。若落在公式内，不允许沿用忽略标点的宽松路径丢掉括号或运算符。
function locate(part: string, quote: string, needle: string) {
  const spans = mathSpans(part);
  const at = part.indexOf(quote);
  if (at >= 0) return expandMathRange(spans, at, at + quote.length);
  const plain = project(part);
  const found = plain.key.indexOf(needle);
  if (found >= 0) {
    const start = plain.offsets[found], end = plain.offsets[found + needle.length - 1] + 1;
    if (!spans.some(s => s.start < end && s.end > start) && !/[\\$=]/.test(quote)) return { start, end };
  }
  if (!spans.length && !/[\\$]/.test(part + quote)) return null;
  const q = normalizeMath(quote).text;
  const mapped = normalizeMath(part);
  const pos = q ? mapped.text.indexOf(q) : -1;
  return pos < 0 ? null : expandMathRange(spans, mapped.starts[pos], mapped.ends[pos + q.length - 1]);
}

function evidenceOf(source: Source, quote?: string): ClaimEvidenceRef {
  const { hit, doc, notebookId, parts } = source;
  const base = {
    index: hit.index, docId: hit.docId, docTitle: hit.docTitle, docType: hit.docType,
    heading: hit.heading, locator: hit.locator, revisionNo: hit.revisionNo ?? hit.snapshot?.revisionNo,
    quote: '',
  };
  if (!quote) return base;
  const needle = project(quote).key;
  if (!needle) return base;
  for (const part of parts) {
    const range = locate(part, quote, needle);
    if (!range) continue;
    const { start: left, end: right } = range;
    const exact = part.slice(left, right);
    if (!doc || !notebookId) return { ...base, quote: exact };
    const hint = hit.sentStart ?? hit.anchor?.start ?? 0;
    const origin = nearest(doc.readerText, part, hint);
    let start = origin + left, end = origin + right;
    if (origin < 0) {
      // 相邻句和表头可能整理过空白，只重定位已经在发送片段中命中的文字。
      const full = project(doc.readerText);
      const exactKey = project(exact).key;
      const pos = nearest(full.key, exactKey, full.offsets.findIndex(offset => offset >= hint));
      if (pos < 0) continue;
      start = full.offsets[pos];
      end = full.offsets[pos + exactKey.length - 1] + 1;
    }
    const anchor = createSourceAnchor(doc, notebookId, start, end);
    if (!anchor) continue;
    const locator = doc.blocks?.length ? locatorForChunk(doc, anchor) : hit.locator;
    return { ...base, quote: anchor.quote ?? doc.readerText.slice(start, end), anchor, locator };
  }
  return base;
}

const pairs: Record<string, string> = { '“': '”', '‘': '’', '「': '」', '『': '』', '"': '"', "'": "'" };
function sentences(answer: string, restore: (s: string) => string): Sentence[] {
  const result: Sentence[] = [];
  answer.split(/\r?\n/).forEach((raw, line) => {
    const prefix = raw.match(/^\s*(?:(#{1,6})|([-+*])|(\d+[.、)]))\s+/);
    const kind = prefix?.[1] ? 'h' : prefix?.[2] ? 'ul' : prefix?.[3] ? 'ol' : 'p';
    const block: Block = { line, kind };
    const body = raw.slice(prefix?.[0].length ?? 0).trim();
    const missing = body.startsWith('【资料不足】');
    let text = '', marks: Mark[] = [], complete = false;
    const stack: string[] = [];
    let bold = false;
    function flush() {
      if (text.trim()) result.push({ text: text.trim(), marks, block, complete });
      text = '';
      marks = [];
      complete = false;
    }
    function prose(s: string) {
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (s.startsWith('**', i)) {
          if (complete && !missing && !bold) flush();
          text += '**';
          bold = !bold;
          i++;
          continue;
        }
        if (complete && !missing && !/[\s。！？!?；;.”’」』]/u.test(ch)) {
          if (bold) text += '**';
          flush();
          if (bold) text = '**';
        }
        text += ch;
        if (stack.length && ch === stack.at(-1)) stack.pop();
        else if (pairs[ch]) stack.push(pairs[ch]);
        if (!stack.length && (/[。！？!?；;]/u.test(ch) ||
          (ch === '.' && !/\d/.test(s[i + 1] ?? '')))) complete = true;
      }
    }
    let cursor = 0;
    for (const mark of markers(body)) {
      prose(body.slice(cursor, mark.start));
      marks.push({ index: mark.index, quote: mark.quote && restore(mark.quote) });
      text += '[' + mark.index + ']';
      cursor = mark.end;
    }
    prose(body.slice(cursor));
    flush();
  });
  return result;
}

// 未加引号时只把完整、逐字相同的原句当引文，避免把较长原文的任意后缀认证为引文。
function literalSentence(source: Source, prose: string) {
  const body = prose.replace(/[。？！!?.；;]$/u, '').trim();
  if (body.length < 6) return false;
  const boundary = /[。！？!?；;，,：:\n]/u;
  return source.parts.some(part => {
    const index = part.indexOf(body);
    if (index < 0) return false;
    const prefix = part.slice(0, index).trimEnd();
    const tail = part.slice(index + body.length).trimStart();
    return (!prefix || boundary.test(prefix.at(-1)!)) && (!tail || boundary.test(tail[0]));
  });
}

function hasNewNumber(text: string, context: string) {
  const numbers = (s: string) => width(s).replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/−/g, '-').match(/-?\d+(?:\.\d+)?[%‰]?/g) ?? [];
  const known = new Set<string>(numbers(context));
  return numbers(text).some(n => !known.has(n));
}

function assess(
  sentence: Sentence, order: number, sources: Map<number, Source>, question: string, incomplete: boolean,
  restore: (s: string) => string, board?: VerifyAnswerInput['board'], teach?: boolean, noSpoiler?: boolean,
): { claim: AnswerClaim; kept: boolean[] } {
  const { marks, block } = sentence;
  const valid = marks.filter(mark => sources.has(mark.index));
  const defaultKept = marks.map(mark => !valid.length || sources.has(mark.index));
  const masked = !valid.length
    ? (teach && marks.length ? sentence.text.replace(/\[\d+\]/g, '') : sentence.text)
    : sentence.text.replace(/\[(\d+)\]/g, (token, n) => sources.has(Number(n)) ? token : '');
  const text = restore(masked);
  const prose = restore(masked.replace(/\[\d+\]|\*\*/g, '')).trim();
  const attached = valid.map(({ index, quote }) => {
    const length = quote && Array.from(quote).length <= 160 ? Array.from(normalizeMath(quote).text).length : 0;
    return evidenceOf(sources.get(index)!, length >= 6 && length <= 40 ? quote : undefined);
  });
  const claim: AnswerClaim = {
    id: 'grounded-' + order, order, block, text, refs: valid.map(m => m.index),
    status: 'uncited', statusLabel: '', kind: 'paraphrase', kindLabel: '转述',
    evidence: attached, checks: [], conflictEvidence: [], missing: [], howToFix: [],
  };
  const label = (status: AnswerClaimStatus, statusLabel: string, extra: Partial<AnswerClaim> = {}, kept = defaultKept) =>
    ({ claim: { ...claim, status, statusLabel, ...extra }, kept });

  const withdrawnStrip = teach
    ? { text: restore(sentence.text.replace(/\[\d+\]/g, '')), refs: [] as number[], evidence: [] as ClaimEvidenceRef[] }
    : {};

  if (incomplete) return label('checking', '未写完', { incomplete: true });
  if (prose.startsWith('【资料不足】')) return label('uncited', '', { kind: 'missing', kindLabel: '资料不足' });
  if (!teach && marks.length && !valid.length) return label('withdrawn', '出处无效');
  const math = checkArithmetic(board || teach ? flattenMath(prose) : prose);
  const numeric = { kind: 'numeric' as const, kindLabel: '算式' };
  if (math && !math.ok) {
    const kept = teach ? marks.map(() => false) : defaultKept;
    return label('withdrawn', noSpoiler ? '算式不符' : '算式不符，应为 ' + math.expected, { ...numeric, ...withdrawnStrip }, kept);
  }

  const findQuote = (q: string) => valid.map(m => evidenceOf(sources.get(m.index)!, q));
  const pickQuoted = (m: RegExpMatchArray) => m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '';
  const explicitCue = /(?:原文|原句|讲义|教材|课本|(?<!生产|生活)资料|文中)/u;
  const explicit = /(?:原文|原句|讲义|教材|课本|(?<!生产|生活)资料|文中)[^“「『"‘”」』’。！？；\n]*(?:“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"|‘([^’]+)’)/gu;
  const explicitQuotes: string[] = [];
  for (const match of prose.matchAll(explicit)) {
    const quoted = pickQuoted(match);
    if (quoted) explicitQuotes.push(quoted);
  }
  const cueMatch = prose.match(explicitCue);
  if (cueMatch && cueMatch.index !== undefined) {
    const afterCue = prose.slice(cueMatch.index + cueMatch[0].length);
    const verbQuoted = /(?:写道|写着|写了|指出|提到|原话为|原文为|原句为|原文是|原句是|表述为)[：:，,\s]*(?:“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"|‘([^’]+)’)/gu;
    for (const match of afterCue.matchAll(verbQuoted)) {
      const quoted = pickQuoted(match);
      if (quoted) explicitQuotes.push(quoted);
    }
  }
  for (const quoted of explicitQuotes) {
    const checkSources = valid.length ? findQuote(quoted)
      : (teach ? Array.from(sources.values(), src => evidenceOf(src, quoted)) : []);
    if (!checkSources.some(ev => ev.quote)) {
      const kept = teach ? marks.map(() => false) : defaultKept;
      return label('withdrawn', '引文与原文不符', { kind: 'quote', kindLabel: '引文', ...withdrawnStrip }, kept);
    }
  }
  const direct = prose.match(
    /^(?:(?:原文|原句|讲义|教材|课本|资料|文中)(?:写道|写着|是|为|说|指出)?[：:，,]?\s*)?(?:“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"|‘([^’]+)’)\s*[。！!？?.]?$/u,
  );
  const directQuote = direct ? pickQuoted(direct) : '';
  const literal = valid.some(m => literalSentence(sources.get(m.index)!, prose));
  const candidate = directQuote || (literal ? prose : '');
  const exact = candidate ? findQuote(candidate) : [];
  if (exact.some(ev => ev.quote)) {
    const merged = exact.map((ev, i) => attached[i].quote ? attached[i] : ev);
    if (!teach) {
      return label('verified', '原文一致', { kind: 'quote', kindLabel: '引文', evidence: merged });
    }
    let vIdx = 0;
    const kept = marks.map(m => sources.has(m.index) && Boolean(merged[vIdx++]?.quote));
    let k = 0;
    const filteredText = restore(sentence.text.replace(/\[\d+\]/g, token => kept[k++] ? token : ''));
    const keptEv = merged.filter(ev => ev.quote);
    return label('verified', '原文一致', {
      kind: 'quote', kindLabel: '引文', text: filteredText,
      refs: keptEv.map(ev => ev.index), evidence: keptEv,
    }, kept);
  }
  if (directQuote && (valid.length > 0 || (teach && marks.length > 0))) {
    const kept = teach ? marks.map(() => false) : defaultKept;
    return label('withdrawn', '引文与原文不符', { kind: 'quote', kindLabel: '引文', ...withdrawnStrip }, kept);
  }
  if (math?.ok) {
    if (!teach) return label('verified', '已重算', numeric);
    let vIdx = 0;
    const kept = marks.map(m => sources.has(m.index) && Boolean(attached[vIdx++]?.quote));
    let k = 0;
    const filteredText = restore(sentence.text.replace(/\[\d+\]/g, token => kept[k++] ? token : ''));
    const keptEv = attached.filter(ev => ev.quote);
    return label('verified', '已重算', {
      ...numeric, text: filteredText, refs: keptEv.map(ev => ev.index), evidence: keptEv,
    }, kept);
  }
  if (teach) {
    let vIdx = 0;
    const kept = marks.map(m => sources.has(m.index) && Boolean(attached[vIdx++]?.quote));
    let k = 0;
    const filteredText = restore(sentence.text.replace(/\[\d+\]/g, token => kept[k++] ? token : ''));
    const keptEv = attached.filter(ev => ev.quote);
    const keptRefs = keptEv.map(ev => ev.index);
    const note = keptRefs.length && !/[=＝]/.test(prose) && hasNewNumber(
      board && block.kind === 'h' ? prose.replace(/^第 \d+ 步：/, '') : prose,
      [question, ...keptRefs.flatMap(idx => sources.get(idx)!.parts)].join('\n'),
    ) ? '数字待对照' : undefined;
    if (keptRefs.length) {
      return label('cited', '附原句可对照', {
        text: filteredText, refs: keptRefs, evidence: keptEv, ...(note ? { note } : {}),
      }, kept);
    }
    return label('uncited', '', { text: filteredText, refs: [], evidence: [] }, kept);
  }
  if (!/[=＝]/.test(prose) && hasNewNumber(board && block.kind==='h' ? prose.replace(/^第 \d+ 步：/,'') : prose,
    [question, ...valid.flatMap(m => sources.get(m.index)!.parts)].join('\n'))) claim.note = '数字待对照';
  if (valid.length) {
    return label('cited', attached.every(ev => ev.quote) ? '附原句可对照' : '原句待对照');
  }
  return label('uncited', block.kind === 'h' || /[？?：:]$/u.test(prose) ? '' : '未标出处');
}

export function hitLengthLimit(reason?: string): boolean {
  return /^(?:length|max_tokens|max_output_tokens)$/i.test(reason ?? '');
}

export function buildGroundedAnswer(input: VerifyAnswerInput): {
  cleanAnswer: string;
  verification: TurnVerification;
} {
  const sources = frozenSources(input);
  const supplements = new Set<number>();
  const g=input.practice;
  const answer=input.noSpoiler&&g?maskSpoilerAnswer(input.answer,g.answer,g.stem,true,g.spec,g.solvedSlots).text:input.answer;
  const rawText = input.teach
    ? answer.replace(/^\s*(?:\*\*)?【资料不足】(?:\*\*)?[\s：:，,]*/gm, '').replace(/【资料不足】/g, '')
    : answer;
  const text = input.strictness !== 'assist' ? rawText : rawText.split(/\r?\n/).map((raw,i)=>{
    if (!/^\s*(?:[-*+]\s+)?(?:\*\*)?【补充】/.test(raw)) return raw;
    if (supplements.size >= 2) return '';
    supplements.add(i);
    return renderMarkers(raw.replace(/^\s*(?:[-*+]\s+)?(?:\*\*)?【补充】(?:\*\*)?/,''),()=> '').trim().slice(0,80);
  }).join('\n');
  const { masked, restore } = protectMath(text);
  const parts = sentences(masked, restore);
  const question = [input.question, input.resolvedQuestion].join('\n');
  const assessed = parts.map((part, i) => assess(part, i + 1, sources, question,
    i === parts.length - 1 && (hitLengthLimit(input.finishReason) ||
      (Boolean(input.aborted || input.streaming) && !part.complete)), restore, input.board, input.teach, input.noSpoiler));
  const items = assessed.map(a => a.claim);
  const counts = { verified: 0, checking: 0, conflict: 0, withdrawn: 0, cited: 0, uncited: 0 };
  const boardLines = input.board ? text.split(/\r?\n/) : [];
  let laterSourceLine: number | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (supplements.has(item.block?.line ?? -1)) {
      Object.assign(item,{kind:'supplement',kindLabel:'AI 补充',status:'uncited',statusLabel:'',refs:[],evidence:[],checks:[]});
      continue;
    }
    if ((input.strictness === 'free' || input.teach) && item.status === 'uncited') item.statusLabel = '';
    if (!input.teach && item.status === 'uncited' && item.kind !== 'missing' && item.block?.line === laterSourceLine &&
        (!input.board || boardLines[item.block?.line ?? -1]?.trimStart().startsWith('依据：'))) {
      item.status = 'cited';
      item.statusLabel = '出处见段末';
    }
    if (item.refs.length && (item.status === 'verified' || item.status === 'cited')) {
      laterSourceLine = item.block?.line;
    }
    if (input.board === 'photo' && item.status === 'uncited' && item.kind !== 'missing') {
      item.kind = 'derived';
      item.kindLabel = 'AI 推导';
      item.statusLabel = '';
    }
    counts[item.status]++;
  }
  const refusal = items.length > 0 && counts.withdrawn === items.length;
  let cleanAnswer: string;
  if (input.teach) {
    const keptQueue = assessed.flatMap(a => a.kept);
    cleanAnswer = restore(renderMarkers(masked, index => keptQueue.shift() ? '[' + index + ']' : ''));
  } else {
    let cursor = 0;
    cleanAnswer = restore(renderMarkers(masked, index => {
      while (cursor < parts.length && !parts[cursor].marks.length) cursor++;
      const keep = !items[cursor]?.refs.length || sources.has(index);
      parts[cursor]?.marks.shift();
      return keep ? '[' + index + ']' : '';
    }));
  }
  return {
    cleanAnswer: supplements.size ? cleanAnswer.split('\n').map((line,i)=>supplements.has(i)?'【补充】'+line:line).join('\n') : cleanAnswer,
    verification: {
      engine: 'grounded-v2', items, counts, refusal, missing: [], howToFix: [],
      ...(refusal ? { refusalText: '这些句子的出处、引文或算式都未能通过检查，请对照资料后再问。' } : {}),
      ...(input.aborted ? { aborted: true } : {}),
    },
  };
}
