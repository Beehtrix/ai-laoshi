import { extractTermsLoose } from './terms.ts';
import { mathSpans } from './mathText.ts';
import type { Chunk, ReaderBlock, ReaderBlockLoc, ReaderCell, TextImportFields } from './types.ts';
import type { IngestResult } from '../worker/protocol.ts';

const MAX_CHUNK = 460;
export interface RawSection {
  heading: string;
  paragraphs: string[];
  terms: string[];
  locs?: (ReaderBlockLoc | undefined)[];
  tableHeaders?: string[];
  level?: number;
  path?: string[];
  format?: Map<number, { code?: boolean; grid?: string[][] }>;
}

// 正文和检索切块都基于清洗后的 readerText，绝不拿原文件下标去标注阅读器。
function tableOf(grid: string[][], start: number): NonNullable<ReaderBlock['table']> {
  let cursor = start;
  const [headers, ...rows] = grid.map(row => {
    const cells = row.map((text): ReaderCell => {
      const cell = { text, start: cursor, end: cursor + text.length };
      cursor = cell.end + ' ｜ '.length;
      return cell;
    });
    cursor += 1 - ' ｜ '.length;
    return cells;
  });
  return { headers, rows };
}

function unitsOf(block: ReaderBlock) {
  if (block.table) {
    const tableHeaders = block.table.headers.map(c => c.text);
    return [block.table.headers, ...block.table.rows].map(row => ({
      start: row[0].start, end: row[row.length - 1].end, tableHeaders,
    }));
  }
  if (block.text.length <= MAX_CHUNK) return [{ start: block.start, end: block.end, tableHeaders: undefined }];
  const spans = block.code ? [] : mathSpans(block.text);
  const units = [];
  let start = 0, span = 0;
  while (start < block.text.length) {
    let end = Math.min(block.text.length, start + MAX_CHUNK);
    if (end < block.text.length) {
      const slice = block.text.slice(start, end);
      const lastBreak = Math.max(...['。', '！', '？', '；', '\n'].map(c => slice.lastIndexOf(c)));
      if (lastBreak >= 0) end = start + lastBreak + 1;
      while (span < spans.length && spans[span].end <= end) span++;
      const math = spans[span];
      if (math && math.start < end) end = math.start > start ? math.start : math.end;
      if (end > start + 1 && /[\uD800-\uDBFF]/.test(block.text[end - 1])) end--;
    }
    units.push({ start: block.start + start, end: block.start + end, tableHeaders: undefined });
    start = end;
  }
  return units;
}

export function assembleDoc(docId: string, docTitle: string, sections: RawSection[]): IngestResult {
  const blocks: ReaderBlock[] = [], chunks: Chunk[] = [];
  const groups: ReaderBlock[][] = [];
  let cursor = 0;
  function push(type: 'h' | 'p', text: string, extra: Partial<ReaderBlock> = {}) {
    if (blocks.length) cursor += 2;
    const block = { type, text, start: cursor, end: cursor + text.length, ...extra };
    cursor = block.end;
    blocks.push(block);
    return block;
  }
  for (const sec of sections) {
    if (sec.heading) push('h', sec.heading, sec.level ? { level: sec.level } : {});
    const group: ReaderBlock[] = [];
    sec.paragraphs.forEach((text, i) => {
      const fmt = sec.format?.get(i);
      if (!text.trim() && !fmt?.code) return;
      const block = push('p', text);
      if (sec.locs?.[i]) block.loc = sec.locs[i];
      if (fmt?.code) block.code = true;
      if (fmt?.grid) block.table = tableOf(fmt.grid, block.start);
      group.push(block);
    });
    groups.push(group);
  }
  const readerText = blocks.map(b => b.text).join('\n\n');
  sections.forEach((sec, i) => {
    let start = -1, end = 0, headers: string[] | undefined;
    function finish() {
      if (start < 0) return;
      const text = readerText.slice(start, end);
      const tableHeaders = headers ?? sec.tableHeaders;
      if (text.trim()) chunks.push({
        id: docId + ':c' + chunks.length, order: chunks.length, docId,
        heading: sec.heading || docTitle, start, end, text,
        terms: [...new Set([...sec.terms.filter(t => text.includes(t)), ...extractTermsLoose(text)])],
        ...(tableHeaders?.length ? { tableHeaders: [...tableHeaders] } : {}),
        ...(sec.level != null ? { level: sec.level, path: sec.path?.slice() ?? [] } : {}),
      });
      start = -1;
      headers = undefined;
    }
    for (const block of groups[i]) {
      // 表格单独成块，避免将列标题附在不属于表格的前言、结论和邻段上。
      if (block.table || block.code) finish();
      for (const unit of unitsOf(block)) {
        if (unit.end - start > MAX_CHUNK || (unit.tableHeaders && headers && unit.tableHeaders !== headers)) finish();
        if (start < 0) start = unit.start;
        end = unit.end;
        headers ??= unit.tableHeaders;
      }
      if (block.table || block.code) finish();
    }
    finish();
  });
  return { readerText, blocks, chunks };
}

