// 文档解析与切块：全部在 Web Worker 内执行，保持主线程输入与滚动流畅
import JSZip from 'jszip';
import { parseCsv } from '../lib/calc.ts';
import { extractTermsLoose } from '../lib/terms.ts';
import type { DocType, ReaderBlockLoc } from '../lib/types';
import { protectMath } from '../lib/mathText.ts';

import { assembleDoc, parseMarkdown, type RawSection } from '../lib/markdownPipeline.ts';
import type { IngestResult } from './protocol.ts';

export type { IngestResult } from './protocol.ts';

function decodeXml(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    if (e.startsWith('#x') || e.startsWith('#X')) {
      const code = parseInt(e.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    }
    if (e.startsWith('#')) {
      const code = parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    }
    return '';
  });
}

function finalizeSections(sections: RawSection[]): RawSection[] {
  for (const s of sections) {
    const fromBody = extractTermsLoose(s.paragraphs.join('\n'));
    s.terms = [...new Set([...s.terms, ...fromBody])];
  }
  return sections.filter((s) => s.heading || s.paragraphs.length > 0);
}

function parsePlainText(raw: string): RawSection[] {
  const { masked, restore } = protectMath(raw.replace(/\r\n?/g, '\n'));
  const lines = masked.split('\n');
  const sections: RawSection[] = [];
  let current: RawSection = { heading: '', paragraphs: [], terms: [] };
  let buffer: string[] = [];
  let prevBlank = true;

  const flush = () => {
    if (buffer.length === 0) return;
    const text = buffer.join('\n').trim();
    buffer = [];
    if (text) current.paragraphs.push(restore(text));
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      flush();
      prevBlank = true;
      continue;
    }
    const nextLine = (lines[i + 1] ?? '').trim();
    const numbered = /^[一二三四五六七八九十百零〇两]+、\s*\S/.test(line);
    const isHeading = numbered
      ? Array.from(line).length <= 40 && restore(line) === line && !/[。，；,.;]$/.test(line)
      : line.length <= 24 && restore(line) === line && !/[。！？；：:，,.!?;]/.test(line) && prevBlank && nextLine === '';
    if (isHeading) {
      flush();
      if (current.heading || current.paragraphs.length > 0) sections.push(current);
      current = { heading: line, paragraphs: [], terms: [] };
      prevBlank = true;
      continue;
    }
    buffer.push(line);
    prevBlank = false;
  }
  flush();
  if (current.heading || current.paragraphs.length > 0) sections.push(current);
  return finalizeSections(sections);
}

function parseCsvDoc(raw: string): RawSection[] {
  const { headers, rows } = parseCsv(raw);
  if (headers.length === 0) return [];
  const lines: string[] = [headers.join(' ｜ ')];
  for (const row of rows) {
    lines.push(headers.map((h, i) => `${h} ${row[i] ?? ''}`).join(' · '));
  }
  return [{ heading: '', paragraphs: lines, terms: [], tableHeaders: [...headers] }];
}

async function parsePdf(data: ArrayBuffer): Promise<RawSection[]> {
  const pdfjs = await import('pdfjs-dist');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(data),
    isEvalSupported: false,
    useWorkerFetch: false,
  }).promise;
  const paragraphs: string[] = [];
  const locs: (ReaderBlockLoc | undefined)[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const viewport = page.getViewport({ scale: 1 });
    const view = Array.isArray(page.view) && page.view.length >= 4 ? page.view : [0, 0, viewport.width, viewport.height];
    const content = await page.getTextContent();
    let pageText = '';
    for (const item of content.items) {
      if ('str' in item) {
        pageText += item.str;
        if (item.hasEOL) pageText += '\n';
      }
    }
    const trimmed = pageText.trim();
    if (!trimmed) continue;
    const pageWidth = Math.round(viewport.width * 100) / 100;
    const pageHeight = Math.round(viewport.height * 100) / 100;
    const pageBox = {
      pageNo: i,
      x: view[0],
      y: view[1],
      width: pageWidth,
      height: pageHeight,
    };
    for (const para of trimmed.split(/\n{2,}/)) {
      const text = para.trim();
      if (!text) continue;
      paragraphs.push(text);
      locs.push({ kind: 'pdf', pageNo: i, pageWidth, pageHeight, pageBox });
    }
  }
  await doc.destroy();
  return finalizeSections([{ heading: '', paragraphs, terms: [], locs }]);
}

async function parseDocx(data: ArrayBuffer): Promise<RawSection[]> {
  const zip = await JSZip.loadAsync(data);
  const file = zip.file('word/document.xml');
  if (!file) throw new Error('未在文档中找到正文内容');
  const xml = await file.async('string');
  const sections: RawSection[] = [{ heading: '', paragraphs: [], terms: [] }];
  let current = sections[0];
  for (const m of xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)) {
    const p = m[0];
    const style = p.match(/<w:pStyle[^>]*w:val="([^"]+)"/)?.[1] ?? '';
    let text = '';
    for (const t of p.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)) text += decodeXml(t[1]);
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (/^(Heading|标题)\d/i.test(style) || /^Title$/i.test(style)) {
      current = { heading: text, paragraphs: [], terms: [] };
      sections.push(current);
    } else {
      current.paragraphs.push(text);
    }
  }
  return finalizeSections(sections);
}

async function parsePptx(data: ArrayBuffer): Promise<RawSection[]> {
  const zip = await JSZip.loadAsync(data);
  const keys = Object.keys(zip.files)
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/)?.[1] ?? 0);
      const nb = Number(b.match(/slide(\d+)\.xml/)?.[1] ?? 0);
      return na - nb;
    });
  const sections: RawSection[] = [];
  let pageNo = 0;
  for (const key of keys) {
    pageNo++;
    const xml = await zip.files[key].async('string');
    const paragraphs: string[] = [];
    for (const m of xml.matchAll(/<a:p[ >][\s\S]*?<\/a:p>/g)) {
      let text = '';
      for (const t of m[0].matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g)) text += decodeXml(t[1]);
      text = text.replace(/\s+/g, ' ').trim();
      if (text) paragraphs.push(text);
    }
    if (paragraphs.length === 0) continue;
    let heading = `第 ${pageNo} 页`;
    if (paragraphs[0].length <= 40) heading = paragraphs.shift() as string;
    sections.push({ heading, paragraphs, terms: [] });
  }
  return finalizeSections(sections);
}

export async function ingestDocument(
  docId: string,
  docTitle: string,
  docType: DocType,
  data: string | ArrayBuffer,
): Promise<IngestResult> {
  let sections: RawSection[];
  switch (docType) {
    case 'md':
      return parseMarkdown(String(data), docId, docTitle);
    case 'txt':
      sections = parsePlainText(String(data));
      break;
    case 'csv':
      sections = parseCsvDoc(String(data));
      break;
    case 'pdf':
      sections = await parsePdf(data as ArrayBuffer);
      break;
    case 'docx':
      sections = await parseDocx(data as ArrayBuffer);
      break;
    case 'pptx':
      sections = await parsePptx(data as ArrayBuffer);
      break;
    default:
      throw new Error('不支持的文件类型');
  }
  if (sections.length === 0) throw new Error('未能从文件中解析出文字内容');
  const parsed = assembleDoc(docId, docTitle, sections);
  return docType === 'txt' ? { ...parsed, rawText: String(data), pipeline: 2 } : parsed;
}
