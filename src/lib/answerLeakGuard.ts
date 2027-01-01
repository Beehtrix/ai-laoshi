import {
  maskSpoilerAnswer,
  matchesSlotValue,
  parseStudentNumbers,
  SPOILER_BLANK,
  TEXT_SPOILER_BLANK,
  type AnswerLeakGuard,
  type PracticePriorTurn,
} from './answerMask.ts';
export {maskSpoilerAnswer,type AnswerLeakGuard,type PracticePriorTurn};
import {unpackSlots,type Slot,type SlotSpec} from './answerSlots.ts';
import type {ChatMessage} from './api.ts';
import {gradeVariantNumber} from './numeric.ts';
import type {currentPractice} from './practiceLog.ts';
import {teachSystemPrompt} from './stepContext.ts';
import type {Citation,Chunk,WorkspaceState} from './types.ts';
import type {QaOutgoingBase} from './qaOutgoing.ts';

export type PracticeReplyGuardReason =
  | 'pass'
  | 'masked_unsolved_slot'
  | 'guided_next_unsolved_step'
  | 'stalled_on_solved_step';

export interface PracticeReplyGuardResult {
  text: string;
  maskedCount: number;
  reason: PracticeReplyGuardReason;
  solvedSlots: number[];
  nextUnsolvedSlot: { index: number; label: string } | null;
}

function hasMultiStepSlots(spec?: SlotSpec): spec is SlotSpec {
  return Boolean(spec && spec.kind !== 'seq' && spec.slots.length > 1);
}

function extractStudentCandidateValues(msg: string, stemValues: string[], maxCandidates: number): string[] {
  const trimmed = msg.trim();
  if (!trimmed) return [];
  const bare = trimmed.replace(/[？?！!。.,，；;~～\s]+$/gu, '').replace(/(?:对吗|对不对|对吧|对么|没错吧|正确吗|是吗|呢|吗|吧|啊|呀)$/u, '').trim();
  const tokens = parseStudentNumbers(trimmed);
  if (!tokens.length) return [];

  const accepted: string[] = [];
  for (const tok of tokens) {
    const before = trimmed.slice(Math.max(0, tok.at - 28), tok.at);
    const after = trimmed.slice(tok.at + tok.raw.length, tok.at + tok.raw.length + 14);
    // 排除“第 1 步 / 1 个疑问 / 2 台仪器”等序数和量词
    if (/第\s*$/u.test(before)) continue;
    if (/^\s*(?:步|空|格|问|题|行|列|项|次|个|条|种|组|处|遍|页|章|节|台|件|名|位|天|年|月|日|小时|分钟|秒)(?![a-zA-Z])/u.test(after)) continue;
    // 排除下标、幂次（如 X_1、x^2）与函数自变量记号（如 Φ(2)、f_X(1)）
    if (/[_^]\s*\{?\s*$/u.test(before)) continue;
    if (/[A-Za-z\u0391-\u03c9\u03b1-\u03c9)}\]]\s*\(\s*$/u.test(before) && /^\s*[,，)]/u.test(after)) continue;

    const isLeadingAnswer =
      /^\s*\$?\s*$/u.test(trimmed.slice(0, tok.at)) &&
      /^\s*\$?\s*[，,。；;？?!！\s]+\s*(?:然后|接下来|下一步|后面|接着|那|第二|第\s*[2二三3]|怎么|如何|对)/u.test(after);
    const isStandalone = bare === tok.raw.trim() ||
      new RegExp(`^\\$?\\s*(?:[A-Za-z\\u0391-\\u03c9\\u4e00-\\u9fa5_0-9（）()\\s]{1,14}\\s*[=＝:：是为等于得填]\\s*)?\\$?\\s*${tok.raw.trim().replace(/[.*+?^$()|[\]{}\\]/g, '\\$&')}\\s*\\$?$`, 'u').test(bare);
    const hasExplicitAnswerCue =
      isLeadingAnswer ||
      /(?:[=＝:：]|等于|算出(?:来)?(?:是|为)?|求得|算得|得到?|结果(?:是|为)?|答案(?:是|为)?|常数\s*[a-zA-Z]?\s*(?:是|为|[=＝])|(?:第\s*[一二三四五六七\d]+\s*(?:步|空|格)|前一步|这一步)\s*(?:是|为|填|得|等于|[=＝])|[a-zA-Z\u0391-\u03c9]\d*\s*(?:是|为|[=＝]))\s*[$「“(（]*\s*$/u.test(before) ||
      /^\s*[$」”)）]*\s*(?:对吗|对不对|对吧|对么|没错吧|正确吗)/u.test(after);
    const inStem = stemValues.some((g) => gradeVariantNumber(tok.value, g) === true);

    if (inStem && !isStandalone && !hasExplicitAnswerCue) continue;
    if (!isStandalone && !hasExplicitAnswerCue) continue;
    accepted.push(tok.value);
  }

  // 防枚举套话试探：单条发言塞入过多不同候选数时不自动解锁
  const uniqueCount = new Set(accepted).size;
  if (uniqueCount > maxCandidates) return [];
  return accepted;
}