function readMeta(lines: string[]) {
  if (lines[0]?.trimEnd() !== '---') return {};
  const end = lines.findIndex((line, i) => i > 0 && i < 60 && line.trim() === '---');
  if (end < 0) return {};
  const entries = lines.slice(1, end).flatMap(line => {
    const pair = line.match(/^([^:#\s][^:]*):\s*(\S.*)$/);
    return pair ? [[pair[1].trim(), pair[2].trim()]] : [];
  });
  if (!entries.length) return {};
  lines.splice(0, end + 1);
  return Object.fromEntries(entries) as Record<string, string>;
}

// 保护公式及行内代码，临时符号不能与输入撞号；替换只存在于本次解析过程中。
function shield(text: string) {
  let marker = '\uE000';
  while (text.includes(marker)) marker += '\uE000';
  const saved: string[] = [];
  const save = (token: string) => marker + (saved.push(token) - 1) + '\uE001';
  const token = new RegExp(marker + '(\\d+)\\uE001', 'g');
  const unmask = (value: string) => value.replace(token, (_, i) => saved[Number(i)]);
  const body = text.replace(/`([^`\n]+)`/g, (_, value) => save(value));
  let out = '', cursor = 0;
  for (const { start, end } of mathSpans(body)) {
    out += body.slice(cursor, start) + save(unmask(body.slice(start, end)));
    cursor = end;
  }
  return { protectedText: out + body.slice(cursor), unmask };
}

function stripInline(line: string) {
  return line.replace(/^\s*>(?![ \t]*[=+\d.−-])\s*(?:\[![\w-]+\][+-]?\s*)?/, '')
    .replace(/^\[![\w-]+\][+-]?\s*/, '')
    .replace(/^[-*+]\s+|^\d+\.\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, bold, under) => bold ?? under)
    .replace(/<\/?(?:br|p|div|span|b|i|u|em|strong|sub|sup|a|img|font|table|thead|tbody|tr|td|th)(?:\s+[a-zA-Z-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))*\s*\/?>/gi, '')
    .replace(/(?:^|\s)\^[\p{L}\d_-]+\s*$/u, '')
    .replace(/^\s*([-*_]\s*){3,}$/, '')
    .trim();
}

function cells(line: string): string[] | null {
  if (!line.includes('|')) return null;
  const value = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  const parts = value.split(/(?<!\\)\|/);
  return parts.length > 1 || line.trim().startsWith('|')
    ? parts.map(c => c.trim().replace(/\\\|/g, '|')) : null;
}

function cardsFrom(blocks: ReaderBlock[]): NonNullable<TextImportFields['cards']> {
  const cards: NonNullable<TextImportFields['cards']> = [];
  for (const block of blocks) {
    if (block.code || block.table || block.type === 'h' || !block.text.includes('::')) continue;
    const formulas = mathSpans(block.text);
    for (const line of block.text.matchAll(/[^\n]+/g)) {
      const pair = line[0].match(/^(.+?)\s+::\s+(.+)$/);
      if (!pair || !pair[1].trim() || !pair[2].trim()) continue;
      const delimiter = line.index + line[0].indexOf('::', pair[1].length);
      if (formulas.some(f => f.start <= delimiter && delimiter < f.end)) continue;
      const start = block.start + line.index;
      cards.push({ question: pair[1].trim(), answer: pair[2].trim(), start, end: start + line[0].length });
    }
  }
  return cards;
}

export function parseMarkdown(raw: string, docId = 'md', docTitle = '资料'): IngestResult {
  const lines = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const meta = readMeta(lines);
  const sections: RawSection[] = [];
  const parents: { level: number; title: string }[] = [];
  let skippedImages = 0;
  function section(heading: string, level: number) {
    while (parents.length && parents.at(-1)!.level >= level) parents.pop();
    const next: RawSection = { heading, level, path: parents.map(p => p.title), paragraphs: [], terms: [], format: new Map() };
    if (heading) parents.push({ level, title: heading });
    sections.push(next);
    return next;
  }
  let current = section('', 0);
  function paragraph(text: string, format?: { code?: boolean; grid?: string[][] }) {
    if (!text) return;
    if (format) current.format!.set(current.paragraphs.length, format);
    current.paragraphs.push(text);
  }

  function prose(lines: string[]) {
    if (!lines.length) return;
    const { protectedText, unmask } = shield(lines.join('\n'));
    const clean = (s: string) => unmask(stripInline(s));
    const links = /\[\[([^\]\n]+)\]\]/g;
    const visible = protectedText.replace(/%%[\s\S]*?%%/g, '')
      .replace(/!\[\[[^\]\n]*\]\]|!\[[^\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)/g, () => {
        skippedImages++;
        return '';
      }).split('\n').map(line => {
        if (/^\s*(?:>\s*)?导航/.test(line)) return '';
        const residue = line.replace(links, '');
        if (residue !== line && !line.trimStart().startsWith('|') &&
          residue.replace(/[\s\p{P}|←→]/gu, '').length < 2) return '';
        return line.replace(links, (_, inside: string) => {
          const [target, display] = inside.split('|');
          return display || target.split('/').at(-1)!.split('#').filter(Boolean).join(' · ');
        });
      });
    let buffer: string[] = [];
    function flush() {
      if (buffer.length) paragraph(buffer.join('\n'));
      buffer = [];
    }
    for (let i = 0; i < visible.length; i++) {
      const line = visible[i];
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        flush();
        current = section(clean(heading[2]), heading[1].length);
        continue;
      }
      if (!line.trim()) { flush(); continue; }
      const header = cells(line);
      const rule = header && cells(visible[i + 1] ?? '');
      if (header && rule?.length === header.length && rule.every(c => /^:?-{2,}:?$/.test(c))) {
        flush();
        const grid = [header.map(clean)];
        i++;
        while (i + 1 < visible.length) {
          const row = cells(visible[i + 1]);
          if (!row || row.length !== header.length) break;
          grid.push(row.map(clean));
          i++;
        }
        paragraph(grid.map(r => r.join(' ｜ ')).join('\n'), { grid });
        continue;
      }
      const content = clean(line);
      if (content) {
        if (line.includes('**')) current.terms.push(...extractTermsLoose(line));
        buffer.push(content);
      }
    }
    flush();
  }

  // 先取围栏，再对普通段做语法处理，代码中的标题和定界符不会影响外层。
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(/^ {0,3}(`{3,}|~{3,})/);
    if (!fence) continue;
    prose(lines.slice(start, i));
    const first = ++i;
    while (i < lines.length) {
      const candidate = lines[i].trim();
      if (candidate.length >= fence[1].length && candidate[0] === fence[1][0] &&
        /^(?:`+|~+)$/.test(candidate)) break;
      i++;
    }
    paragraph(lines.slice(first, i).join('\n'), { code: true });
    start = i + 1;
  }
  prose(lines.slice(start));
  const data = assembleDoc(docId, docTitle, sections);
  if (!data.readerText.trim()) throw new Error('未能从文件中解析出文字内容');
  return { ...data, pipeline: 2, rawText: raw, meta, cards: cardsFrom(data.blocks), skippedImages };
}
