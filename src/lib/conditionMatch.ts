// 条件词与候选原句匹配：按问题明确问到的天气/日期/星期/组别/预约/方位等条件筛选，避免拿另一条件的原句作答
export type ConditionKind =
  | 'weather'
  | 'weekday'
  | 'date'
  | 'reservation'
  | 'group'
  | 'side'
  | 'context'
  | 'clause';

export interface ConditionDescriptor {
  kind: ConditionKind;
  value: string;
  label: string;
}

function normalizeSpace(text: string): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function compact(text: string): string {
  return normalizeSpace(text)
    .toLowerCase()
    .replace(/[\s，,。．.!！?？;；:：、"“”'‘’「」『』（）()【】\[\]［］《》<>—–\-]/g, '');
}

const WEATHER_SURFACES: Array<{ re: RegExp; value: string; label: string }> = [
  { re: /雷阵雨(?:天|时|天气)?/g, value: '雷阵雨', label: '雷阵雨' },
  { re: /暴雨(?:天|时|天气)?/g, value: '暴雨', label: '暴雨' },
  { re: /大雨(?:天|时|天气)?/g, value: '大雨', label: '大雨' },
  { re: /中雨(?:天|时|天气)?/g, value: '中雨', label: '中雨' },
  { re: /小雨(?:天|时|天气)?/g, value: '小雨', label: '小雨' },
  { re: /阵雨(?:天|时|天气)?/g, value: '阵雨', label: '阵雨' },
  { re: /(?:下雨|降雨|落雨)(?:天|时)?/g, value: '雨', label: '雨天' },
  { re: /(?:下雪|降雪)(?:天|时)?/g, value: '雪', label: '雪天' },
  { re: /(?:晴天|晴时|晴朗|大晴天?)/g, value: '晴', label: '晴天' },
  { re: /(?:雨天|雨时)/g, value: '雨', label: '雨天' },
  { re: /(?:阴天|阴时)/g, value: '阴', label: '阴天' },
  { re: /(?:雪天|雪时)/g, value: '雪', label: '雪天' },
  { re: /(?:雾天|大雾|雾霾)/g, value: '雾', label: '雾天' },
  { re: /多云/g, value: '多云', label: '多云' },
  { re: /大风天?/g, value: '大风', label: '大风' },
  { re: /高温天?/g, value: '高温', label: '高温' },
  { re: /低温天?/g, value: '低温', label: '低温' },
  { re: /寒冷/g, value: '寒冷', label: '寒冷' },
  { re: /炎热/g, value: '炎热', label: '炎热' },
  { re: /台风/g, value: '台风', label: '台风' },
  { re: /冰雹/g, value: '冰雹', label: '冰雹' },
  { re: /霜冻/g, value: '霜冻', label: '霜冻' },
];

const WEEKDAY_RE = /(?:星期|周|礼拜)([一二三四五六日天七])/g;
const DATE_RE = /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g;
const RESERVATION_RE = /(无需|不需要|无须|免|有|无|没有|未|没|需要|须)\s*(?:提前)?\s*预约/g;
const GROUP_RE = /(?:(红|橙|黄|绿|青|蓝|紫|黑|白|灰|金|银|甲|乙|丙|丁)组|(实验|对照|测试|教师|学生|家长|普通|重点)组|([A-Za-z0-9]{1,3})组|(第[一二三四五六七八九十0-9]{1,3})组)/g;
const SIDE_RE = /(东|西|南|北|左|右)(侧|边|面)/g;
const SIDE_SHORT_RE = /(东|西|南|北)(?=量杯|杯|区|台|门|仓|架|炉)/g;
const CONTEXT_WORDS = [
  '同一轮',
  '本轮',
  '当天',
  '当日',
  '今年',
  '去年',
  '明年',
  '上午',
  '下午',
  '晚上',
  '周末',
  '工作日',
  '节假日',
  '月初',
  '月末',
  '同一时间',
  '同一批次',
];

function canonicalWeekday(raw: string): string {
  const ch = raw === '天' || raw === '七' ? '日' : raw;
  return `星期${ch}`;
}

function canonicalReservation(raw: string): { value: string; label: string } {
  if (raw === '有') return { value: '有预约', label: '有预约' };
  if (raw === '无' || raw === '没有' || raw === '未' || raw === '没') {
    return { value: '无预约', label: '无预约' };
  }
  if (raw === '无需' || raw === '不需要' || raw === '无须' || raw === '免') {
    return { value: '无需预约', label: '无需预约' };
  }
  return { value: '需要预约', label: '需要预约' };
}

function canonicalSide(dir: string): string {
  return `${dir}侧`;
}

function replaceAllCanonical(text: string): string {
  let out = text;
  out = out.replace(WEEKDAY_RE, (match, ch: string) => canonicalWeekday(ch));
  for (const item of WEATHER_SURFACES) {
    out = out.replace(item.re, item.label);
  }
  out = out.replace(RESERVATION_RE, (match, lead: string) => {
    const canonical = canonicalReservation(lead);
    return match.includes('预约') ? canonical.label : match;
  });
  out = out.replace(SIDE_RE, (_match, dir: string) => canonicalSide(dir));
  out = out.replace(SIDE_SHORT_RE, (_match, dir: string) => canonicalSide(dir));
  out = out.replace(DATE_RE, (_match, year: string | undefined, month: string, day: string) => {
    const m = Number(month);
    const d = Number(day);
    return year ? `${year}年${m}月${d}日` : `${m}月${d}日`;
  });
  return out;
}

function collectWeather(text: string): ConditionDescriptor[] {
  const out: ConditionDescriptor[] = [];
  for (const item of WEATHER_SURFACES) {
    item.re.lastIndex = 0;
    if (item.re.test(text)) {
      out.push({ kind: 'weather', value: item.value, label: item.label });
    }
  }
  return out;
}

function collectWeekdays(text: string): ConditionDescriptor[] {
  const out: ConditionDescriptor[] = [];
  WEEKDAY_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WEEKDAY_RE.exec(text))) {
    const value = canonicalWeekday(m[1]);
    out.push({ kind: 'weekday', value, label: value });
  }
  return out;
}