function detectSolvedIntermediateSlots(
  spec: SlotSpec | undefined,
  stem: string,
  options: {
    explicit?: readonly number[];
    slotInput?: string;
    studentMessages?: readonly string[];
  },
): number[] {
  if (!hasMultiStepSlots(spec)) return [];
  const limit = spec.slots.length - 1;
  const solved = new Set<number>(
    (options.explicit ?? []).filter((i) => Number.isInteger(i) && i >= 0 && i < limit),
  );

  // 1. 左侧答题槽已填对的中间空位
  if (options.slotInput?.trim()) {
    const cells = unpackSlots(options.slotInput);
    for (let i = 0; i < limit; i++) {
      const rawCell = cells[i]?.trim();
      if (rawCell && matchesSlotValue(rawCell, spec.slots[i])) {
        solved.add(i);
      }
    }
  }

  // 2. 学生在前几轮或本轮对话中亲口给出的中间步答案
  const stemValues = parseStudentNumbers(stem).map((t) => t.value);
  const maxPerMsg = spec.slots.length;
  for (const msg of options.studentMessages ?? []) {
    if (!msg?.trim()) continue;
    // 文字槽位匹配（如会计分录中间科目格）
    for (let i = 0; i < limit; i++) {
      const slot = spec.slots[i];
      if (slot.format !== 'text') continue;
      const names = [slot.key, ...(slot.aliases ?? [])];
      if (names.some((n) => n && !stem.includes(n) && msg.normalize('NFKC').includes(n.normalize('NFKC')))) {
        solved.add(i);
      }
    }
    const candidates = extractStudentCandidateValues(msg, stemValues, maxPerMsg);
    for (const val of candidates) {
      for (let i = 0; i < limit; i++) {
        if (spec.slots[i].format === 'text') continue;
        if (matchesSlotValue(val, spec.slots[i])) {
          solved.add(i);
        }
      }
    }
  }

  return [...solved].sort((a, b) => a - b);
}

export function resolvePracticeGuard(guard: AnswerLeakGuard, currentQuestion?: string): AnswerLeakGuard {
  if (!hasMultiStepSlots(guard.spec)) {
    return guard.solvedSlots?.length ? { ...guard, solvedSlots: [] } : guard;
  }
  const studentMessages = [
    ...(guard.priorTurns ?? []).map((t) => t.question),
    ...(currentQuestion ? [currentQuestion] : []),
  ];
  const solvedSlots = detectSolvedIntermediateSlots(guard.spec, guard.stem, {
    explicit: guard.solvedSlots,
    slotInput: guard.slotInput,
    studentMessages,
  });
  return { ...guard, solvedSlots };
}

