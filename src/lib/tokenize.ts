// R3-1 词法切分：中文双字、英文标识、数字与单位统一规范化（确定性规则）
export interface NumberUnit {
  number: string;
  unit: string;
}

const EN_UNIT_ALIASES: Record<string, string> = {
  mg: 'mg',
  milligram: 'mg',
  milligrams: 'mg',
  kg: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  g: 'g',
  gram: 'g',
  grams: 'g',
  km: 'km',
  cm: 'cm',
  mm: 'mm',
  m: 'm',
  ml: 'ml',
  l: 'l',
  ms: 'ms',
  s: 's',
  sec: 's',
  second: 's',
  seconds: 's',
  min: 'min',
  minute: 'min',
  minutes: 'min',
  h: 'h',
  hr: 'h',
  hour: 'h',
  hours: 'h',
  kb: 'kb',
  mb: 'mb',
  gb: 'gb',
  tb: 'tb',
  percent: '%',
  pct: '%',
  page: '页',
  pages: '页',
  item: '条',
  items: '条',
};

const CN_UNITS = [
  '万元',
  '小时',
  '分钟',
  '千克',
  '毫克',
  '毫升',
  '公里',
  '厘米',
  '毫米',
  '页',
  '条',
  '份',
  '段',
  '次',
  '人',
  '天',
  '年',
  '月',
  '日',
  '元',
  '秒',
  '个',
  '项',
  '笔',
  '组',
  '轮',
  '倍',
  '字',
  '行',
  '列',
  '张',
  '种',
  '步',
  '分',
  '米',
  '克',
  '升',
  '帧',
  '台',
  '件',
  '例',
  '道',
  '题',
].sort((a, b) => b.length - a.length);

function isChinese(code: number): boolean {
  return code >= 0x4e00 && code <= 0x9fff;
}

export function normalizeNumberToken(raw: string): string {
  const cleaned = raw.replace(/,/g, '');
  const negative = cleaned.startsWith('-');
  const unsigned = negative ? cleaned.slice(1) : cleaned;
  const [intPartRaw, fracPartRaw = ''] = unsigned.split('.');
  const intPart = (intPartRaw || '0').replace(/^0+(?=\d)/, '');
  const fracPart = fracPartRaw.replace(/0+$/, '');
  const body = fracPart ? `${intPart}.${fracPart}` : intPart;
  return negative && body !== '0' ? `-${body}` : body;
}

function matchUnitAt(s: string, start: number): { unit: string; end: number } | null {
  let j = start;
  while (j < s.length && /[ \t]/.test(s[j])) j++;
  if (s[j] === '%' || s[j] === '％') return { unit: '%', end: j + 1 };
  for (const unit of CN_UNITS) {
    if (s.startsWith(unit, j)) return { unit, end: j + unit.length };
  }
  const m = /^[A-Za-z]+/.exec(s.slice(j));
  if (m) {
    const lower = m[0].toLowerCase();
    const alias = EN_UNIT_ALIASES[lower];
    if (alias) return { unit: alias, end: j + m[0].length };
  }
  return null;
}

function matchNumberAt(s: string, start: number): { raw: string; end: number } | null {
  const rest = s.slice(start);
  const m = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/.exec(rest);
  if (!m) return null;
  const raw = m[0];
  // 避免把标识符中间的数字拆开（如 Regel42 已在字母分支整体处理）
  const prev = start > 0 ? s[start - 1] : '';
  if (prev && /[A-Za-z_]/.test(prev)) return null;
  return { raw, end: start + raw.length };
}

function splitIdentifier(raw: string): string[] {
  const lower = raw.toLowerCase();
  const out = [lower];
  const parts = raw.split(/[_-]+/).filter(Boolean);
  for (const part of parts) {
    const camel = part.split(/(?=[A-Z])/).filter(Boolean);
    for (const piece of camel.length > 1 ? camel : [part]) {
      const token = piece.toLowerCase();
      if (token && token !== lower && !out.includes(token)) out.push(token);
    }
  }
  return out;
}

interface ScanResult {
  tokens: string[];
  numberUnits: NumberUnit[];
}

function scan(text: string): ScanResult {
  const source = text;
  const tokens: string[] = [];
  const numberUnits: NumberUnit[] = [];
  let i = 0;
  while (i < source.length) {
    const code = source.charCodeAt(i);
    if (isChinese(code)) {
      let j = i;
      while (j < source.length && isChinese(source.charCodeAt(j))) j++;
      const run = source.slice(i, j);
      if (run.length === 1) tokens.push(run);
      else {
        for (let p = 0; p < run.length - 1; p++) tokens.push(run.slice(p, p + 2));
      }
      i = j;
      continue;
    }
    if (/\d/.test(source[i])) {
      const num = matchNumberAt(source, i);
      if (!num) {
        i++;
        continue;
      }
      const number = normalizeNumberToken(num.raw);
      tokens.push(number);
      const unit = matchUnitAt(source, num.end);
      if (unit) {
        tokens.push(unit.unit);
        numberUnits.push({ number, unit: unit.unit });
        i = unit.end;
      } else {
        numberUnits.push({ number, unit: '' });
        i = num.end;
      }
      continue;
    }
    if (/[A-Za-z_]/.test(source[i])) {
      let j = i;
      while (j < source.length) {
        const ch = source[j];
        if (/[A-Za-z0-9_]/.test(ch)) {
          j++;
          continue;
        }
        if (ch === '-' && j + 1 < source.length && /[A-Za-z0-9]/.test(source[j + 1])) {
          j++;
          continue;
        }
        break;
      }
      const raw = source.slice(i, j);
      for (const token of splitIdentifier(raw)) tokens.push(token);
      i = j;
      continue;
    }
    i++;
  }
  return { tokens, numberUnits };
}

export function tokenize(text: string): string[] {
  return scan(text).tokens;
}

export function extractNumberUnits(text: string): NumberUnit[] {
  const seen = new Set<string>();
  const out: NumberUnit[] = [];
  for (const item of scan(text).numberUnits) {
    const key = `${item.number}\u0000${item.unit}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function normalizeIdentifierKey(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '');
}