function collectDates(text: string): ConditionDescriptor[] {
  const out: ConditionDescriptor[] = [];
  DATE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DATE_RE.exec(text))) {
    const month = Number(m[2]);
    const day = Number(m[3]);
    const value = m[1] ? `${m[1]}年${month}月${day}日` : `${month}月${day}日`;
    out.push({ kind: 'date', value, label: value });
  }
  return out;
}

function collectReservations(text: string): ConditionDescriptor[] {
  const out: ConditionDescriptor[] = [];
  RESERVATION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RESERVATION_RE.exec(text))) {
    const canonical = canonicalReservation(m[1]);
    out.push({ kind: 'reservation', value: canonical.value, label: canonical.label });
  }
  return out;
}

function collectGroups(text: string): ConditionDescriptor[] {
  const out: ConditionDescriptor[] = [];
  GROUP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = GROUP_RE.exec(text))) {
    const value = m[1]
      ? `${m[1]}组`
      : m[2]
        ? `${m[2]}组`
        : m[3]
          ? `${m[3].toUpperCase()}组`
          : m[4];
    if (value) out.push({ kind: 'group', value, label: value });
  }
  return out;
}

function collectSides(text: string): ConditionDescriptor[] {
  const out: ConditionDescriptor[] = [];
  SIDE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SIDE_RE.exec(text))) {
    const value = canonicalSide(m[1]);
    out.push({ kind: 'side', value, label: value });
  }
  SIDE_SHORT_RE.lastIndex = 0;
  while ((m = SIDE_SHORT_RE.exec(text))) {
    const value = canonicalSide(m[1]);
    out.push({ kind: 'side', value, label: value });
  }
  return out;
}

function collectContexts(text: string): ConditionDescriptor[] {
  const out: ConditionDescriptor[] = [];
  for (const word of CONTEXT_WORDS) {
    if (text.includes(word)) out.push({ kind: 'context', value: word, label: word });
  }
  return out;
}