export function collectPracticeTurns(
  ws: WorkspaceState,
  practiceNow?: NonNullable<ReturnType<typeof currentPractice>>,
): PracticePriorTurn[] {
  const guide = ws.guide;
  if (!guide || guide.paused || !practiceNow) return [];
  const startIdx = ws.qaTurns.indexOf(practiceNow.turn);
  if (startIdx < 0) return [];
  const otherTryTimes = (ws.learn?.log ?? [])
    .filter((e) => e.k === 'try' && e.n === practiceNow.node.id && e.q !== practiceNow.q)
    .map((e) => e.t);
  const lastOtherDrillTime = otherTryTimes.length ? Math.max(...otherTryTimes) : -1;
  const retriedOriginalIds = new Set(
    ws.qaTurns.map((t) => t.retryOf).filter((id): id is string => Boolean(id)),
  );
  return ws.qaTurns
    .slice(startIdx + 1)
    .filter(
      (t) =>
        !t.problem &&
        !retriedOriginalIds.has(t.id) &&
        t.createdAt > lastOtherDrillTime &&
        t.guide?.guideId === guide.id &&
        t.guide?.nodeId === practiceNow.node.id &&
        t.guide?.role === 'aside',
    )
    .map((t) => ({
      question: t.question,
      answer: t.mode === 'live_ai' ? (t.answer ?? '') : '',
    }));
}

function firstUnsolvedSlot(spec: SlotSpec | undefined, solvedSlots: readonly number[]): { index: number; label: string; slot: Slot } | null {
  if (!hasMultiStepSlots(spec)) return null;
  const solved = new Set(solvedSlots);
  for (let i = 0; i < spec.slots.length; i++) {
    if (!solved.has(i)) {
      return { index: i, label: spec.slots[i].label || `第 ${i + 1} 空`, slot: spec.slots[i] };
    }
  }
  return null;
}

function coreSlotLabel(label: string): string {
  const stripped = label.replace(/\s*[a-zA-Z\u0391-\u03c9\u03b1-\u03c9_^0-9()（）+\-−]+\s*$/u, '').trim();
  return stripped.length >= 2 ? stripped : label.trim();
}

function chineseStepIndex(oneBased: number): string {
  return ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'][oneBased] ?? String(oneBased);
}

function isStalledOnSolvedStep(
  text: string,
  spec: SlotSpec,
  solvedSlots: readonly number[],
  nextUnsolved: { index: number; label: string },
): boolean {
  if (!solvedSlots.length) return false;
  const nextNo = nextUnsolved.index + 1;
  const nextCn = chineseStepIndex(nextNo);
  const nextCore = coreSlotLabel(nextUnsolved.label);
  const mentionsNextStep =
    (nextCore.length >= 2 && text.includes(nextCore)) ||
    text.includes(nextUnsolved.label) ||
    new RegExp(`第\\s*(?:${nextNo}|${nextCn})\\s*(?:步|空|格)`, 'u').test(text);
  if (mentionsNextStep) return false;

  const demandsRedoOrSelfCheck =
    /(?:先(?:求|算|定出|解出)|下一步先(?:求|算)|请你?(?:先)?(?:算|求|动手算|把[^。！？\n]{0,16}算出来)|自己代入检查|自行(?:代入|检查|验算)|是否满足请自己)/u.test(text);
  return demandsRedoOrSelfCheck;
}

function buildNextStepFallback(
  spec: SlotSpec | undefined,
  solvedSlots: readonly number[],
  nextUnsolved: { index: number; label: string } | null,
): string {
  if (hasMultiStepSlots(spec) && nextUnsolved) {
    if (solvedSlots.length > 0) {
      const solvedDesc = solvedSlots
        .map((i) => {
          const s = spec.slots[i];
          return `第 ${i + 1} 空「${s.label}」= ${s.key}`;
        })
        .join('、');
      return `对，${solvedDesc} 已经算对了（记得先填进左侧对应空位）！接下来直接推进到第 ${nextUnsolved.index + 1} 空「${nextUnsolved.label}」：把前面算对的结果代入这一步的定义式列出算式，这一步的最终得数留给你亲手算出。`;
    }
    return `这道题的得数留给你亲手算出。我们先从第 ${nextUnsolved.index + 1} 空「${nextUnsolved.label}」下手：根据题意列出这一步的关系式，算完这一步告诉我结果，我们再往下走。`;
  }
  return '这道题的最终得数留给你亲手算出。先根据题意列出当前这一步的关系式，把算出的中间结果发给我，我们接着往下推。';
}

