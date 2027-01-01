// R7-3 受控模板的独立交互练习：只用预置模板与白名单算术，隔离运算
// 不执行用户输入或资料文本中的任何代码，不触网，不调用在线模型
import { buildHandoutArtifact } from './handout.ts';
import { provenanceLabel, uid } from './provenance.ts';
import type {
  Chunk,
  ControlledExerciseArtifact,
  ControlledExerciseItem,
  ControlledExerciseOmission,
  ControlledExerciseOption,
  ControlledExerciseSelfCheck,
  ControlledExerciseSourceRef,
  ControlledExerciseTemplateId,
  Doc,
  HandoutArtifact,
  HandoutEvidenceEntry,
  WorkspaceState,
} from './types.ts';

export const CONTROLLED_EXERCISE_TEMPLATES: { id: ControlledExerciseTemplateId; label: string; detail: string }[] = [
  {
    id: 'single_choice',
    label: '原文辨析单选',
    detail: '从原文与其他原句选项中找出与来源一致的一项',
  },
  {
    id: 'ratio_check',
    label: '口径比值受控题',
    detail: '把原文百分数按白名单算式写成受控比值；分母为 0 写“条件未定义”',
  },
  {
    id: 'unit_rate',
    label: '单位分组受控题',
    detail: '按固定整除模板做受控演算，只作练习，不代表原文新结论',
  },
];

export const CONTROLLED_EXERCISE_NOTICE =
  '独立交互练习只使用项目内预置受控模板与白名单算术；不执行用户输入或资料文本中的任何代码，预览在沙箱 iframe 中隔离运行，不联网、不读写应用数据。';

