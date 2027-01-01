import {matchesCloze} from './cloze.ts';
import {gradeNumber,numberValue} from './numeric.ts';
// 与 learn.ts 的七种归因保持同名。旧版没有 learn.ts，不引入运行时依赖。
export type TrapKind = 'given' | 'half' | 'miss' | 'base' | 'sign' | 'power' | 'rule';
export type Conv = 'ds.kmp.1' | 'ds.kmp.0' | 'ds.asl.nonull' | 'ds.asl.null';
export type Trap = { value: string; kind: TrapKind; why: string };
export interface Slot {
  label: string;
  cloze?:boolean;
  /** 文字格可填会计科目全称及方向，沿用标准化后的精确匹配。 */
  format?: 'text';
  /** 仅此文字格可接受的其他完整写法，不对其他明细或数值格放宽。 */
  aliases?: string[];
  /** 只有题面明确允许舍入时设置。 */
  decimals?: number;
  key: string;
  traps?: Trap[];
  follow?: (prev: number[]) => number;
}
export interface SlotSpec {
  kind: 'vector' | 'seq' | 'chain';
  slots: Slot[];
  conv?: Conv;
  alt?: { conv: Conv; keys: string[] }[];
}
export type Mark = 'ok' | 'follow' | 'trap' | 'wrong' | 'empty';
export interface SlotResult {
  marks: Mark[];
  pass: boolean;
  firstBad: number;
  why?: string;
  trap?: TrapKind;
  otherConv?: Conv;
}
type Grade = (input: string, answer?: string) => boolean | null;
const labels: Record<Conv, string> = {
  'ds.kmp.1': '1 起算', 'ds.kmp.0': '0 起算',
  'ds.asl.nonull': '不计空指针', 'ds.asl.null': '计入空指针',
};
export function conventionHint(other: Conv, current?: Conv) {
  return `你按「${labels[other]}」写的，这题约定「${current ? labels[current] : '题干所示口径'}」，换一下再填。`;
}

export function splitSeq(raw: string): string[] {
  const parts = raw.normalize('NFKC').trim().split(/[\s,、;]+/u).filter(Boolean);
  return parts.length === 1 && !/\d/.test(parts[0]) ? [...parts[0]] : parts;
}

// 只在存档边界编码。不能静默截断最后一格，重开后它可能变成另一个数。
export function packSlots(raw: string[]): string | undefined {
  const text = raw.join('|');
  if (text.length <= 120 && raw.every(x => !x.includes('|'))) return text;
}
export const unpackSlots = (text: string) => text.split('|');

function numeric(raw: string, grade: Grade) {
  // 让旧判题器决定语法。Number('')、十六进制、科学计数法等不可参与顺推。
  if (grade(raw, raw) !== true) return NaN;
  const s = raw.normalize('NFKC').trim().replace(/^−/, '-');
  if (s.endsWith('%')) return Number(s.slice(0,-1)) / 100;
  const [n, d = '1'] = s.split('/');
  return Number(n) / Number(d);
}

export function gradeSlots(raw: string[], spec: SlotSpec, grade: Grade): SlotResult {
  const {slots} = spec;
  const validSize = slots.length > 0 && raw.length === slots.length && (slots.length===1&&slots[0].format==="text"||packSlots(raw) !== undefined);
  const same = (input: string, key: string, decimals?: number) => {
    const a=numberValue(input),b=numberValue(key);
    if(a&&b&&a.n*b.d!==b.n*a.d) {
      // 精确命中始终放行。兼容旧判题器时也不能把非整数粗舍入为整数或一位小数。
      if(!a.round || a.d<100n)return false;
      if(decimals!==undefined && a.d===10n**BigInt(decimals))return gradeNumber(input,key)===true;
    }
    return grade(input,key) ?? (input.normalize('NFKC').trim()===key.normalize('NFKC').trim());
  };
  const hit = (keys: string[]) => validSize && keys.length === slots.length &&
    keys.every((key, i) => !!raw[i]?.trim() && same(raw[i], key));
  if (spec.alt && !hit(slots.map(s => s.key))) {
    const alt = spec.alt.find(a => hit(a.keys));
    if (alt) return { pass: false, otherConv: alt.conv, marks: [], firstBad: -1 };
  }
  const prev: number[] = [];
  const traps: (Trap | undefined)[] = [];
  const marks = slots.map((slot, i): Mark => {
    const v = raw[i] ?? '';
    if (spec.kind === 'chain') prev[i] = numeric(v, grade);
    if (!v.trim()) return 'empty';
    if(slot.cloze && matchesCloze(v,[slot.key,...(slot.aliases??[])]))return 'ok';
    if (same(v, slot.key, slot.decimals) ||
        (slot.format === 'text' && slot.aliases?.some(alias => same(v, alias)))) return 'ok';
    // 外部排序的错误路径长度和它的两倍都在错数表里。先认顺推，避免同一原因扣两次。
    if (spec.kind === 'chain' && i && slot.follow && Number.isFinite(prev[i])) {
      const expected = slot.follow(prev.slice(0, i));
      if (Number.isFinite(expected) && same(v, String(+expected.toPrecision(12)))) return 'follow';
    }
    const trap = slot.traps?.find(t => same(v, t.value));
    if (trap) {
      traps[i] = trap;
      return 'trap';
    }
    return 'wrong';
  });
  const bad = marks.findIndex(m => m !== 'ok' && m !== 'follow');
  const firstBad = bad < 0 && !validSize ? slots.length : bad;
  const t = traps[firstBad];
  return { marks, pass: firstBad < 0, firstBad, ...(t && {why: t.why, trap: t.kind}) };
}
