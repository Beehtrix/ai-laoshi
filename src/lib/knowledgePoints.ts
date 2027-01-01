export type PointKind = 'define' | 'formula' | 'row' | 'card' | 'step' | 'gist';
export interface Point { quote: string; id: string; kind: PointKind; title: string; text: string; chunkId: string; start: number; end: number }
export interface MapNode { id: string; kind: 'doc' | 'section' | 'point' | 'more'; label: string; docId: string; chunkId?: string; point?: Point; children: MapNode[] }
type ChunkLike = { id: string; docId: string; order: number; heading: string; text: string; start: number; level?: number; path?: string[] };

const short = (s: string, n = 18) => (Array.from(s).length > n ? Array.from(s).slice(0, n).join('') + '…' : s);

export function pointsOf(chunk: ChunkLike): Point[] {
  const out: Point[] = [], seen = new Set<string>();
  const push = (kind: PointKind, title: string, text: string, at: number, len: number) => {
    const quote = chunk.text.slice(at, at + len);
    const key = at + ':' + quote;
    if (!text.trim() || seen.has(key)) return;
    seen.add(key);
    out.push({ quote, id: `${chunk.id}:p${out.length}`, kind, title: title.trim(), text: text.trim(), chunkId: chunk.id, start: chunk.start + at, end: chunk.start + at + len });
  };
  const steps = /步骤|顺序|流程/.test(chunk.heading);
  let header: string[] | null = null, at = 0, inMath = false, mathAt = 0, math = '', stepNo = 0;
  for (const raw of chunk.text.split('\n')) {
    const line = raw.trim(), pos = at + raw.indexOf(line); at += raw.length + 1;
    if (!line) { header = null; continue; }
    if (inMath || line.startsWith('$$')) { // 块级公式，可跨行
      if (!inMath) { inMath = true; mathAt = pos; math = ''; }
      math += (math ? '\n' : '') + line;
      if ((math.match(/\$\$/g) ?? []).length >= 2) { push('formula', '公式', math, mathAt, pos + line.length - mathAt); inMath = false; }
      continue;
    }
    if (line.includes(' ｜ ')) {
      const cells = line.split(' ｜ ');
      if (!header) { header = cells; continue; }
      if (cells[0] && !/^…+$/.test(cells[0])) push('row', cells[0], cells.slice(1).map((v, i) => (header![i + 1] ? header![i + 1] + '：' : '') + v).join('；'), pos, line.length);
      continue;
    }
    header = null;
    const card = line.match(/^(.+?)\s+::\s+(.+)$/);
    if (card) { push('card', card[1], card[2], pos, line.length); continue; }
    if (/^\$[^$]+\$$/.test(line)) { push('formula','公式',line,pos,line.length); continue; }
    if (steps || /^\d+[.、]\s*/.test(line)) { push('step', `第 ${++stepNo} 步`, line, pos, line.length); continue; }
    for (const m of line.matchAll(/[^。！？；]+[。！？；]?/g)) {
      const s = m[0].trim(); if (!s) continue;
      const p = pos + m.index! + m[0].indexOf(s);
      const def = s.match(/^([^：:，,。（(]{2,14})[：:]\s*(.+)$/) ?? s.match(/^([^，,：:。（(]{2,14}?)(?:[（(][^）)]*[）)])?(?:是指|指的是|是|等于|包括|衡量|表现为)(.{4,})$/);
      const named = def && !/^(?:它|这|那|因为|所以|如果|其中|但|而|就|也|不|只|都|理论|二手房本身)/.test(def[1]);
      push(named ? 'define' : 'gist', named ? def![1] : short(s), s, p, s.length);
    }
  }
  if (inMath) push('formula','公式',math,mathAt,chunk.text.length-mathAt);
  if (!out.length && chunk.text.trim()) {
    const text = chunk.text.trim();
    push('gist', short(text), text, chunk.text.indexOf(text), text.length);
  }
  return out;
}

/** 每节默认最多露出几条；其余收进“还有 N 条”。 */
export const POINTS_PER_SECTION = 8;
const RANK: Record<PointKind, number> = { define: 0, formula: 1, row: 2, card: 3, step: 4, gist: 5 };

/** 同名归位、限量。按重要性挑选，按原文顺序显示。 */
function tidy(node: MapNode, showAll: Set<string>) {
  const sections = node.children.filter(c => c.kind === 'section');
  let points = node.children.filter(c => c.kind === 'point');
  // 表格行与下级小节同名（“收入法”与“方法二：收入法”）时归入该小节，不并排出现两次
  points = points.filter(p => {
    const home = p.point!.kind === 'row' && p.label.length > 1 && sections.find(s => s.label.endsWith(p.label));
    if (home) home.children.push(p);
    return !home;
  });
  points.sort((a,b) => a.point!.start - b.point!.start);
  const hidden = points.length - POINTS_PER_SECTION;
  if (hidden > 0 && !showAll.has(node.id)) {
    const keep = new Set(points.map((p, i) => ({ p, i })).sort((a, b) => RANK[a.p.point!.kind] - RANK[b.p.point!.kind] || a.i - b.i).slice(0, POINTS_PER_SECTION).map(x => x.p));
    points = points.filter(p => keep.has(p));
    points.push({ id: 'more:' + node.id, kind: 'more', label: `还有 ${hidden} 条`, docId: node.docId, children: [] });
  }
  node.children = [...points, ...sections];
  sections.forEach(s => tidy(s, showAll));
}

/** 按真实标题层级成树：资料 → 章节 → 小节 → 知识点。showAll 是点过“还有 N 条”的节点 id。 */
export function buildMap(docs: { id: string; title: string }[], chunks: ChunkLike[], showAll = new Set<string>()): MapNode[] {
  return docs.map(doc => {
    const root: MapNode = { id: 'doc:' + doc.id, kind: 'doc', label: doc.title, docId: doc.id, children: [] };
    const byPath = new Map<string, MapNode>([['', root]]);
    for (const c of chunks.filter(c => c.docId === doc.id).sort((a, b) => a.order - b.order)) {
      const heads = c.heading && c.heading !== doc.title ? [...(c.path ?? []), c.heading] : [];
      let parent = root, key = '';
      heads.forEach((h, i) => {
        key += '\u0000' + h;
        let node = byPath.get(key);
        if (!node) { node = { id: `sec:${doc.id}:${heads.slice(0, i + 1).join('/')}`, kind: 'section', label: h, docId: doc.id, chunkId: c.id, children: [] }; byPath.set(key, node); parent.children.push(node); }
        parent = node;
      });
      for (const p of pointsOf(c)) parent.children.push({ id: p.id, kind: 'point', label: p.title, docId: doc.id, chunkId: c.id, point: p, children: [] });
    }
    // 只有一个总标题时并入资料名，少一层无意义的点击
    while (root.children.length === 1 && root.children[0].kind === 'section') root.children = root.children[0].children;
    tidy(root, showAll);
    return root;
  });
}

export interface Placed { node: MapNode; depth: number; x: number; y: number; w: number; h: number; parent?: string; open: boolean }
/** 左到右展开。size 返回每个节点的宽高；打开的知识点更高，其余自动让位。 */
export function layoutMap(roots: MapNode[], open: Set<string>, size: (n: MapNode, open: boolean) => { w: number; h: number }, gapX = 56, gapY = 10): Placed[] {
  const out: Placed[] = []; let cursor = 0;
  const walk = (node: MapNode, depth: number, x: number, parent?: string): Placed => {
    const isOpen = open.has(node.id), { w, h } = size(node, isOpen);
    const me: Placed = { node, depth, x, y: 0, w, h, parent, open: isOpen }; out.push(me);
    if (isOpen && node.children.length) {
      const top = cursor, kids = node.children.map(k => walk(k, depth + 1, x + w + gapX, node.id));
      me.y = (kids[0].y + kids.at(-1)!.y + kids.at(-1)!.h) / 2 - h / 2;
      if (me.y < top) me.y = top;
      cursor = Math.max(cursor, me.y + h + gapY);
    } else { me.y = cursor; cursor += h + gapY; }
    return me;
  };
  roots.forEach(r => { walk(r, 0, 0); cursor += 18; });
  return out;
}

export function flattenMap(roots: MapNode[]): MapNode[] {
  return roots.flatMap(root => [root, ...flattenMap(root.children)]);
}

export function allPoints(roots: MapNode[]) {
  return flattenMap(roots).filter(n=>n.kind==='point');
}

export function pathTo(roots: MapNode[], id: string): MapNode[] {
  for (const root of roots) {
    if (root.id === id) return [root];
    const child = pathTo(root.children, id);
    if (child.length) return [root,...child];
  }
  return [];
}
