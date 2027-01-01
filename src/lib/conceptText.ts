import { answerReferences } from './groundedAnswer.ts';
import { protectMath } from './mathText.ts';
import type { ConceptLesson, GlossaryEntry } from './conceptTypes.ts';

export type Fragment = { text: string; strong?: boolean; code?: boolean; entry?: GlossaryEntry };
export type ConceptCard = {
  title: Fragment[];
  lines: { bullet: boolean; parts: Fragment[] }[];
  quotes: string[];
};

// 只解释原稿实际使用的行内样式。公式、代码和引文本身不消耗术语的首次命中。
export function inlineParts(text: string, terms: readonly GlossaryEntry[] = [], seen = new Set<string>()) {
  const { masked, restore } = protectMath(text);
  const parts: Fragment[] = [];
  let strong = false;
  for (const piece of masked.split(/(\*\*|\x60[^\x60]+\x60)/g)) {
    if (!piece) continue;
    if (piece === '**') { strong = !strong; continue; }
    if (piece.startsWith('\x60') && piece.endsWith('\x60')) {
      parts.push({ text: restore(piece.slice(1, -1)), code: true, strong });
      continue;
    }
    let rest = piece;
    while (rest) {
      let next: GlossaryEntry | undefined;
      let at = rest.length;
      for (const entry of terms) {
        if (!entry.term || seen.has(entry.term)) continue;
        const pos = rest.indexOf(entry.term);
        if (pos >= 0 && (pos < at || (pos === at && entry.term.length > (next?.term.length ?? 0)))) {
          at = pos;
          next = entry;
        }
      }
      if (at) parts.push({ text: restore(rest.slice(0, at)), strong });
      if (!next) break;
      seen.add(next.term);
      parts.push({ text: next.term, entry: next, strong });
      rest = rest.slice(at + next.term.length);
    }
  }
  return parts;
}

export function conceptCards(lesson: ConceptLesson): ConceptCard[] {
  const boundary = '**学到哪一层**：' + lesson.masteryBoundary;
  const body = lesson.rewrittenText.endsWith(boundary)
    ? lesson.rewrittenText.slice(0, -boundary.length) : lesson.rewrittenText;
  const seen = new Set<string>();
  const parse = (s: string) => inlineParts(s, lesson.glossary, seen);
  return body.split(/^### /m).filter(s => s.trim()).map(section => {
    const quotes: string[] = [];
    let display = section;
    // 复用仓内的嵌套括号扫描器，如 E[X] 和 a[0..slow] 不会截断引文。
    for (const { index, quote } of answerReferences(section)) {
      if (!quote) continue;
      quotes.push(quote);
      display = display.replace('[' + index + '|' + quote + ']', '');
    }
    const [heading, ...lines] = display.trim().split(/\r?\n/);
    return {
      title: parse(heading.replace(/^\d+\.\s*/, '')),
      lines: lines.filter(line => line.trim()).map(line => ({
        bullet: line.startsWith('- '), parts: parse(line.replace(/^- /, '')),
      })),
      quotes,
    };
  });
}
