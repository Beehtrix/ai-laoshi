// R3-1 追问指代消解：只依据历史“用户提问”消解指代，绝不读取或引用旧回答与旧命中
export interface FollowUpResolution {
  original: string;
  resolved: string;
  isFollowUp: boolean;
  rewritten: boolean;
  referents: string[];
}

function cleanQuestion(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[？?！!。.,，；;]+$/g, '')
    .replace(/^(?:请问|请|帮我|我想问|想问|解释一下|讲讲|说说|什么是|啥是)\s*/g, '')
    .trim();
}

const PREDICATE_SPLIT =
  /(?:有什么|有啥|的)?(?:区别|异同|不同|联系|关系|口径|定义)(?:是什么|在哪|呢)?|分别(?:是|怎么|如何)|各自(?:是|怎么|如何)|会怎么(?:变|样)?|怎么变|怎么算|如何算|怎么计算|如何计算|怎么数|是什么意思|是什么|是指什么|指的是什么|为什么|为何|如何理解|怎么理解/;

export function extractQuestionSubjects(question: string): string[] {
  const original = question.trim();
  if (!original) return [];
  const quoted = [...original.matchAll(/[「“"《`]([^」”"》`]{1,20})[」”"》`]/g)]
    .map((m) => m[1].trim())
    .filter(Boolean);
  if (quoted.length >= 2) return [...new Set(quoted)];
  let q = cleanQuestion(original);
  q = q.replace(/^(?:那|那么|还有|另外|关于|对于)\s*/g, '').trim();
  const match = PREDICATE_SPLIT.exec(q);
  let head = match && match.index > 0 ? q.slice(0, match.index) : q;
  head = head.replace(/[？?！!。.,，；;]+$/g, '').trim();
  if (/^(?:为什么|为何|怎么|如何|是否|能不能|可不可以)/.test(head)) {
    head = head.replace(/^(?:为什么|为何|怎么|如何|是否|能不能|可不可以)\s*/g, '').trim();
  }
  const clauses = head
    .split(/[，,；;]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  let focus = clauses[clauses.length - 1] ?? '';
  focus = focus.replace(/^(?:把|将|如果|假如|假设|若)\s*/g, '').trim();
  const parts = focus
    .split(/\s*(?:和|与|及|以及|跟|同|还是|或|、)\s*/)
    .map((s) =>
      s
        .replace(/^(?:所谓|其中)\s*/g, '')
        .replace(/^[「“"《`]|[」”"》`]$/g, '')
        .trim(),
    )
    .filter(
      (s) =>
        s.length >= 1 &&
        s.length <= 32 &&
        !/^(?:什么|怎么|为什么|如何|哪个|哪些|多少|呢|吗)$/.test(s),
    );
  if (parts.length > 0) return [...new Set(parts)];
  if (quoted.length > 0) return [...new Set(quoted)];
  const fallback = cleanQuestion(original).replace(/[？?！!。.,，；;]+$/g, '').trim();
  return fallback ? [fallback.slice(0, 32)] : [];
}

export function resolveFollowUp(
  rawQuery: string,
  previousQuestions: string[] = [],
): FollowUpResolution {
  const original = rawQuery.trim();
  const empty: FollowUpResolution = {
    original,
    resolved: original,
    isFollowUp: false,
    rewritten: false,
    referents: [],
  };
  if (!original) return empty;
  const history = (Array.isArray(previousQuestions) ? previousQuestions : [])
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
  if (history.length === 0) return empty;

  let subjects: string[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    subjects = extractQuestionSubjects(history[i]);
    if (subjects.length > 0) break;
  }
  if (subjects.length === 0) {
    const fallback = cleanQuestion(history[history.length - 1]);
    if (fallback) subjects = [fallback.slice(0, 32)];
  }
  if (subjects.length === 0) return empty;

  const firstSubject = subjects[0];
  const secondSubject = subjects[1] ?? subjects[0];
  const lastSubject = subjects[subjects.length - 1];
  const allSubjects = subjects.length > 1 ? subjects.join('和') : lastSubject;

  // 只替换原问里有明确指代的词。一次扫描避免把刚插入的主语二次改写。
  let isFollowUp = false;
  const references = /前者|后者|它们|二者|两者|这两个|这些|那些|上述|上面|刚才|前面|(?<!其|吉)它|这个|那个|这种|这类|(?:^|(?<=[，,。；;？?\s]))(?:该|此)(?=指标|方法|概念|数值|算法|模型|公式|问题|定义|结论|过程|步骤|规则|例子|项|类|处)/g;
  let resolved = original.replace(references, token => {
    isFollowUp = true;
    if(token==='前者')return firstSubject;
    if(token==='后者')return secondSubject;
    if(/^(?:它们|二者|两者|这两个|这些|那些|上述|上面|刚才|前面)$/.test(token))return allSubjects;
    return lastSubject;
  });

  if (!isFollowUp) {
    const stripped = original.replace(/^(?:那么|那|还有|另外|再|至于)[，,\s]*/, '').trim();
    const short = stripped.replace(/[？?！!。.\s]+$/g,'');
    const known = subjects.some(subject=>stripped.includes(subject));
    // 新主语即使很短，也不能仅凭问句以“为什么／怎么”开头就拼上上一题。
    const ellipsis = /^(?:呢|吗|然后呢?|所以呢?|还有呢?|为什么|为何|怎么|如何|为什么这样|为什么会这样|什么意思|怎么回事|有什么区别|有何区别|有什么用|有哪些前提|怎么区分)(?:呢|吗)?$/.test(short)
      || /^(?:应该|该|要|可以|能|能不能|可不可以|请|再)?(?:怎么|如何)?(?:算|计算|求|用|理解|解释|推导|判断|验证|举(?:个|一个)?例子|举例|继续|展开|再讲|详细说|讲详细点)(?:一下|说明|说说|讲讲|得到|出来|的|了|呢|吗|啊|呀|么)*$/.test(short)
      || /^(?:分子|分母|公式|单位|条件|前提|定义|适用范围|例子|反例|优缺点|原理|区别)(?:呢|是什么|是多少|怎么算|怎么求|为什么.*|为零怎么办)$/.test(short)
      || /^(?:为什么|为何)(?:要|会|不能|可以|这么|这样|不|需要|是这样)/.test(short);
    if(known && (stripped!==original || /呢[？?]?$/.test(original))) {
      resolved=stripped;
    } else if(!known && ellipsis) {
      resolved=lastSubject+' '+stripped;
    } else return empty;
    isFollowUp=true;
  }
  if (isFollowUp) {
    resolved = resolved.replace(/^(?:那么|那)\s*/, '').trim();
  }
  resolved = resolved.replace(/\s+/g, ' ').replace(/\s+([？?，,。.；;])/g, '$1').trim();
  const rewritten = Boolean(resolved && resolved !== original);
  return {
    original,
    resolved: resolved || original,
    isFollowUp: isFollowUp || rewritten,
    rewritten,
    referents: subjects,
  };
}

export interface SourcePrefixStrip {
  original: string;
  question: string;
  stripped: boolean;
  docId: string | null;
  docTitle: string | null;
}

// 只剥离句首“《资料名》里/中/的”；资料名须与已勾选资料标题完全一致，且一句只点名一份
export function stripSourceTitlePrefix(
  rawQuestion: string,
  checkedDocs: Array<{ id: string; title: string }> | undefined,
): SourcePrefixStrip {
  const original = (rawQuestion ?? '').trim();
  const unchanged: SourcePrefixStrip = {
    original,
    question: original,
    stripped: false,
    docId: null,
    docTitle: null,
  };
  if (!original) return unchanged;
  const quoted = [...original.matchAll(/《([^》]+)》/g)]
    .map((match) => match[1].trim())
    .filter(Boolean);
  if (quoted.length !== 1) return unchanged;
  const match = /^《([^》]+)》\s*(?:里|中|的)(?:\s*[，,、：:]?\s*)/.exec(original);
  if (!match) return unchanged;
  const title = match[1].trim();
  if (title !== quoted[0]) return unchanged;
  const docs = Array.isArray(checkedDocs) ? checkedDocs : [];
  const matches = docs.filter((doc) => doc && doc.title === title);
  if (matches.length !== 1) return unchanged;
  const rest = original.slice(match[0].length).trim();
  if (!rest) return unchanged;
  return {
    original,
    question: rest,
    stripped: true,
    docId: matches[0].id,
    docTitle: title,
  };
}

// 仅收集历史提问文本（优先已消解后的独立问句），函数签名不接收旧回答或旧命中
export function collectPriorQuestions(
  turns: Array<{ question?: string; resolvedQuestion?: string; problem?: unknown; guide?: {role?:string} }> | undefined,
  limit = 6,
): string[] {
  if (!Array.isArray(turns)) return [];
  return turns
    .map((turn) => {
      if (!turn || typeof turn !== 'object' || turn.problem || turn.guide?.role==='teach') return '';
      if (typeof turn.resolvedQuestion === 'string' && turn.resolvedQuestion.trim()) {
        return turn.resolvedQuestion.trim();
      }
      return typeof turn.question === 'string' ? turn.question.trim() : '';
    })
    .filter(Boolean)
    .slice(-Math.max(1, limit));
}
