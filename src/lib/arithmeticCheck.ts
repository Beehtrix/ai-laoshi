// 只处理完整、短小的四则等式。用分数精确比较十进制显示的半单位舍入边界。
export interface ArithmeticResult { ok: boolean; expected?: string }
type Fraction = { n: bigint; d: bigint };
const literal = /^(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)%?/;

function numberOf(raw: string): Fraction {
  const value = raw.replace(/[,%]/g, '');
  const decimals = value.split('.')[1]?.length ?? 0;
  return { n: BigInt(value.replace('.', '')), d: 10n ** BigInt(decimals + (raw.endsWith('%') ? 2 : 0)) };
}

function operate(a: Fraction, op: string, b: Fraction): Fraction {
  if (!a.d || !b.d) return { n: 0n, d: 0n };
  if (op === '/') return { n: a.n * b.d, d: a.d * b.n };
  if (op === '*') return { n: a.n * b.n, d: a.d * b.d };
  return { n: a.n * b.d + (op === '+' ? b.n : -b.n) * a.d, d: a.d * b.d };
}

// 递归下降，要求消费全部字符。遇到变量、未知单位、异常深度等即放弃判定。
function evaluate(source: string): Fraction | null {
  let pos = 0;
  function consume(pattern: RegExp) {
    const token = source.slice(pos).trimStart().match(pattern)?.[0];
    if (token) pos = source.length - source.slice(pos).trimStart().length + token.length;
    return token;
  }
  function factor(depth: number): Fraction | null {
    if (depth > 24) return null;
    const sign = consume(/^[+-]/);
    let value: Fraction;
    if (consume(/^\(/)) {
      const nested = sum(depth + 1);
      if (!nested || !consume(/^\)/)) return null;
      value = nested;
    } else {
      const raw = consume(literal);
      if (!raw) return null;
      value = numberOf(raw);
    }
    return sign === '-' ? { ...value, n: -value.n } : value;
  }
  function product(depth: number): Fraction | null {
    let value = factor(depth);
    let op;
    while (value && (op = consume(/^[*/]/))) {
      const rhs = factor(depth);
      if (!rhs) return null;
      value = operate(value, op, rhs);
    }
    return value;
  }
  function sum(depth: number): Fraction | null {
    let value = product(depth);
    let op;
    while (value && (op = consume(/^[+-]/))) {
      const rhs = product(depth);
      if (!rhs) return null;
      value = operate(value, op, rhs);
    }
    return value;
  }
  const result = sum(0);
  return source.slice(pos).trim() ? null : result;
}

const abs = (n: bigint) => n < 0n ? -n : n;
function display({ n, d }: Fraction, percent: boolean) {
  if (!d) return '未定义';
  const scaled = abs(n) * (percent ? 100n : 1n);
  const divisor = abs(d);
  const parts = ((scaled * 1000000n + divisor / 2n) / divisor).toString().padStart(7, '0');
  const fraction = parts.slice(-6).replace(/0+$/, '');
  return ((n < 0n) !== (d < 0n) ? '-' : '') + parts.slice(0, -6) +
    (fraction ? '.' + fraction : '') + (percent ? '%' : '');
}

function equation(clause: string): ArithmeticResult | null {
  const [lhs, ...outputs] = clause
    .replace(/^[\p{Script=Han}\s]+/u, '')
    .replace(/(\d)\s*(?:条|人|元|件|个|次|份|天|小时|分钟|秒|本|项|分|千克|米)(?=\s*[-+*/)=]|$|\s+$)/g, '$1')
    .split('=').map(part => part.trim());
  if (!lhs || !outputs.length || !(/[\d)%]\s*[-+*/]/.test(lhs) || clause.includes('%'))) return null;
  const expected = evaluate(lhs);
  if (!expected) return null;
  let mistake: ArithmeticResult | null = null;
  for (const output of outputs) {
    const unsigned = output.replace(/^[+-]/, '');
    if (!unsigned || unsigned.match(literal)?.[0] !== unsigned) return null;
    const actual = numberOf(output);
    // 中间结果和最终值都与未舍入的原式比较，不把中间舍入误差传下去。
    const diff = abs(expected.n * actual.d - actual.n * expected.d);
    if (!expected.d || diff * 2n > abs(expected.d)) {
      mistake ??= { ok: false, expected: display(expected, output.endsWith('%')) };
    }
  }
  return mistake ?? { ok: true };
}

export function checkArithmetic(text: string): ArithmeticResult | null {
  if (text.length > 2048 || !/[=＝]/.test(text)) return null;
  const clauses = text.replace(/[０-９（）％＋－＊／＝．]/g, ch => ch.normalize('NFKC'))
    .replace(/−/g, '-').replace(/×/g, '*').replace(/÷/g, '/')
    .replace(/\.$/, '').split(/[。；，！？：;!?:\n]|,\s+/);
  let result: ArithmeticResult | null = null;
  for (const part of clauses) {
    if (!part.includes('=')) continue;
    if (part.length > 512) return null;
    const current = equation(part);
    if (!current) return null;
    if (!result || !current.ok) result = current;
  }
  return result;
}