function collectKnownDescriptors(text: string): ConditionDescriptor[] {
  const clean = normalizeSpace(text);
  return [
    ...collectWeather(clean),
    ...collectWeekdays(clean),
    ...collectDates(clean),
    ...collectReservations(clean),
    ...collectGroups(clean),
    ...collectSides(clean),
    ...collectContexts(clean),
  ];
}

function dedupeDescriptors(list: ConditionDescriptor[]): ConditionDescriptor[] {
  const seen = new Set<string>();
  const out: ConditionDescriptor[] = [];
  for (const item of list) {
    if (!item.value) continue;
    const key = `${item.kind}\u0000${item.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function canonicalConditionClause(clause: string): string {
  let text = compact(clause);
  text = text.replace(/^(?:当|在|如果|若|假如|倘若)/, '');
  text = text.replace(/(?:的时候|时)$/, '');
  text = replaceAllCanonical(text);
  return compact(text);
}

const CONDITION_CLAUSE_PREDICATE_RE =
  /(?:允许|不允许|可以|不可以|不能|禁止|通过|未通过|复检|验收|借用|使用|登记|记录|记载|借阅|参观|参加|进入|提供|开放|关闭|安排|要求|规定|采用|包含|不含|包括|不包括|达到|超过|低于|高于|等于|增加|减少|提高|降低|合计|共计|共)/;

function stripConditionSurfaces(clause: string): string {
  let text = compact(clause);
  text = text.replace(/^(?:当|在|于|如果|若|假如|倘若)/, '');
  text = text.replace(/(?:的时候|时|期间|之内|以内|当天|当日|早上|上午|下午|晚上)/g, '');
  for (const item of WEATHER_SURFACES) {
    item.re.lastIndex = 0;
    text = text.replace(item.re, '');
  }
  text = text.replace(WEEKDAY_RE, '');
  text = text.replace(DATE_RE, '');
  text = text.replace(RESERVATION_RE, '');
  text = text.replace(SIDE_RE, '');
  text = text.replace(SIDE_SHORT_RE, '');
  for (const word of CONTEXT_WORDS) {
    text = text.split(word).join('');
  }
  text = text.replace(GROUP_RE, '');
  text = text.replace(/的/g, '');
  return text;
}

// 仅把“纯条件短语”（如 雨天时/星期三/有预约时/同一轮/10月1日）当作前置条件；
// 含谓语、动作或量值的主句（如 石泉馆星期日不允许绿组访客借用画架）不能被当成条件从句
export function isConditionLikeClause(clause: string): boolean {
  const clean = normalizeSpace(clause);
  if (!clean || clean.length > 24) return false;
  if (/(?:吗|呢|多少|几|是否|怎么|如何|什么|哪|为什么)/.test(clean)) return false;
  const descriptors = collectKnownDescriptors(clean);
  if (descriptors.length > 0) {
    if (clean.length > 18) return false;
    return stripConditionSurfaces(clean) === '';
  }
  if (/(?:的时候|时)$/.test(clean)) {
    return clean.length <= 10 && !CONDITION_CLAUSE_PREDICATE_RE.test(clean);
  }
  return (
    /^(?:当|如果|若|假如|倘若)/.test(clean) &&
    clean.length <= 12 &&
    !CONDITION_CLAUSE_PREDICATE_RE.test(clean)
  );
}

const isConditionClause = isConditionLikeClause;

export function extractLeadingCondition(text: string): string | null {
  const clean = normalizeSpace(text);
  if (!clean) return null;
  const commaIdx = clean.search(/[，,]/);
  if (commaIdx > 0) {
    const first = clean.slice(0, commaIdx).trim();
    if (isConditionClause(first)) return first;
  }
  const suffixTime = /^((?:当|在|如果|若|假如|倘若)?[^，,。；;！？?!]{1,16}?(?:的时候|时))/.exec(clean);
  if (
    suffixTime &&
    isConditionClause(suffixTime[1]) &&
    (/^(?:当|在|如果|若|假如|倘若)/.test(suffixTime[1]) ||
      collectKnownDescriptors(suffixTime[1]).length > 0)
  ) {
    return suffixTime[1];
  }
  const prefix =
    /^((?:如果|若|假如|倘若|当)?(?:星期[一二三四五六日天]|周[一二三四五六日天]|礼拜[一二三四五六日天]|(?:雷阵雨|暴雨|大雨|中雨|小雨|阵雨|晴天|雨天|阴天|雪天|雾天|大风天|高温天|低温天|下雨天|下雪天|下雪|下雨)|(?:有|无|没有|未|无需|不需要)预约|\d{1,4}\s*年?\s*\d{0,2}\s*月?\s*\d{1,2}\s*[日号]|同一轮|本轮|当天|当日))(?:的时候|时)?/.exec(
      clean,
    );
  if (prefix && isConditionClause(prefix[1])) return prefix[1];
  return null;
}

export function extractConditionDescriptors(text: string): ConditionDescriptor[] {
  const clean = normalizeSpace(text);
  if (!clean) return [];
  const known = collectKnownDescriptors(clean);
  const out = [...known];
  const leading = extractLeadingCondition(clean);
  if (leading) {
    const clauseKnown = collectKnownDescriptors(leading);
    if (clauseKnown.length === 0) {
      const value = canonicalConditionClause(leading);
      if (value) out.push({ kind: 'clause', value, label: value });
    }
  }
  return dedupeDescriptors(out);
}

function canonicalFullText(text: string): string {
  return compact(replaceAllCanonical(normalizeSpace(text)));
}

export function candidateMatchesQuestionConditions(question: string, candidateText: string): boolean {
  const asked = extractConditionDescriptors(question);
  if (asked.length === 0) return true;
  const candidate = extractConditionDescriptors(candidateText);
  const candidateCanonical = canonicalFullText(candidateText);
  for (const item of asked) {
    if (item.kind === 'clause') {
      if (!candidateCanonical.includes(item.value)) return false;
      continue;
    }
    if (!candidate.some((have) => have.kind === item.kind && have.value === item.value)) {
      return false;
    }
  }
  return true;
}

export function questionConditionLabels(question: string): string[] {
  const labels: string[] = [];
  for (const item of extractConditionDescriptors(question)) {
    if (item.kind === 'clause') continue;
    if (!labels.includes(item.label)) labels.push(item.label);
  }
  if (labels.length > 0) return labels;
  return extractConditionDescriptors(question)
    .map((item) => item.label)
    .filter((label, index, arr) => label && arr.indexOf(label) === index);
}

export function conditionValues(question: string): ConditionDescriptor[] {
  return extractConditionDescriptors(question);
}

// 去掉问题中的条件短语、疑问模板与虚词，留下问题真正问到的对象、动作或指标
function stripQuestionConditions(question: string): string {
  let out = normalizeSpace(question);
  for (let i = 0; i < 3; i += 1) {
    const leading = extractLeadingCondition(out);
    if (!leading || !out.startsWith(leading)) break;
    out = out.slice(leading.length).replace(/^[，,；;：:\s]+/, ' ');
  }
  WEEKDAY_RE.lastIndex = 0;
  out = out.replace(WEEKDAY_RE, ' ');
  DATE_RE.lastIndex = 0;
  out = out.replace(DATE_RE, ' ');
  for (const item of WEATHER_SURFACES) {
    item.re.lastIndex = 0;
    out = out.replace(item.re, ' ');
  }
  RESERVATION_RE.lastIndex = 0;
  out = out.replace(RESERVATION_RE, ' ');
  GROUP_RE.lastIndex = 0;
  out = out.replace(GROUP_RE, ' ');
  SIDE_RE.lastIndex = 0;
  out = out.replace(SIDE_RE, ' ');
  SIDE_SHORT_RE.lastIndex = 0;
  out = out.replace(SIDE_SHORT_RE, ' ');
  for (const word of CONTEXT_WORDS) {
    out = out.split(word).join(' ');
  }
  return normalizeSpace(out);
}

const QUESTION_TARGET_TEMPLATE_RE =
  /(?:(?:是多少|多少)(?:毫升|千克|公斤|厘米|毫米|公里|分钟|小时|个百分点|百分点|升|克|米|吨|元|角|分|人|本|册|件|台|箱|张|家|所|套|个|份|次|页|条|项|例|%|％)?|几(?:毫升|千克|公斤|厘米|毫米|公里|分钟|小时|个百分点|百分点|升|克|米|吨|元|角|分|人|本|册|件|台|箱|张|家|所|套|个|份|次|页|条|项|例|%|％)?|多长时间|多久|多长|有何规定|有什么规定|有哪些规定|什么规定|如何规定|怎么规定|怎样规定|的规定是什么|规定是什么|的规定有哪些|规定有哪些|有何要求|有什么要求|有哪些要求|如何要求|怎么要求|有没有|有否|是什么|什么|怎么样|怎样|怎么算|如何算|怎么计算|如何计算|怎么|如何|为什么|为何|结果|情况|状态|结论|答案|是否|能否|可否|能不能|可不可以|可以|不可以|不允许|允许|能够|不能|需要|应该|应当|请问|请帮我|我想问|想问|帮我|一下|哪些|哪个|哪|吗|呢|呀|吧)/g;

const QUESTION_TARGET_NOISE_RE =
  /[的了是在有为和与及或把将被让使给对向于中时吗呢呀吧啊请我你他她它们这那个些种能可会要须需不]/g;

function normalizeTargetSynonyms(text: string): string {
  return text
    .replace(/借用|借阅/g, '借')
    .replace(/使用|动用/g, '用')
    .replace(/游览|观赏|观看/g, '参观')
    .replace(/拍摄|摄影|照相/g, '拍照')
    .replace(/购买|采购|购置/g, '购')
    .replace(/进入|进馆|入馆/g, '进入');
}

export function questionTargetText(question: string): string {
  let out = stripQuestionConditions(question);
  out = out.replace(/[？?！!。.,，；;：:、"'“”‘’（）()\[\]【】《》<>]/g, ' ');
  out = out.replace(QUESTION_TARGET_TEMPLATE_RE, ' ');
  out = out.replace(QUESTION_TARGET_NOISE_RE, ' ');
  return normalizeTargetSynonyms(out.replace(/\s+/g, ''));
}

export function questionTargetLabels(question: string): string[] {
  const target = questionTargetText(question);
  return target ? [target] : [];
}

// 计算/比较/解释型问题不靠字面对象词拦截，沿用重算、口径与时间字段检查
export function questionRequiresTargetCheck(question: string): boolean {
  const clean = normalizeSpace(question);
  if (!clean) return false;
  if (/(?:怎么算|如何算|怎么计算|如何计算|为什么|为何|区别|差异|分母|分子|口径|定义|含义|意思)/.test(clean)) {
    return false;
  }
  if (
    /\d/.test(clean) &&
    /(?:比|较|同比|环比|增长|下降|上升|提高|降低|增加|减少|合计|总共|平均|相差)/.test(clean)
  ) {
    return false;
  }
  if (
    /(?:如果|若|假设|假如|倘若)/.test(clean) &&
    /(?:门槛|阈值|风险分|推演|会怎样|怎么变|如何变)/.test(clean)
  ) {
    return false;
  }
  if (/会怎样|会如何|怎么变|如何变/.test(clean)) return false;
  return true;
}

// 问题问到的对象、动作或指标必须按原句顺序在候选原句中找到依据：
// 不能只看逐字包含，否则反向施受关系、正反句共用字与机构名中的对象字样都会被误当成依据
export function candidateSupportsQuestionTarget(question: string, candidateText: string): boolean {
  const target = questionTargetText(question);
  if (!target) return true;
  const candidate = normalizeTargetSynonyms(compact(candidateText));
  if (!candidate) return false;
  let cursor = 0;
  for (const ch of target) {
    const found = candidate.indexOf(ch, cursor);
    if (found < 0) return false;
    cursor = found + 1;
  }
  return true;
}