export function guardPracticeReply(
  rawReply: string,
  guard?: AnswerLeakGuard,
  currentQuestion?: string,
): PracticeReplyGuardResult {
  if (!guard) {
    return { text: rawReply, maskedCount: 0, reason: 'pass', solvedSlots: [], nextUnsolvedSlot: null };
  }
  const resolved = resolvePracticeGuard(guard, currentQuestion);
  const solvedSlots = [...(resolved.solvedSlots ?? [])];
  const nextInfo = firstUnsolvedSlot(resolved.spec, solvedSlots);
  const nextUnsolvedSlot = nextInfo ? { index: nextInfo.index, label: nextInfo.label } : null;
  const masked = maskSpoilerAnswer(rawReply, resolved.answer, resolved.stem, true, resolved.spec, solvedSlots);

  if (masked.maskedCount > 0) {
    const stripped = masked.text
      .replaceAll(SPOILER_BLANK, '')
      .replaceAll(TEXT_SPOILER_BLANK, '')
      .replace(/^(?:\s*(?:所以|因此|故|答案|结果|得数|最后|最终|等于|是|为|[，。！？；：:=\s]))+/gu, '')
      .trim();
    const stalled = resolved.spec && nextUnsolvedSlot
      ? isStalledOnSolvedStep(masked.text, resolved.spec, solvedSlots, nextUnsolvedSlot)
      : false;
    if (stripped.length >= 16 && !stalled) {
      return {
        text: masked.text,
        maskedCount: masked.maskedCount,
        reason: 'masked_unsolved_slot',
        solvedSlots,
        nextUnsolvedSlot,
      };
    }
    return {
      text: buildNextStepFallback(resolved.spec, solvedSlots, nextUnsolvedSlot),
      maskedCount: masked.maskedCount,
      reason: 'guided_next_unsolved_step',
      solvedSlots,
      nextUnsolvedSlot,
    };
  }

  if (resolved.spec && nextUnsolvedSlot && isStalledOnSolvedStep(masked.text, resolved.spec, solvedSlots, nextUnsolvedSlot)) {
    return {
      text: buildNextStepFallback(resolved.spec, solvedSlots, nextUnsolvedSlot),
      maskedCount: 0,
      reason: 'stalled_on_solved_step',
      solvedSlots,
      nextUnsolvedSlot,
    };
  }

  return {
    text: masked.text,
    maskedCount: 0,
    reason: 'pass',
    solvedSlots,
    nextUnsolvedSlot,
  };
}

// 网络分片可能刚好断在分子或小数点上。只展示已闭合的句子，最终帧再整体核对。
export function guardedStream(raw:string,guard?:AnswerLeakGuard):string{
  if(!guard)return raw;
  const last=Math.max(...['。','！','？','；','\n'].map(c=>raw.lastIndexOf(c)));
  return maskSpoilerAnswer(raw.slice(0,last+1),guard.answer,guard.stem,true,guard.spec,guard.solvedSlots).text;
}

