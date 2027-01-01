// 摘录写入笔记：保留已有手写正文，追加选中的原文、来源与段落位置
import type { Doc, Excerpt } from './types.ts';

type ExcerptLike = Pick<Excerpt, 'docTitle' | 'text' | 'paragraphNo'>;

export function resolveExcerptParagraphNo(excerpt: Excerpt, doc?: Doc): number | null {
  if (typeof excerpt.paragraphNo === 'number' && excerpt.paragraphNo > 0) {
    return excerpt.paragraphNo;
  }
  if (!doc) return null;
  const needle = excerpt.text.replace(/\s+/g, ' ').trim().slice(0, 24);
  if (!needle) return null;
  let paragraphNo = 0;
  for (const block of doc.blocks) {
    if (block.type !== 'p') continue;
    paragraphNo += 1;
    if (block.text.replace(/\s+/g, ' ').includes(needle)) return paragraphNo;
  }
  return null;
}

export function formatExcerptBlock(excerpt: ExcerptLike): string {
  const position =
    typeof excerpt.paragraphNo === 'number' && excerpt.paragraphNo > 0
      ? `第 ${excerpt.paragraphNo} 段`
      : '段落位置未记录';
  return `【原文摘录】《${excerpt.docTitle}》 · ${position}\n${excerpt.text}`;
}

export function appendExcerptBlock(body: string, excerpt: ExcerptLike): string {
  const block = formatExcerptBlock(excerpt);
  return body.length > 0 ? `${body}\n\n${block}` : block;
}