export function controlledExerciseTemplateLabel(template: ControlledExerciseTemplateId): string {
  return (
    CONTROLLED_EXERCISE_TEMPLATES.find((item) => item.id === template)?.label ??
    '未识别的受控模板'
  );
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function truncateText(text: string, maxChars: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function hasChinese(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

function plainTextOfHtml(html: string): string {
  return String(html ?? '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function safeFilename(title: string, fallback: string): string {
  const cleaned = String(title ?? '').replace(/[\\/:*?"<>|\s·]+/g, '_').slice(0, 48);
  return cleaned || fallback;
}

function formatNumber(value: number, maxDecimals = 2): string {
  if (!Number.isFinite(value)) return '条件未定义';
  const rounded = Math.round(value * 10 ** maxDecimals) / 10 ** maxDecimals;
  return String(rounded);
}

export interface ControlledExpected {
  kind: 'choice' | 'number' | 'undefined' | 'invalid';
  display: string;
  value?: number;
}

export function computeControlledExpected(item: ControlledExerciseItem): ControlledExpected {
  if (!item || typeof item !== 'object') return { kind: 'invalid', display: '不支持的受控模板' };
  if (item.template === 'single_choice') {
    const option = (item.options ?? []).find((opt) => opt.id === item.correctOptionId);
    if (!option) return { kind: 'invalid', display: '选项缺失' };
    return { kind: 'choice', display: option.label };
  }
  if (item.template === 'ratio_check') {
    const den = Number(item.denominator);
    const num = Number(item.numerator);
    if (!Number.isFinite(den) || den <= 0) return { kind: 'undefined', display: '条件未定义' };
    if (!Number.isFinite(num)) return { kind: 'invalid', display: '数值缺失' };
    const value = (num / den) * 100;
    return { kind: 'number', display: `${formatNumber(value)}%`, value };
  }
  if (item.template === 'unit_rate') {
    const divisor = Number(item.divisor);
    const num = Number(item.numerator);
    if (!Number.isFinite(divisor) || divisor <= 0) return { kind: 'undefined', display: '条件未定义' };
    if (!Number.isFinite(num)) return { kind: 'invalid', display: '数值缺失' };
    const value = num / divisor;
    return { kind: 'number', display: formatNumber(value), value };
  }
  return { kind: 'invalid', display: '不支持的受控模板' };
}

export interface ControlledGradeResult {
  correct: boolean;
  expectedDisplay: string;
  message: string;
  rejectedInput: boolean;
}

const CONTROLLED_REJECT_MESSAGE = '只接受受控模板允许的数字或“条件未定义”，不会执行任何输入代码。';

export function evaluateControlledExerciseItem(
  item: ControlledExerciseItem,
  rawResponse: unknown,
): ControlledGradeResult {
  const expected = computeControlledExpected(item);
  const base = {
    expectedDisplay: expected.display,
    rejectedInput: false,
  };
  if (!item || expected.kind === 'invalid') {
    return { ...base, correct: false, message: '该题模板不在白名单内，已拒绝运算。', rejectedInput: true };
  }
  const raw = typeof rawResponse === 'string' ? rawResponse.trim() : '';
  if (item.template === 'single_choice') {
    const validIds = new Set((item.options ?? []).map((opt) => opt.id));
    if (!raw || !validIds.has(raw)) {
      return {
        ...base,
        correct: false,
        message: `请选择一个有效选项。参考解析：${item.explain}`,
        rejectedInput: raw.length > 0 && !validIds.has(raw),
      };
    }
    const correct = raw === item.correctOptionId;
    return {
      ...base,
      correct,
      message: correct
        ? `回答正确。${item.explain}`
        : `回答不正确。参考答案：${expected.display}。${item.explain}`,
    };
  }
  if (raw.length === 0 || raw.length > 24) {
    return { ...base, correct: false, message: CONTROLLED_REJECT_MESSAGE, rejectedInput: true };
  }
  const normalized = raw.replaceAll('％', '%');
  const pattern =
    item.template === 'ratio_check' ? /^-?\d+(?:\.\d{1,4})?%?$/ : /^-?\d+(?:\.\d{1,4})?$/;
  if (expected.kind === 'undefined') {
    if (normalized === '条件未定义') {
      return { ...base, correct: true, message: `回答正确。${item.explain}` };
    }
    if (!pattern.test(normalized)) {
      return { ...base, correct: false, message: CONTROLLED_REJECT_MESSAGE, rejectedInput: true };
    }
    return {
      ...base,
      correct: false,
      message: `回答不正确。分母为 0 时结果应为“条件未定义”，不能写成 ${normalized || '0%'}。${item.explain}`,
    };
  }
  if (!pattern.test(normalized)) {
    return { ...base, correct: false, message: CONTROLLED_REJECT_MESSAGE, rejectedInput: true };
  }
  const numeric = Number(normalized.replace(/%$/, ''));
  if (!Number.isFinite(numeric)) {
    return { ...base, correct: false, message: CONTROLLED_REJECT_MESSAGE, rejectedInput: true };
  }
  const tolerance = item.template === 'ratio_check' ? 0.051 : 0.011;
  const correct = typeof expected.value === 'number' && Math.abs(numeric - expected.value) <= tolerance;
  return {
    ...base,
    correct,
    message: correct
      ? `回答正确。${item.explain}`
      : `回答不正确。参考答案：${expected.display}。${item.explain}`,
  };
}

export interface ControlledArtifactGrade {
  total: number;
  correct: number;
  results: {
    itemId: string;
    template: ControlledExerciseTemplateId;
    correct: boolean;
    expectedDisplay: string;
    message: string;
    rejectedInput: boolean;
  }[];
}

export function evaluateControlledExerciseArtifact(
  artifact: ControlledExerciseArtifact,
  responses: Record<string, string>,
): ControlledArtifactGrade {
  const results = artifact.items.map((item) => {
    const graded = evaluateControlledExerciseItem(item, responses?.[item.id] ?? '');
    return {
      itemId: item.id,
      template: item.template,
      correct: graded.correct,
      expectedDisplay: graded.expectedDisplay,
      message: graded.message,
      rejectedInput: graded.rejectedInput,
    };
  });
  return {
    total: results.length,
    correct: results.filter((item) => item.correct).length,
    results,
  };
}

export interface ControlledExerciseBuildOptions {
  now?: number;
  id?: string;
  title?: string;
  handout?: HandoutArtifact | null;
  provenance?: 'preset' | 'local_compose';
}

function sameCheckedSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((value, index) => value === sb[index]);
}

function sourceRefOf(entry: HandoutEvidenceEntry): ControlledExerciseSourceRef {
  return {
    evidenceIndex: entry.index,
    docId: entry.docId,
    docTitle: entry.docTitle,
    revisionId: entry.revisionId,
    revisionNo: entry.revisionNo,
    locator: entry.locator || entry.heading || '原文段落',
    quote: entry.quote ?? '',
  };
}

const PERCENT_VALUE_RE = /(\d+(?:\.\d+)?)\s*[%％]/g;
const UNIT_RE = /(\d+(?:\.\d+)?)\s*(条|件|份|人|次)/;
const PERCENT_NEGATIVE_RE =
  /不能|不得|不可|不应|不要|禁止|避免|无法|并非|不是|而不是|而非|不写成|不能写|不要写|不得写|不可记|不能记|不应记|不记|未记录|未给出|未说明|未测量|缺失|缺少|没有样本|无样本|缺样本|反例|错误示例|错误写法|误写|误记|错写|错记|写错|记错|假设|假定|推演|未必|待补|待核|存疑|条件未定义|是错的|错的|不成立|无效/;
const PERCENT_FORMULA_RE = /公式|算式|[=＝×÷]/;
const PERCENT_CONDITIONAL_PREV_RE =
  /没有样本|无样本|缺样本|(?:若|只要|当|如果).{0,16}(?:为|等于|=)\s*0|分母.{0,6}(?:为|等于|=)\s*0/;

interface ObservedPercent {
  raw: string;
  value: number;
}

interface RejectedPercent extends ObservedPercent {
  reason: string;
}

function extractObservedPercents(text: string): {
  observed: ObservedPercent[];
  rejected: RejectedPercent[];
} {
  const raw = String(text ?? '');
  const observed: ObservedPercent[] = [];
  const rejected: RejectedPercent[] = [];
  const clauses: { start: number; end: number; text: string }[] = [];
  let start = 0;
  for (let i = 0; i <= raw.length; i += 1) {
    if (i === raw.length || /[，,。；;！？!?]/.test(raw[i])) {
      clauses.push({ start, end: i, text: raw.slice(start, i) });
      start = i + 1;
    }
  }
  PERCENT_VALUE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PERCENT_VALUE_RE.exec(raw))) {
    const value = Number(match[1]);
    if (!Number.isFinite(value)) continue;
    const clauseIndex = clauses.findIndex((clause) => match!.index >= clause.start && match!.index <= clause.end);
    const clause = clauseIndex >= 0 ? clauses[clauseIndex].text : raw;
    const prevClause = clauseIndex > 0 ? clauses[clauseIndex - 1].text : '';
    const reason = PERCENT_FORMULA_RE.test(clause)
      ? '公式口径'
      : PERCENT_NEGATIVE_RE.test(clause)
        ? '否定/缺失语境'
        : PERCENT_CONDITIONAL_PREV_RE.test(prevClause)
          ? '条件/缺失前提'
          : '';
    const entry = { raw: `${match[1]}%`, value };
    if (reason) rejected.push({ ...entry, reason });
    else observed.push(entry);
  }
  return { observed, rejected };
}

function uniqueRejectedPercents(items: RejectedPercent[]): RejectedPercent[] {
  const seen = new Set<string>();
  const result: RejectedPercent[] = [];
  for (const item of items) {
    const key = `${item.raw}|${item.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

export function buildControlledExerciseArtifact(
  docs: Doc[],
  chunks: Chunk[],
  checkedIds: string[],
  options: ControlledExerciseBuildOptions = {},
): ControlledExerciseArtifact | null {
  if (!Array.isArray(checkedIds) || checkedIds.length === 0) return null;
  const now = options.now ?? Date.now();
  const suppliedHandout =
    options.handout &&
    options.handout.pages.length > 0 &&
    Array.isArray(options.handout.evidence) &&
    (options.handout.checkedDocIds.length === 0 || sameCheckedSet(options.handout.checkedDocIds, checkedIds))
      ? options.handout
      : null;
  const handout =
    suppliedHandout ??
    buildHandoutArtifact(docs, chunks, checkedIds, {
      now,
      title: options.title ? `受控练习 · ${options.title}` : undefined,
      provenance: options.provenance,
    });
  if (!handout || handout.pages.length === 0 || handout.evidence.length === 0) return null;
  const evidenceByIndex = new Map(handout.evidence.map((entry) => [entry.index, entry]));
  const snippets: { block: { body: string; heading: string }; entry: HandoutEvidenceEntry }[] = [];
  const seenText = new Set<string>();
  for (const page of handout.pages) {
    for (const block of page.blocks) {
      const index = block.citation?.index;
      if (typeof index !== 'number') continue;
      const entry = evidenceByIndex.get(index);
      if (!entry || !entry.revisionId || !entry.docTitle || !block.body.trim()) continue;
      const key = `${index}|${block.body}`;
      if (seenText.has(key)) continue;
      seenText.add(key);
      snippets.push({ block: { body: block.body.trim(), heading: block.heading }, entry });
    }
  }
  if (snippets.length === 0) return null;
  const items: ControlledExerciseItem[] = [];
  const omissions: ControlledExerciseOmission[] = [];

  // 模板一：原文辨析单选；按最终展示文字去重，优先换取其他有效候选，
  // 候选不足时跳过该题并说明，绝不靠改编号或随机打乱掩盖重复项。
  const primary = snippets[0];
  const correctLabel = truncateText(primary.block.body, 72);
  const seenLabels = new Set<string>([correctLabel]);
  const wrongLabels: string[] = [];
  for (const candidate of snippets.slice(1)) {
    if (wrongLabels.length >= 2) break;
    const label = truncateText(candidate.block.body, 72);
    if (!label || seenLabels.has(label)) continue;
    seenLabels.add(label);
    wrongLabels.push(label);
  }
  if (wrongLabels.length < 1) {
    omissions.push({
      template: 'single_choice',
      reason: '候选原句按最终展示文字去重后没有任何不同干扰项，无法保证单选答案唯一，已跳过该题。',
    });
  } else {
    const singleOptions: ControlledExerciseOption[] =
      wrongLabels.length >= 2
        ? [
            { id: 'opt-1', label: wrongLabels[0] },
            { id: 'opt-2', label: correctLabel },
            { id: 'opt-3', label: wrongLabels[1] },
          ]
        : [
            { id: 'opt-1', label: wrongLabels[0] },
            { id: 'opt-2', label: correctLabel },
          ];
    items.push({
      id: 'ex-1-single',
      template: 'single_choice',
      prompt: `原文《${primary.entry.docTitle}》[${primary.entry.index}] ${primary.entry.locator || primary.entry.heading} 处的原句是哪一项？`,
      options: singleOptions,
      correctOptionId: 'opt-2',
      sourceRef: sourceRefOf(primary.entry),
      explain: `正确项取自原文 [${primary.entry.index}]《${primary.entry.docTitle}》v${primary.entry.revisionNo} · ${primary.entry.locator || primary.entry.heading}；其余选项不是该处原句。`,
      isolatedNote: '受控单选模板：只比对选项编号，不执行任何文本或代码。',
    });
  }

  // 模板二：把原文中可核对的观测百分数写成受控比值；否定、缺失、反例、公式口径一律不当观测值。
  let ratioHit: { raw: string; value: number; snippet: (typeof snippets)[number] } | null = null;
  const rejectedPercents: RejectedPercent[] = [];
  for (const snippet of snippets) {
    const extraction = extractObservedPercents(snippet.block.body);
    rejectedPercents.push(...extraction.rejected);
    if (!ratioHit && extraction.observed.length > 0) {
      ratioHit = { ...extraction.observed[0], snippet };
    }
  }
  if (ratioHit) {
    items.push({
      id: 'ex-2-ratio',
      template: 'ratio_check',
      prompt: `把原文中的 ${ratioHit.raw} 写成受控比值（分子 ${formatNumber(ratioHit.value)}、分母 100），按百分比作答；若分母为 0 必须写“条件未定义”。`,
      numerator: ratioHit.value,
      denominator: 100,
      unit: '%',
      sourceRef: sourceRefOf(ratioHit.snippet.entry),
      explain: `受控比值模板只计算分子 ÷ 分母 × 100；分母为 0 时显示“条件未定义”，不写成 0%。原文出处 [${ratioHit.snippet.entry.index}]《${ratioHit.snippet.entry.docTitle}》v${ratioHit.snippet.entry.revisionNo}。`,
      isolatedNote: '受控比值模板：只允许数字与百分号，不执行任何输入代码。',
    });
  } else {
    const rejected = uniqueRejectedPercents(rejectedPercents);
    omissions.push({
      template: 'ratio_check',
      reason:
        rejected.length > 0
          ? `原文百分数 ${rejected.map((item) => `${item.raw}（${item.reason}）`).join('、')} 未作为观测值，已跳过比值题，不编造样本。`
          : '已勾选资料未给出可用的百分数观测值，已跳过比值题，不编造样本。',
    });
  }

  // 模板三：原文数字的固定单位分组演算（明确标注为受控练习，不冒充原文结论）
  const unitSource = snippets.find((item) => UNIT_RE.test(item.block.body));
  if (unitSource) {
    const match = UNIT_RE.exec(unitSource.block.body);
    if (match) {
      const numerator = Number(match[1]);
      const unit = match[2];
      if (Number.isFinite(numerator)) {
        items.push({
          id: 'ex-3-rate',
          template: 'unit_rate',
          prompt: `受控演算：原文记录 ${match[1]} ${unit}，若按每 10 ${unit} 记作 1 组，可记为多少组？（只做本模板固定除法，不代表原文新结论）`,
          numerator,
          divisor: 10,
          unit,
          sourceRef: sourceRefOf(unitSource.entry),
          explain: `受控分组模板只做 ${match[1]} ÷ 10；这是练习演算，不改变原文数字，原文出处 [${unitSource.entry.index}]《${unitSource.entry.docTitle}》v${unitSource.entry.revisionNo}。`,
          isolatedNote: '受控单位分组模板：只允许数字，不执行任何输入代码。',
        });
      }
    }
  } else {
    omissions.push({
      template: 'unit_rate',
      reason: '已勾选资料未给出可用的“条/件/份/人/次”数值记录，已跳过单位分组题，不编造样本。',
    });
  }

  if (items.length === 0) return null;
  const evidence = handout.evidence.map((entry) => ({ ...entry }));
  const firstDocTitle = evidence[0]?.docTitle ?? '已勾选资料';
  const artifact: ControlledExerciseArtifact = {
    id: options.id ?? uid('exercise'),
    title: options.title?.trim() || `受控交互练习 · ${firstDocTitle}`,
    createdAt: now,
    updatedAt: now,
    provenance: options.provenance ?? 'local_compose',
    templateVersion: 'r7-3',
    checkedDocIds: [...checkedIds],
    items,
    ...(omissions.length > 0 ? { omissions } : {}),
    evidence,
  };
  const validation = validateControlledExerciseArtifact(artifact);
  const check: ControlledExerciseSelfCheck = {
    ok: validation.ok,
    checkedAt: now,
    checks: {
      chinese: hasChinese(artifact.title),
      sources: validation.sourcesOk,
      isolation: true,
      noArbitraryCode: validation.templatesOk,
      provenance: true,
    },
    issues: validation.issues,
  };
  return { ...artifact, selfCheck: check };
}

export interface ControlledValidationResult {
  ok: boolean;
  templatesOk: boolean;
  sourcesOk: boolean;
  issues: string[];
}

export function validateControlledExerciseArtifact(
  artifact: ControlledExerciseArtifact,
): ControlledValidationResult {
  const issues: string[] = [];
  let templatesOk = true;
  let sourcesOk = true;
  if (!artifact || typeof artifact !== 'object') {
    return { ok: false, templatesOk: false, sourcesOk: false, issues: ['练习产物为空。'] };
  }
  if (artifact.templateVersion !== 'r7-3') {
    templatesOk = false;
    issues.push('练习模板版本不在受控白名单内。');
  }
  if (!String(artifact.title ?? '').trim()) issues.push('练习标题为空。');
  if (!Array.isArray(artifact.items) || artifact.items.length === 0) {
    templatesOk = false;
    issues.push('练习题目为空，不能导出。');
  }
  const allowed = new Set(CONTROLLED_EXERCISE_TEMPLATES.map((item) => item.id));
  if (artifact.omissions !== undefined) {
    if (!Array.isArray(artifact.omissions)) {
      templatesOk = false;
      issues.push('练习跳过说明格式无效。');
    } else {
      for (const omission of artifact.omissions) {
        if (
          !omission ||
          !allowed.has(omission.template) ||
          !String(omission.reason ?? '').trim()
        ) {
          templatesOk = false;
          issues.push('练习跳过说明缺少模板或原因。');
        }
      }
    }
  }
  const evidenceByIndex = new Map(
    (Array.isArray(artifact.evidence) ? artifact.evidence : []).map((entry) => [entry.index, entry]),
  );
  const seenIds = new Set<string>();
  for (const item of artifact.items ?? []) {
    if (!item || typeof item !== 'object' || !item.id || seenIds.has(item.id)) {
      templatesOk = false;
      issues.push('练习题目缺少唯一编号。');
      continue;
    }
    seenIds.add(item.id);
    if (!allowed.has(item.template)) {
      templatesOk = false;
      issues.push(`题目 ${item.id} 使用了不在白名单内的模板。`);
    }
    if (!String(item.prompt ?? '').trim() || !String(item.explain ?? '').trim()) {
      templatesOk = false;
      issues.push(`题目 ${item.id} 缺少题干或解析。`);
    }
    if (item.template === 'single_choice') {
      const optionIds = new Set((item.options ?? []).map((opt) => opt?.id));
      if (!Array.isArray(item.options) || item.options.length < 2 || !item.correctOptionId || !optionIds.has(item.correctOptionId)) {
        templatesOk = false;
        issues.push(`题目 ${item.id} 的单选模板配置不完整。`);
      }
      const labels = (item.options ?? []).map((opt) =>
        String(opt?.label ?? '').replace(/\s+/g, ' ').trim(),
      );
      if (new Set(labels).size !== labels.length) {
        templatesOk = false;
        issues.push(`题目 ${item.id} 的单选选项显示文字重复，无法保证答案唯一。`);
      }
    } else if (item.template === 'ratio_check') {
      if (!Number.isFinite(Number(item.numerator)) || !Number.isFinite(Number(item.denominator))) {
        templatesOk = false;
        issues.push(`题目 ${item.id} 的比值模板数值无效。`);
      }
    } else if (item.template === 'unit_rate') {
      if (!Number.isFinite(Number(item.numerator)) || !Number.isFinite(Number(item.divisor))) {
        templatesOk = false;
        issues.push(`题目 ${item.id} 的单位分组模板数值无效。`);
      }
    }
    const ref = item.sourceRef;
    const entry = ref ? evidenceByIndex.get(ref.evidenceIndex) : undefined;
    if (
      !ref ||
      !entry ||
      !String(ref.revisionId ?? '').trim() ||
      !String(ref.docTitle ?? '').trim() ||
      !String(ref.quote ?? '').trim() ||
      ref.revisionId !== entry.revisionId ||
      ref.docTitle !== entry.docTitle ||
      ref.revisionNo !== entry.revisionNo
    ) {
      sourcesOk = false;
      issues.push(`题目 ${item.id} 缺少可回查的证据来源版本。`);
    }
  }
  return { ok: issues.length === 0, templatesOk, sourcesOk, issues };
}

function jsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

const EXERCISE_CSS = `
@page { size: A4; margin: 10mm; }
* { box-sizing: border-box; }
body { margin: 0; background: #F6F3EC; color: #1E1C19; font-family: "Noto Sans SC", "Microsoft YaHei UI", sans-serif; font-size: 14px; line-height: 1.65; text-align: left; }
.ex-sheet { width: 190mm; margin: 8mm auto; padding: 10mm; background: #FCFAF5; border: 1px solid #CFC7B8; }
.ex-head { padding-bottom: 8px; border-bottom: 2px solid #1E1C19; margin-bottom: 10px; }
.ex-title { margin: 4px 0; font-family: "Noto Serif SC", "SimSun", serif; font-size: 26px; line-height: 1.35; font-weight: 600; overflow-wrap: anywhere; }
.ex-note { margin: 4px 0 0; font-size: 12.5px; line-height: 1.6; color: #55504A; overflow-wrap: anywhere; }
.ex-item { margin: 12px 0 0; padding-top: 10px; border-top: 1px solid #CFC7B8; overflow-wrap: anywhere; }
.ex-tpl { margin: 0 0 4px; font-size: 12.5px; color: #2D5B88; }
.ex-prompt { margin: 0 0 8px; font-family: "Noto Serif SC", "SimSun", serif; font-size: 18px; line-height: 1.5; font-weight: 600; overflow-wrap: anywhere; }
.ex-options { margin: 0 0 8px; padding: 0; border: none; }
.ex-options legend { padding: 0; margin: 0 0 4px; font-size: 12.5px; color: #55504A; }
.ex-option { display: flex; gap: 8px; align-items: flex-start; padding: 6px 8px; margin: 0 0 4px; border: 1px solid #CFC7B8; background: #F6F3EC; font-size: 14px; line-height: 1.6; overflow-wrap: anywhere; }
.ex-option input { margin-top: 4px; }
.ex-input-label { display: block; margin: 0 0 8px; font-size: 13px; color: #55504A; }
.ex-input { display: block; width: 100%; max-width: 320px; min-height: 36px; margin-top: 4px; padding: 6px 8px; border: 1px solid #847B6C; border-radius: 6px; background: #FCFAF5; color: #1E1C19; font: inherit; font-size: 15px; }
.ex-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: 0 0 6px; }
.ex-btn { min-height: 34px; padding: 4px 12px; border: 1px solid #2D5B88; border-radius: 6px; background: #2D5B88; color: #FCFAF5; font: inherit; font-size: 13px; cursor: pointer; }
.ex-result { font-size: 13px; line-height: 1.6; color: #1E1C19; overflow-wrap: anywhere; }
.ex-omissions { margin: 10px 0 0; padding: 8px 10px; border: 1px solid #CFC7B8; background: #EFEBE2; overflow-wrap: anywhere; }
.ex-omissions h2 { margin: 0 0 4px; font-size: 14px; line-height: 1.5; }
.ex-omissions ul { margin: 0; padding-left: 18px; }
.ex-omissions li { margin: 2px 0; font-size: 12.5px; line-height: 1.6; color: #55504A; }
.ex-source { margin: 4px 0 0; font-size: 12px; line-height: 1.55; color: #55504A; overflow-wrap: anywhere; }
.ex-footer { margin-top: 12px; padding-top: 8px; border-top: 1px solid #CFC7B8; font-size: 12px; line-height: 1.6; color: #55504A; overflow-wrap: anywhere; }
@media print { body { background: #FCFAF5; } .ex-sheet { margin: 0; border: none; width: auto; padding: 0; } .ex-actions { display: none; } }
`;

const EXERCISE_SCRIPT = `(function () {
  'use strict';
  var dataNode = document.getElementById('exercise-data');
  if (!dataNode) return;
  var payload = JSON.parse(dataNode.textContent || '{}');
  var items = Array.isArray(payload.items) ? payload.items : [];
  function itemById(id) {
    for (var i = 0; i < items.length; i += 1) {
      if (items[i] && items[i].id === id) return items[i];
    }
    return null;
  }
  function fmt(value) {
    if (!Number.isFinite(value)) return '条件未定义';
    var rounded = Math.round(value * 100) / 100;
    return String(rounded);
  }
  function expectedOf(item) {
    if (item.template === 'single_choice') {
      return { kind: 'choice', display: String(item.expectedDisplay || '') };
    }
    if (item.template === 'ratio_check') {
      var den = Number(item.denominator);
      var num = Number(item.numerator);
      if (!Number.isFinite(den) || den <= 0 || !Number.isFinite(num)) {
        return { kind: 'undefined', display: '条件未定义' };
      }
      var pct = (num / den) * 100;
      return { kind: 'number', display: fmt(pct) + '%', value: pct };
    }
    if (item.template === 'unit_rate') {
      var divisor = Number(item.divisor);
      var n = Number(item.numerator);
      if (!Number.isFinite(divisor) || divisor <= 0 || !Number.isFinite(n)) {
        return { kind: 'undefined', display: '条件未定义' };
      }
      var val = n / divisor;
      return { kind: 'number', display: fmt(val), value: val };
    }
    return { kind: 'invalid', display: '不支持的受控模板' };
  }
  function grade(item, rawValue) {
    var expected = expectedOf(item);
    var raw = typeof rawValue === 'string' ? rawValue.replace(/^\\s+|\\s+$/g, '') : '';
    var rejected = '只接受受控模板允许的数字或“条件未定义”，不会执行任何输入代码。';
    if (!item || expected.kind === 'invalid') {
      return { correct: false, message: '该题模板不在白名单内，已拒绝运算。' };
    }
    if (item.template === 'single_choice') {
      var ids = {};
      var options = Array.isArray(item.options) ? item.options : [];
      for (var i = 0; i < options.length; i += 1) ids[options[i].id] = true;
      if (!raw || !ids[raw]) return { correct: false, message: '请选择一个有效选项。' };
      var okChoice = raw === item.correctOptionId;
      return {
        correct: okChoice,
        message: (okChoice ? '回答正确。' : '回答不正确。参考答案：' + expected.display + '。') + String(item.explain || '')
      };
    }
    if (!raw || raw.length > 24) return { correct: false, message: rejected };
    var normalized = raw.replace(/％/g, '%');
    var pattern = item.template === 'ratio_check' ? /^-?\\d+(?:\\.\\d{1,4})?%?$/ : /^-?\\d+(?:\\.\\d{1,4})?$/;
    if (!pattern.test(normalized)) return { correct: false, message: rejected };
    if (expected.kind === 'undefined') {
      var okUndefined = normalized === '条件未定义';
      return {
        correct: okUndefined,
        message: okUndefined
          ? '回答正确。' + String(item.explain || '')
          : '回答不正确。分母为 0 时结果应为“条件未定义”，不能写成 ' + normalized + '。' + String(item.explain || '')
      };
    }
    var number = Number(normalized.replace(/%$/, ''));
    if (!Number.isFinite(number)) return { correct: false, message: rejected };
    var tolerance = item.template === 'ratio_check' ? 0.051 : 0.011;
    var okNumber = Math.abs(number - expected.value) <= tolerance;
    return {
      correct: okNumber,
      message: okNumber
        ? '回答正确。' + String(item.explain || '')
        : '回答不正确。参考答案：' + expected.display + '。' + String(item.explain || '')
    };
  }
  function readResponse(item, box) {
    if (item.template === 'single_choice') {
      var checked = box.querySelector('input[type="radio"]:checked');
      return checked ? String(checked.value || '') : '';
    }
    var input = box.querySelector('[data-exercise-input]');
    return input ? String(input.value || '') : '';
  }
  function bind(box) {
    var id = box.getAttribute('data-exercise-item');
    var item = itemById(id);
    var button = box.querySelector('[data-exercise-check]');
    var result = box.querySelector('[data-exercise-result]');
    if (!item || !button || !result) return;
    button.addEventListener('click', function () {
      var graded = grade(item, readResponse(item, box));
      result.textContent = graded.message;
      result.setAttribute('data-result', graded.correct ? 'correct' : 'wrong');
      box.setAttribute('data-graded', graded.correct ? 'correct' : 'wrong');
    });
  }
  var boxes = document.querySelectorAll('[data-exercise-item]');
  for (var i = 0; i < boxes.length; i += 1) bind(boxes[i]);
})();`;

export function renderControlledExerciseHtml(artifact: ControlledExerciseArtifact): string {
  const itemsHtml = artifact.items
    .map((item, index) => {
      const optionHtml =
        item.template === 'single_choice'
          ? `<fieldset class="ex-options"><legend>选择与原句一致的一项</legend>${(item.options ?? [])
              .map(
                (opt) =>
                  `<label class="ex-option" data-exercise-option="${escapeHtml(opt.id)}"><input type="radio" name="item-${escapeHtml(item.id)}" value="${escapeHtml(opt.id)}"><span>${escapeHtml(opt.label)}</span></label>`,
              )
              .join('')}</fieldset>`
          : `<label class="ex-input-label">你的作答（只接受数字${item.template === 'ratio_check' ? '或百分数' : ''}；分母为 0 写“条件未定义”）<input type="text" class="ex-input" data-exercise-input="${escapeHtml(item.id)}" inputmode="decimal" maxlength="24" autocomplete="off" spellcheck="false"></label>`;
      return `<section class="ex-item" data-exercise-item="${escapeHtml(item.id)}" data-template="${escapeHtml(item.template)}" data-source-index="${item.sourceRef.evidenceIndex}">
  <p class="ex-tpl"><span class="mono">${String(index + 1).padStart(2, '0')}</span> ${escapeHtml(controlledExerciseTemplateLabel(item.template))} · 证据角标 [${item.sourceRef.evidenceIndex}] · 受控模板</p>
  <h2 class="ex-prompt">${escapeHtml(item.prompt)}</h2>
  ${optionHtml}
  <div class="ex-actions"><button type="button" class="ex-btn" data-exercise-check="${escapeHtml(item.id)}">核对本题</button><span class="ex-result" data-exercise-result="${escapeHtml(item.id)}" role="status" aria-live="polite"></span></div>
  <p class="ex-source" data-exercise-source="${item.sourceRef.evidenceIndex}">来源：[${item.sourceRef.evidenceIndex}] 《${escapeHtml(item.sourceRef.docTitle)}》 v${item.sourceRef.revisionNo} · revisionId ${escapeHtml(item.sourceRef.revisionId)} · ${escapeHtml(item.sourceRef.locator)} · 原句：${escapeHtml(truncateText(item.sourceRef.quote, 110))}</p>
</section>`;
    })
    .join('\n');
  const payload = {
    items: artifact.items.map((item) => ({
      id: item.id,
      template: item.template,
      expectedDisplay: computeControlledExpected(item).display,
      numerator: item.numerator,
      denominator: item.denominator,
      divisor: item.divisor,
      correctOptionId: item.correctOptionId,
      options: (item.options ?? []).map((opt) => ({ id: opt.id, label: opt.label })),
      explain: item.explain,
    })),
  };
  const omissions = artifact.omissions ?? [];
  const omissionsHtml =
    omissions.length > 0
      ? `<section class="ex-omissions" data-exercise-omission="true">
  <h2>已跳过与资料缺口</h2>
  <ul>${omissions
    .map(
      (omission) =>
        `<li data-exercise-omission-template="${escapeHtml(omission.template)}">${escapeHtml(controlledExerciseTemplateLabel(omission.template))}：${escapeHtml(omission.reason)}</li>`,
    )
    .join('')}</ul>
</section>`
      : '';
  const provenanceHtml = [
    `来源标识：${provenanceLabel(artifact.provenance, { createdAt: artifact.createdAt })}`,
    `生成标识：艾老师 · ${artifact.provenance === 'preset' ? '预制演示' : '本地规则编排'} · 受控模板 · 隔离运算 · 未调用在线模型`,
    `生成时间：${new Date(artifact.createdAt).toLocaleString('zh-CN')}`,
  ]
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(artifact.title)} · 受控独立交互练习</title>
<style>${EXERCISE_CSS}</style>
</head>
<body>
<main class="ex-sheet">
<header class="ex-head">
  <p class="ex-note">独立交互练习 · 受控模板 · 隔离运算 · 不执行任意代码 · 逐题可查证据来源</p>
  <h1 class="ex-title">${escapeHtml(artifact.title)}</h1>
  <p class="ex-note">${escapeHtml(CONTROLLED_EXERCISE_NOTICE)}</p>
</header>
${omissionsHtml}
${itemsHtml}
<footer class="ex-footer" data-exercise-footer="true">
  <p>受控模板说明：只允许预置单选、比值与单位分组模板；核对只做白名单算术与选项比对，不执行任意代码，不联网。</p>
  ${provenanceHtml}
</footer>
</main>
<script id="exercise-data" type="application/json">${jsonForScript(payload)}</script>
<script>${EXERCISE_SCRIPT}</script>
</body>
</html>`;
}

export interface ControlledExerciseCheckResult {
  ok: boolean;
  checks: {
    chinese: boolean;
    sources: boolean;
    isolation: boolean;
    noArbitraryCode: boolean;
    provenance: boolean;
  };
  issues: string[];
}

export function inspectControlledExerciseExport(
  artifact: ControlledExerciseArtifact,
  overrideHtml?: string,
): ControlledExerciseCheckResult {
  const html = overrideHtml ?? renderControlledExerciseHtml(artifact);
  const plain = plainTextOfHtml(html);
  const validation = validateControlledExerciseArtifact(artifact);
  const evidenceByIndex = new Map(
    (Array.isArray(artifact.evidence) ? artifact.evidence : []).map((entry) => [entry.index, entry]),
  );
  const sourcesPresent =
    validation.sourcesOk &&
    artifact.items.length > 0 &&
    artifact.items.every((item) => {
      const entry = evidenceByIndex.get(item.sourceRef?.evidenceIndex);
      return Boolean(
        entry &&
          html.includes(entry.revisionId) &&
          plain.includes(entry.docTitle) &&
          plain.includes(`[${entry.index}]`),
      );
    });
  const scriptTagCount = (html.match(/<script\b/gi) ?? []).length;
  const blockedNetworkTokens = [
    ['fe', 'tch('].join(''),
    ['XML', 'HttpRequest'].join(''),
    ['Web', 'Socket'].join(''),
    ['send', 'Beacon'].join(''),
  ];
  const noNetworkApis =
    !blockedNetworkTokens.some((token) => html.includes(token)) &&
    !/<script[^>]+src=/i.test(html);
  const checks = {
    chinese:
      hasChinese(artifact.title) &&
      plain.includes(artifact.title) &&
      !html.includes('\uFFFD') &&
      hasChinese(plain),
    sources: sourcesPresent,
    isolation:
      html.includes('Content-Security-Policy') &&
      html.includes("default-src 'none'") &&
      html.includes("script-src 'unsafe-inline'") &&
      noNetworkApis &&
      !/allow-same-origin/i.test(html) &&
      !/https?:\/\//i.test(html) &&
      !/\bnavigator\.mediaDevices\b/.test(html),
    noArbitraryCode:
      validation.templatesOk &&
      !/\beval\s*\(/.test(html) &&
      !/new\s+Function\b/.test(html) &&
      !/\bFunction\s*\(/.test(html) &&
      !/javascript:/i.test(html) &&
      scriptTagCount <= 2,
    provenance:
      plain.includes('未调用在线模型') &&
      plain.includes('生成标识') &&
      plain.includes('来源标识') &&
      plain.includes('受控模板') &&
      plain.includes('隔离运算') &&
      plain.includes('不执行任意代码') &&
      plain.includes(provenanceLabel(artifact.provenance, { createdAt: artifact.createdAt })),
  };
  const issues: string[] = [];
  if (!checks.chinese) issues.push('中文检查未通过：标题、题干缺少中文或含乱码。');
  if (!checks.sources) issues.push('来源检查未通过：题目未逐一对应可回查的证据角标与来源版本。');
  if (!checks.isolation) issues.push('隔离检查未通过：缺少 CSP 或无网络隔离声明。');
  if (!checks.noArbitraryCode) issues.push('受控代码检查未通过：存在未知模板或任意代码执行风险。');
  if (!checks.provenance) issues.push('生成标识检查未通过：缺少受控模板、隔离运算或未调用在线模型标识。');
  if (!validation.ok) issues.push(...validation.issues);
  return { ok: Object.values(checks).every(Boolean) && validation.ok, checks, issues };
}

export function serializeControlledExerciseMarkdown(artifact: ControlledExerciseArtifact): string {
  const lines: string[] = [];
  lines.push(`# ${artifact.title}`);
  lines.push('');
  lines.push(`> 独立交互练习 · 受控模板 · 隔离运算 · 不执行任意代码`);
  lines.push(`> ${CONTROLLED_EXERCISE_NOTICE}`);
  lines.push('');
  for (const item of artifact.items) {
    lines.push(`## ${controlledExerciseTemplateLabel(item.template)}`);
    lines.push('');
    lines.push(item.prompt);
    lines.push('');
    if (item.template === 'single_choice') {
      for (const opt of item.options ?? []) lines.push(`- ${opt.id}. ${opt.label}`);
      lines.push('');
    } else {
      const expected = computeControlledExpected(item);
      lines.push(`- 受控参考结果：${expected.display}`);
      lines.push('');
    }
    lines.push(`- 证据来源：[${item.sourceRef.evidenceIndex}] 《${item.sourceRef.docTitle}》 v${item.sourceRef.revisionNo} · revisionId ${item.sourceRef.revisionId} · ${item.sourceRef.locator}`);
    lines.push(`- 原句：${truncateText(item.sourceRef.quote, 140)}`);
    lines.push(`- 解析：${item.explain}`);
    lines.push('');
  }
  if ((artifact.omissions ?? []).length > 0) {
    lines.push('## 已跳过与资料缺口');
    lines.push('');
    for (const omission of artifact.omissions ?? []) {
      lines.push(`- ${controlledExerciseTemplateLabel(omission.template)}：${omission.reason}`);
    }
    lines.push('');
  }
  lines.push('## 证据索引');
  lines.push('');
  for (const entry of artifact.evidence) {
    lines.push(
      `- [${entry.index}] 《${entry.docTitle}》 v${entry.revisionNo} · revisionId ${entry.revisionId} · ${entry.locator || entry.heading}${entry.quote ? ` · ${truncateText(entry.quote, 120)}` : ''}`,
    );
  }
  lines.push('');
  lines.push(`> 来源标识：${provenanceLabel(artifact.provenance, { createdAt: artifact.createdAt })}`);
  lines.push(`> 生成标识：艾老师 · ${artifact.provenance === 'preset' ? '预制演示' : '本地规则编排'} · 受控模板 · 隔离运算 · 未调用在线模型`);
  lines.push(`> 生成时间：${new Date(artifact.createdAt).toLocaleString('zh-CN')}`);
  return lines.join('\n');
}

export function prepareControlledExerciseExport(artifact: ControlledExerciseArtifact): {
  ok: boolean;
  filename: string;
  html: string;
  markdown: string;
  check: ControlledExerciseCheckResult;
} {
  const html = renderControlledExerciseHtml(artifact);
  const markdown = serializeControlledExerciseMarkdown(artifact);
  const check = inspectControlledExerciseExport(artifact, html);
  return {
    ok: check.ok,
    filename: `${safeFilename(artifact.title, '受控交互练习')}_独立练习.html`,
    html,
    markdown,
    check,
  };
}

export interface NormalizedExerciseState {
  controlledExercises: ControlledExerciseArtifact[];
  activeExerciseId: string | null;
}

export function normalizeExerciseState(
  raw: Partial<WorkspaceState> | null | undefined,
): NormalizedExerciseState {
  const controlledExercises = Array.isArray(raw?.controlledExercises)
    ? raw!.controlledExercises.filter(
        (item): item is ControlledExerciseArtifact =>
          Boolean(item && typeof item === 'object' && item.id && Array.isArray(item.items)),
      )
    : [];
  const activeExerciseId =
    typeof raw?.activeExerciseId === 'string' &&
    controlledExercises.some((item) => item.id === raw.activeExerciseId)
      ? raw.activeExerciseId
      : controlledExercises[0]?.id ?? null;
  return { controlledExercises, activeExerciseId };
}