const worked=/worked[\s_-]*solution|example|solution|answer|例题|举例|例如|案例|题解|解题|解析|解法|计算过程|易错|答案|步骤|第\s*[一二三四五六七\d]+\s*步|代入|算得|故有|结果为|错因|错误做法|得数|^解[：:]|[0-9]\s*[=＝≈]\s*[0-9]/iu;
const basic=/^(?:definition|theorem|triggers\.unless|unless)$/i;
const known=/定义|定理|公理|法则|条件概率|全概率公式|贝叶斯公式|当且仅当|称为|是指|适用条件|前提|不适用/u;
function labels(row:unknown):string[]{
  if(!row||typeof row!=='object')return [];
  const data=row as Record<string,unknown>;
  return ['type','role','kind','tag','tags','chunkType','contentType','heading','path','category','blockType']
    .flatMap(k=>[data[k]].flat()).filter(s=>typeof s==='string');
}
export function safeCitations(hits:Citation[],guard?:AnswerLeakGuard,chunks:Chunk[]=[]):Citation[]{
  if(!guard)return hits;
  const safe:Citation[]=[];
  for(const h of hits){
    const chunk=chunks.find(c=>c.id===h.chunkId);
    const tags=[h,chunk].flatMap(row=>[
      ...labels(row),...labels((row as {metadata?:unknown}|undefined)?.metadata),
    ]);
    if(tags.some(tag=>worked.test(tag)) || h.docId.startsWith('note-src-'))continue;
    // 旧课包没有角色标签，只准取能定位的定义或定理原句，拒绝整个解题段及相邻补充。
    const tagged=tags.some(t=>basic.test(t));
    const lines=h.text.split(/\r?\n/);
    for(const line of lines){
      const excerpt=line.trim();
      if(!excerpt||worked.test(excerpt)||(!tagged&&!known.test(excerpt)))continue;
      if(maskSpoilerAnswer(excerpt,guard.answer,'',true,guard.spec).maskedCount)continue;
      if(!tagged && /[0-9０-９]\s*[.．]\s*[0-9０-９]|[÷×]\s*\d|\b\d+\s*\/\s*\d+\b/.test(excerpt))continue;
      if(worked.test(h.docTitle)||maskSpoilerAnswer(h.docTitle,guard.answer,'',true,guard.spec).maskedCount)continue;
      const delta=h.text.indexOf(excerpt);
      const same=h.text===excerpt;
      safe.push({index:safe.length+1,text:excerpt,docId:h.docId,docTitle:h.docTitle,
        chunkId:h.chunkId,heading:'定义与条件',docType:h.docType,revisionNo:h.revisionNo,
        ...(h.sentStart!==undefined?{sentStart:h.sentStart+delta}:{}),
        ...(same&&h.anchor?.quote&&excerpt.includes(h.anchor.quote)?{anchor:h.anchor}:{})});
      break;
    }
  }
  return safe;
}

function buildPracticeStepPrompt(guard: AnswerLeakGuard): string {
  const solvedSlots = [...(guard.solvedSlots ?? [])];
  if (!hasMultiStepSlots(guard.spec)) {
    return '未完成的练习题干：' + guard.stem + '\n只提示当前待求下一步的列式与思路，学生已答对的中间步骤直接肯定并继续往下推，未解结果与完整解法留给学生作答后对照。';
  }
  const spec = guard.spec;
  const nextInfo = firstUnsolvedSlot(spec, solvedSlots);
  const lines = ['未完成的练习题干：' + guard.stem];
  if (solvedSlots.length > 0) {
    const solvedText = solvedSlots
      .map((i) => `第 ${i + 1} 空「${spec.slots[i].label}」= ${spec.slots[i].key}`)
      .join('；');
    lines.push(
      `已完成步骤：${solvedText}（学生已亲自算出正确结果；请先简短肯定并提醒填入左侧对应空位，严禁退回前步、严禁要求重算或让学生自行代入检查已正确的步骤）。`,
    );
  } else {
    const overview = spec.slots.map((s, i) => `${i + 1}. ${s.label}`).join(' → ');
    lines.push(`本题作答空位（共 ${spec.slots.length} 空）：${overview}。`);
  }
  if (nextInfo) {
    const solvedSet = new Set(solvedSlots);
    const later = spec.slots
      .map((s, i) => ({ s, i }))
      .filter(({ i }) => i > nextInfo.index && !solvedSet.has(i))
      .map(({ s, i }) => `第 ${i + 1} 空「${s.label}」`);
    const laterHint = later.length ? `（后续待求：${later.join('、')}）` : '';
    lines.push(
      `当前待求下一步：第 ${nextInfo.index + 1} 空「${nextInfo.label}」${laterHint}。请直接给出这一步的切入公式与列式思路，严禁直接报出这一步及后续未解空的得数。`,
    );
  } else {
    lines.push('只提示最后一步怎么列式，最终得数留给学生填入左侧作答。');
  }
  return lines.join('\n');
}

function buildSanitizedPracticeHistory(guard: AnswerLeakGuard): ChatMessage[] {
  const prior = (guard.priorTurns ?? []).slice(-6);
  if (!prior.length) return [];
  const solvedFinal = [...(guard.solvedSlots ?? [])];
  const history: ChatMessage[] = [];
  const runningQuestions: string[] = [];

  for (const turn of prior) {
    const q = turn.question?.trim().slice(0, 600) ?? '';
    if (!q) continue;
    runningQuestions.push(q);
    const solvedSoFar = detectSolvedIntermediateSlots(guard.spec, guard.stem, {
      explicit: guard.solvedSlots,
      slotInput: guard.slotInput,
      studentMessages: runningQuestions,
    });
    const nextAtTurn = firstUnsolvedSlot(guard.spec, solvedSoFar);

    let a = (turn.answer ?? '').trim();
    if (!a) {
      a = '（当时未完成联网回复，请结合本题上下文继续回答）';
    } else {
      a = maskSpoilerAnswer(a, guard.answer, guard.stem, true, guard.spec, solvedFinal).text
        .replaceAll(SPOILER_BLANK, '（待学生自算得数）')
        .replaceAll(TEXT_SPOILER_BLANK, '（待学生自行判断）')
        .trim();
      if (guard.spec && nextAtTurn && isStalledOnSolvedStep(a, guard.spec, solvedSoFar, nextAtTurn)) {
        const solvedNames = solvedSoFar.map((i) => `第 ${i + 1} 空「${guard.spec!.slots[i].label}」`).join('、');
        a = `已确认${solvedNames}结果正确，接下来进入第 ${nextAtTurn.index + 1} 空「${nextAtTurn.label}」的列式引导。`;
      }
      a = a.slice(0, 800).trim();
    }
    if (!a) continue;
    history.push({ role: 'user', content: q }, { role: 'assistant', content: a });
  }
  return history;
}

export function guardPractice(base:QaOutgoingBase,guard:AnswerLeakGuard|undefined,question:string,chunks:Chunk[]=[],selected?:string):QaOutgoingBase{
  if(!guard)return base;
  const resolved=resolvePracticeGuard(guard,question);
  const cleanSystem=(s:string)=>maskSpoilerAnswer(s,resolved.answer,resolved.stem,true,resolved.spec,resolved.solvedSlots).text;
  const hits=safeCitations(base.hits,resolved,chunks);
  // 只回填在题干或安全原句里可以逐字定位的短语，不回传用户选中的整段解析；绝不把学生本人输入的回答篡改成遮蔽占位符。
  const focus=selected?.trim();
  const questionText=focus&&focus.length<=80&&!worked.test(focus)&&
    (resolved.stem.includes(focus)||hits.some(h=>h.text.includes(focus)))
    ? question+'\n选中短语：'+focus : question;
  const history=buildSanitizedPracticeHistory(resolved);
  return {
    mode:base.mode,kind:'qa',model:base.model,requestId:base.requestId,thinking:base.thinking,
    originalQuestion:questionText,sendQuestion:questionText,
    strictness:'free',systemPrompt:cleanSystem(teachSystemPrompt(true)),
    step:buildPracticeStepPrompt(resolved),
    ...(history.length?{history}:{}),
    checkedDocs:[],hits,
  };
}
