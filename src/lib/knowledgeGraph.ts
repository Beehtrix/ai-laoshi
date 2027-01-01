import type { Chunk, Doc, QaTurn, AnswerClaim as VerifiedClaim } from './types.ts';

// R4-4 知识图谱：按标签实测尺寸避让的可折叠分层布局。
// 本模块为纯函数逻辑，便于 Node 测试与浏览器共用同一套几何与键盘规则。

export type GraphNodeKind = 'root' | 'doc' | 'section' | 'term';

export interface GraphNode {
  id: string;
  label: string;
  kind: GraphNodeKind;
  docId?: string;
  chunkId?: string;
  docTitle?: string;
  excerpt?: string;
}

export interface GraphEdge {
  from: string;
  to: string;
}

export interface GraphSection {
  id: string;
  heading: string;
  terms: { id: string; label: string }[];
}

export interface GraphDoc {
  id: string;
  title: string;
  sections: GraphSection[];
}

export interface GraphModel {
  nodes: GraphNode[];
  edges: GraphEdge[];
  tree: GraphDoc[];
  rootId: string;
  termCount: number;
  longTitleNodeCount: number;
}

export const GRAPH_FONT_SANS =
  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Microsoft YaHei UI", sans-serif';

export interface GraphNodeMetrics {
  fontSize: number;
  lineHeight: number;
  fontWeight: number;
  fontFamily: string;
  padX: number;
  padY: number;
  maxTextWidth: number;
  minWidth: number;
  minHeight: number;
}

// 与 CSS .g-text-root / .g-text-doc / .g-text-section / .g-text-term 保持一致。
// 不随节点数量缩小字号；长标签通过换行与实测盒宽避让。
export const GRAPH_NODE_METRICS: Record<GraphNodeKind, GraphNodeMetrics> = {
  root: {
    fontSize: 16,
    lineHeight: 24,
    fontWeight: 600,
    fontFamily: GRAPH_FONT_SANS,
    padX: 10,
    padY: 9,
    maxTextWidth: 104,
    minWidth: 104,
    minHeight: 38,
  },
  doc: {
    fontSize: 13,
    lineHeight: 19,
    fontWeight: 500,
    fontFamily: GRAPH_FONT_SANS,
    padX: 8,
    padY: 8,
    maxTextWidth: 132,
    minWidth: 112,
    minHeight: 34,
  },
  section: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: 500,
    fontFamily: GRAPH_FONT_SANS,
    padX: 8,
    padY: 7,
    maxTextWidth: 140,
    minWidth: 124,
    minHeight: 32,
  },
  term: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: 400,
    fontFamily: GRAPH_FONT_SANS,
    padX: 8,
    padY: 6,
    maxTextWidth: 96,
    minWidth: 82,
    minHeight: 30,
  },
};

export const GRAPH_LAYOUT = {
  colGap: 14,
  rowGap: 14,
  weakGutter: 22,
  padLeft: 10,
  padRight: 10,
  padTop: 8,
  padBottom: 12,
  markerSize: 16,
  markerOffset: 5,
  minWidth: 260,
  minHeight: 160,
} as const;

export const GRAPH_LEGEND_WEAK_LABEL =
  '段外标记：原句薄弱记录（原句支撑未通过、待核或回答撤回）';

export function graphFontFor(kind: GraphNodeKind): string {
  const m = GRAPH_NODE_METRICS[kind];
  return `${m.fontWeight} ${m.fontSize}px ${m.fontFamily}`;
}

export type MeasureGraphText = (text: string, font: string) => number;

function fontPixelSize(font: string): number {
  const match = font.match(/(\d+(?:\.\d+)?)px/);
  return match ? Number(match[1]) : 13;
}

function isWideGlyph(ch: string): boolean {
  return /[\u1100-\u115f\u2e80-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe10-\ufe6f\uff00-\uff60\uffe0-\uffe6]/u.test(
    ch,
  );
}

// 无 Canvas 环境（Node 测试）的确定性度量：按字号与字符宽估算，CJK 近似 1em。
export const fallbackGraphTextMeasurer: MeasureGraphText = (text, font) => {
  const size = fontPixelSize(font);
  let total = 0;
  for (const ch of Array.from(text)) {
    if (/\s/.test(ch)) total += size * 0.32;
    else if (isWideGlyph(ch)) total += size;
    else if (/[A-Z]/.test(ch)) total += size * 0.68;
    else if (/[a-z]/.test(ch)) total += size * 0.56;
    else if (/[0-9]/.test(ch)) total += size * 0.58;
    else total += size * 0.5;
  }
  return total;
};

let cachedCanvasContext: CanvasRenderingContext2D | null | undefined;

// 浏览器内用 Canvas 按真实字体测量标签；字体未就绪时仍返回可用度量。
export function createGraphTextMeasurer(): MeasureGraphText {
  if (typeof document === 'undefined') return fallbackGraphTextMeasurer;
  return (text, font) => {
    try {
      if (cachedCanvasContext === undefined) {
        const canvas = document.createElement('canvas');
        cachedCanvasContext = canvas.getContext('2d');
      }
      if (cachedCanvasContext) {
        cachedCanvasContext.font = font;
        const width = cachedCanvasContext.measureText(text).width;
        if (Number.isFinite(width) && width > 0) return width;
      }
    } catch {
      // 无法创建 Canvas 时退回确定性估算
    }
    return fallbackGraphTextMeasurer(text, font);
  };
}

export interface WrappedLabel {
  lines: string[];
  widths: number[];
  maxLineWidth: number;
}

export function wrapGraphLabel(
  label: string,
  kind: GraphNodeKind,
  measureText: MeasureGraphText = fallbackGraphTextMeasurer,
): WrappedLabel {
  const metrics = GRAPH_NODE_METRICS[kind];
  const font = graphFontFor(kind);
  const normalized = label.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim() || '未命名';
  const lines: string[] = [];
  let current = '';
  const pushCurrent = () => {
    const line = current.trim();
    if (line) lines.push(line);
    current = '';
  };
  for (const ch of Array.from(normalized)) {
    if (!current && /\s/.test(ch)) continue;
    const candidate = current + ch;
    if (current.trim() && measureText(candidate, font) > metrics.maxTextWidth) {
      pushCurrent();
      current = /\s/.test(ch) ? '' : ch;
    } else {
      current = candidate;
    }
  }
  pushCurrent();
  if (lines.length === 0) lines.push(normalized);
  const widths = lines.map((line) => measureText(line, font));
  return { lines, widths, maxLineWidth: Math.max(0, ...widths) };
}

function excerptOf(chunk: Chunk, term?: string): string {
  if (!term) return chunk.text.slice(0, 150);
  const idx = chunk.text.indexOf(term);
  if (idx < 0) return chunk.text.slice(0, 150);
  const start = Math.max(0, idx - 30);
  return chunk.text.slice(start, start + 150);
}

export function buildKnowledgeGraph(
  activeDocs: Doc[],
  activeChunks: Chunk[],
  rootLabel = '已勾选资料',
): GraphModel {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const tree: GraphDoc[] = [];
  const usedTerms = new Set<string>();
  const chunksByDoc = new Map<string, Chunk[]>();
  for (const chunk of activeChunks) {
    const list = chunksByDoc.get(chunk.docId) ?? [];
    list.push(chunk);
    chunksByDoc.set(chunk.docId, list);
  }
  let termCount = 0;

  nodes.push({ id: 'root', label: rootLabel, kind: 'root' });

  for (const doc of activeDocs) {
    const docChunks = chunksByDoc.get(doc.id) ?? [];
    const headingMap = new Map<string, Chunk[]>();
    for (const chunk of docChunks) {
      const list = headingMap.get(chunk.heading) ?? [];
      list.push(chunk);
      headingMap.set(chunk.heading, list);
    }
    const sections: { heading: string; chunks: Chunk[] }[] = [];
    for (const [heading, list] of headingMap) sections.push({ heading, chunks: list });
    if (sections.length === 0) sections.push({ heading: doc.title, chunks: [] });
    const limited = sections.slice(0, 5);

    const docNodeId = `doc:${doc.id}`;
    const firstChunk = docChunks[0];
    nodes.push({
      id: docNodeId,
      label: doc.title,
      kind: 'doc',
      docId: doc.id,
      docTitle: doc.title,
      ...(firstChunk ? { chunkId: firstChunk.id, excerpt: excerptOf(firstChunk) } : {}),
    });
    edges.push({ from: 'root', to: docNodeId });
    const gDoc: GraphDoc = { id: docNodeId, title: doc.title, sections: [] };

    for (const sec of limited) {
      const secId = `sec:${doc.id}:${sec.heading}`;
      const secTerms: { id: string; label: string; chunkId?: string }[] = [];
      for (const chunk of sec.chunks) {
        for (const t of chunk.terms) {
          if (termCount >= 12) break;
          if (usedTerms.has(t)) continue;
          if (secTerms.length >= 2) break;
          usedTerms.add(t);
          termCount += 1;
          secTerms.push({ id: `term:${t}`, label: t, chunkId: chunk.id });
        }
        if (secTerms.length >= 2) break;
        if (termCount >= 12) break;
      }

      const secChunk = sec.chunks[0];
      nodes.push({
        id: secId,
        label: sec.heading,
        kind: 'section',
        docId: doc.id,
        docTitle: doc.title,
        ...(secChunk ? { chunkId: secChunk.id, excerpt: secChunk.text.slice(0, 150) } : {}),
      });
      edges.push({ from: docNodeId, to: secId });

      for (const t of secTerms) {
        const termChunk = t.chunkId
          ? sec.chunks.find((chunk) => chunk.id === t.chunkId)
          : undefined;
        nodes.push({
          id: t.id,
          label: t.label,
          kind: 'term',
          docId: doc.id,
          docTitle: doc.title,
          ...(t.chunkId ? { chunkId: t.chunkId } : {}),
          ...(termChunk ? { excerpt: excerptOf(termChunk, t.label) } : {}),
        });
        edges.push({ from: secId, to: t.id });
      }

      gDoc.sections.push({
        id: secId,
        heading: sec.heading,
        terms: secTerms.map((t) => ({ id: t.id, label: t.label })),
      });
    }
    tree.push(gDoc);
  }

  const longTitleNodeCount = nodes.filter((n) => Array.from(n.label).length >= 12).length;
  return { nodes, edges, tree, rootId: 'root', termCount, longTitleNodeCount };
}

export interface GraphLayoutNode extends GraphNode {
  x: number;
  y: number;
  w: number;
  h: number;
  lines: string[];
  font: string;
  fontSize: number;
  lineHeight: number;
  padX: number;
  padY: number;
  baselineOffset: number;
  hasChildren: boolean;
  childCount: number;
  descendantCount: number;
  hiddenCount: number;
  collapsed: boolean;
  weakCount: number;
}

export interface GraphWeakMarker {
  nodeId: string;
  x: number;
  y: number;
  size: number;
  count: number;
}

export interface GraphLayoutResult {
  nodes: GraphLayoutNode[];
  edges: GraphEdge[];
  width: number;
  height: number;
  markers: GraphWeakMarker[];
  visibleIds: string[];
  hiddenIds: string[];
}

export interface GraphLayoutOptions {
  collapsed?: Iterable<string>;
  weakCounts?: Record<string, number>;
  measureText?: MeasureGraphText;
}

export function layoutKnowledgeGraph(
  model: GraphModel,
  options: GraphLayoutOptions = {},
): GraphLayoutResult {
  const collapsedSet = new Set(options.collapsed ?? []);
  const weakCounts = options.weakCounts ?? {};
  const measureText = options.measureText ?? fallbackGraphTextMeasurer;
  const nodeMap = new Map<string, GraphNode>();
  for (const node of model.nodes) nodeMap.set(node.id, node);

  const childrenMap = new Map<string, string[]>();
  childrenMap.set(model.rootId, model.tree.map((doc) => doc.id));
  for (const doc of model.tree) {
    childrenMap.set(
      doc.id,
      doc.sections.map((sec) => sec.id),
    );
    for (const sec of doc.sections) {
      childrenMap.set(
        sec.id,
        sec.terms.map((term) => term.id),
      );
    }
  }

  const descendantMemo = new Map<string, number>();
  const countDescendants = (id: string): number => {
    const memo = descendantMemo.get(id);
    if (memo !== undefined) return memo;
    let total = 0;
    for (const child of childrenMap.get(id) ?? []) {
      total += 1 + countDescendants(child);
    }
    descendantMemo.set(id, total);
    return total;
  };

  const visibleIds: string[] = [];
  const hiddenIds: string[] = [];
  const collectHidden = (id: string) => {
    for (const child of childrenMap.get(id) ?? []) {
      hiddenIds.push(child);
      collectHidden(child);
    }
  };
  const visit = (id: string) => {
    if (!nodeMap.has(id)) return;
    visibleIds.push(id);
    if (collapsedSet.has(id)) {
      collectHidden(id);
      return;
    }
    for (const child of childrenMap.get(id) ?? []) visit(child);
  };
  visit(model.rootId);

  interface Dim {
    node: GraphNode;
    w: number;
    h: number;
    lines: string[];
    font: string;
    fontSize: number;
    lineHeight: number;
    padX: number;
    padY: number;
    baselineOffset: number;
    hasChildren: boolean;
    childCount: number;
    descendantCount: number;
    hiddenCount: number;
    collapsed: boolean;
    weakCount: number;
    x: number;
    y: number;
  }

  const dims = new Map<string, Dim>();
  for (const id of visibleIds) {
    const node = nodeMap.get(id);
    if (!node) continue;
    const metrics = GRAPH_NODE_METRICS[node.kind];
    const wrapped = wrapGraphLabel(node.label, node.kind, measureText);
    const w = Math.max(
      metrics.minWidth,
      Math.ceil(wrapped.maxLineWidth + metrics.padX * 2 + 4),
    );
    const h = Math.max(
      metrics.minHeight,
      Math.ceil(metrics.padY * 2 + wrapped.lines.length * metrics.lineHeight),
    );
    const childCount = (childrenMap.get(id) ?? []).filter((child) => nodeMap.has(child)).length;
    const collapsed = collapsedSet.has(id);
    const descendantCount = countDescendants(id);
    dims.set(id, {
      node,
      w,
      h,
      lines: wrapped.lines,
      font: graphFontFor(node.kind),
      fontSize: metrics.fontSize,
      lineHeight: metrics.lineHeight,
      padX: metrics.padX,
      padY: metrics.padY,
      baselineOffset: Math.round(metrics.fontSize * 0.95),
      hasChildren: childCount > 0,
      childCount,
      descendantCount,
      hiddenCount: collapsed ? descendantCount : 0,
      collapsed,
      weakCount: weakCounts[id] ?? 0,
      x: 0,
      y: 0,
    });
  }

  const kinds: GraphNodeKind[] = ['root', 'doc', 'section', 'term'];
  const maxWByKind: Record<GraphNodeKind, number> = {
    root: 0,
    doc: 0,
    section: 0,
    term: 0,
  };
  for (const dim of dims.values()) {
    maxWByKind[dim.node.kind] = Math.max(maxWByKind[dim.node.kind], dim.w);
  }
  const colX: Record<GraphNodeKind, number> = { root: 0, doc: 0, section: 0, term: 0 };
  let cursorX = GRAPH_LAYOUT.padLeft;
  let hasColumn = false;
  for (const kind of kinds) {
    if (maxWByKind[kind] <= 0) continue;
    colX[kind] = cursorX;
    cursorX += maxWByKind[kind] + GRAPH_LAYOUT.weakGutter + GRAPH_LAYOUT.colGap;
    hasColumn = true;
  }
  const width = Math.max(
    GRAPH_LAYOUT.minWidth,
    hasColumn ? cursorX - GRAPH_LAYOUT.colGap + GRAPH_LAYOUT.padRight : GRAPH_LAYOUT.minWidth,
  );

  const subtreeMemo = new Map<string, number>();
  const visibleChildren = (id: string): string[] => {
    if (collapsedSet.has(id)) return [];
    return (childrenMap.get(id) ?? []).filter((child) => dims.has(child));
  };
  const subtreeHeight = (id: string): number => {
    const memo = subtreeMemo.get(id);
    if (memo !== undefined) return memo;
    const dim = dims.get(id);
    if (!dim) return 0;
    const kids = visibleChildren(id);
    let childrenTotal = 0;
    kids.forEach((kid, index) => {
      childrenTotal += subtreeHeight(kid) + (index > 0 ? GRAPH_LAYOUT.rowGap : 0);
    });
    const total = Math.max(dim.h, childrenTotal);
    subtreeMemo.set(id, total);
    return total;
  };
  const place = (id: string, top: number): number => {
    const dim = dims.get(id);
    if (!dim) return 0;
    const kids = visibleChildren(id);
    let childrenTotal = 0;
    kids.forEach((kid, index) => {
      childrenTotal += subtreeHeight(kid) + (index > 0 ? GRAPH_LAYOUT.rowGap : 0);
    });
    const blockHeight = Math.max(dim.h, childrenTotal);
    dim.x = colX[dim.node.kind];
    dim.y = top + (blockHeight - dim.h) / 2;
    let childTop = top + (blockHeight - childrenTotal) / 2;
    for (const kid of kids) {
      const kidH = subtreeHeight(kid);
      place(kid, childTop);
      childTop += kidH + GRAPH_LAYOUT.rowGap;
    }
    return blockHeight;
  };
  if (dims.has(model.rootId)) {
    place(model.rootId, GRAPH_LAYOUT.padTop);
  }
  const contentH =
    dims.size > 0
      ? Math.max(...Array.from(dims.values()).map((d) => d.y + d.h))
      : GRAPH_LAYOUT.padTop;
  const height = Math.max(
    GRAPH_LAYOUT.minHeight,
    Math.ceil(contentH + GRAPH_LAYOUT.padBottom),
  );

  const nodes: GraphLayoutNode[] = [];
  const markers: GraphWeakMarker[] = [];
  for (const id of visibleIds) {
    const dim = dims.get(id);
    if (!dim) continue;
    nodes.push({
      ...dim.node,
      x: Math.round(dim.x * 100) / 100,
      y: Math.round(dim.y * 100) / 100,
      w: dim.w,
      h: dim.h,
      lines: dim.lines,
      font: dim.font,
      fontSize: dim.fontSize,
      lineHeight: dim.lineHeight,
      padX: dim.padX,
      padY: dim.padY,
      baselineOffset: dim.baselineOffset,
      hasChildren: dim.hasChildren,
      childCount: dim.childCount,
      descendantCount: dim.descendantCount,
      hiddenCount: dim.hiddenCount,
      collapsed: dim.collapsed,
      weakCount: dim.weakCount,
    });
    if (dim.weakCount > 0) {
      markers.push({
        nodeId: id,
        x: Math.round((dim.x + dim.w + GRAPH_LAYOUT.markerOffset) * 100) / 100,
        y: Math.round((dim.y + dim.h / 2 - GRAPH_LAYOUT.markerSize / 2) * 100) / 100,
        size: GRAPH_LAYOUT.markerSize,
        count: dim.weakCount,
      });
    }
  }
  const laidIds = new Set(nodes.map((n) => n.id));
  const edges = model.edges.filter((edge) => laidIds.has(edge.from) && laidIds.has(edge.to));
  return { nodes, edges, width, height, markers, visibleIds, hiddenIds };
}

export type GraphDirection = 'up' | 'down' | 'left' | 'right';

export function findGraphNeighbor(
  nodes: Pick<GraphLayoutNode, 'id' | 'x' | 'y' | 'w' | 'h'>[],
  edges: GraphEdge[],
  currentId: string,
  direction: GraphDirection,
): string | null {
  const map = new Map(nodes.map((n) => [n.id, n]));
  const current = map.get(currentId);
  if (!current) return null;
  const children = new Map<string, string[]>();
  const parent = new Map<string, string>();
  for (const edge of edges) {
    if (!map.has(edge.from) || !map.has(edge.to)) continue;
    const list = children.get(edge.from) ?? [];
    list.push(edge.to);
    children.set(edge.from, list);
    if (!parent.has(edge.to)) parent.set(edge.to, edge.from);
  }
  const center = (n: Pick<GraphLayoutNode, 'x' | 'y' | 'w' | 'h'>) => ({
    x: n.x + n.w / 2,
    y: n.y + n.h / 2,
  });
  if (direction === 'right') {
    const kids = (children.get(currentId) ?? [])
      .map((id) => map.get(id)!)
      .sort((a, b) => a.y - b.y || a.x - b.x);
    if (kids.length > 0) return kids[0].id;
    const c = center(current);
    let best: { id: string; score: number } | null = null;
    for (const n of nodes) {
      if (n.id === currentId) continue;
      const nc = center(n);
      if (nc.x <= c.x + 1) continue;
      const score = nc.x - c.x + Math.abs(nc.y - c.y) * 2;
      if (!best || score < best.score) best = { id: n.id, score };
    }
    return best?.id ?? null;
  }
  if (direction === 'left') {
    const p = parent.get(currentId);
    if (p) return p;
    const c = center(current);
    let best: { id: string; score: number } | null = null;
    for (const n of nodes) {
      if (n.id === currentId) continue;
      const nc = center(n);
      if (nc.x >= c.x - 1) continue;
      const score = c.x - nc.x + Math.abs(nc.y - c.y) * 2;
      if (!best || score < best.score) best = { id: n.id, score };
    }
    return best?.id ?? null;
  }
  const ordered = [...nodes].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));
  const index = ordered.findIndex((n) => n.id === currentId);
  if (index < 0) return null;
  if (direction === 'down') return ordered[index + 1]?.id ?? null;
  return ordered[index - 1]?.id ?? null;
}

export interface GraphViewState {
  zoom: number;
  panX: number;
  panY: number;
}

export const GRAPH_ZOOM_MIN = 0.7;
export const GRAPH_ZOOM_MAX = 1.8;
export const GRAPH_ZOOM_STEP = 0.1;
export const GRAPH_PAN_STEP = 48;

export function clampGraphZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(GRAPH_ZOOM_MAX, Math.max(GRAPH_ZOOM_MIN, Math.round(zoom * 100) / 100));
}

export function applyGraphZoom(
  view: GraphViewState,
  nextZoom: number,
  anchor: { x: number; y: number } = { x: 0, y: 0 },
): GraphViewState {
  const zoom = clampGraphZoom(nextZoom);
  if (zoom === view.zoom) return view;
  const ratio = zoom / view.zoom;
  return {
    zoom,
    panX: anchor.x - (anchor.x - view.panX) * ratio,
    panY: anchor.y - (anchor.y - view.panY) * ratio,
  };
}

export function applyGraphPan(view: GraphViewState, dx: number, dy: number): GraphViewState {
  if (!dx && !dy) return view;
  return {
    ...view,
    panX: Math.round((view.panX + dx) * 100) / 100,
    panY: Math.round((view.panY + dy) * 100) / 100,
  };
}

export function ensureGraphNodeVisible(
  node: Pick<GraphLayoutNode, 'x' | 'y' | 'w' | 'h'>,
  view: GraphViewState,
  viewport: { width: number; height: number },
  margin = 20,
): GraphViewState {
  let panX = view.panX;
  let panY = view.panY;
  const left = view.panX + node.x * view.zoom;
  const right = view.panX + (node.x + node.w) * view.zoom;
  if (left < margin) panX += margin - left;
  else if (right > viewport.width - margin) panX -= right - (viewport.width - margin);
  if (viewport.height > 0) {
    const top = view.panY + node.y * view.zoom;
    const bottom = view.panY + (node.y + node.h) * view.zoom;
    if (top < margin) panY += margin - top;
    else if (bottom > viewport.height - margin) panY -= bottom - (viewport.height - margin);
  }
  if (panX === view.panX && panY === view.panY) return view;
  return {
    ...view,
    panX: Math.round(panX * 100) / 100,
    panY: Math.round(panY * 100) / 100,
  };
}

export function ensureGraphNodeHorizontalVisible(
  node: Pick<GraphLayoutNode, 'x' | 'w'>,
  view: GraphViewState,
  viewportWidth: number,
  margin = 20,
): GraphViewState {
  const left = view.panX + node.x * view.zoom;
  const right = view.panX + (node.x + node.w) * view.zoom;
  let panX = view.panX;
  if (left < margin) panX += margin - left;
  else if (right > viewportWidth - margin) panX -= right - (viewportWidth - margin);
  if (panX === view.panX) return view;
  return { ...view, panX: Math.round(panX * 100) / 100 };
}

// —— 原句薄弱记录与图谱节点关联 ——

export interface WeakRecord {
  id: string;
  turnId: string;
  question: string;
  createdAt: number;
  claimId: string;
  order: number;
  text: string;
  kindLabel: string;
  status: VerifiedClaim['status'];
  statusLabel: string;
  detail: string;
  docIds: string[];
  headings: string[];
  quotes: string[];
}

export interface LinkedWeakRecord extends WeakRecord {
  nodeIds: string[];
}

export interface WeakGraphLink {
  records: LinkedWeakRecord[];
  byNode: Record<string, LinkedWeakRecord[]>;
  markedNodeIds: string[];
  unmatchedIds: string[];
}

export function isWeakClaim(claim: VerifiedClaim): boolean {
  if (claim.status === 'withdrawn' || claim.status === 'conflict') return true;
  if (claim.incomplete) return true;
  const support = claim.checks.find((check) => check.key === 'support');
  if (support && support.status !== 'pass' && support.status !== 'skip') return true;
  return false;
}

export function collectWeakRecords(turns: QaTurn[]): WeakRecord[] {
  const records: WeakRecord[] = [];
  for (const turn of turns) {
    const verification = turn.verification;
    if (!verification) continue;
    for (const claim of verification.items) {
      if (!isWeakClaim(claim)) continue;
      const evidence = [...claim.evidence, ...(claim.conflictEvidence ?? [])];
      const docIds = Array.from(
        new Set([
          ...evidence.map((item) => item.docId).filter(Boolean),
          ...(evidence.length === 0 ? (turn.hits ?? []).map((hit) => hit.docId) : []),
        ]),
      );
      const headings = Array.from(
        new Set([
          ...evidence.map((item) => item.heading ?? '').filter(Boolean),
          ...(evidence.length === 0 ? (turn.hits ?? []).map((hit) => hit.heading) : []),
        ]),
      );
      const quotes = Array.from(
        new Set([
          ...evidence.map((item) => item.quote ?? '').filter(Boolean),
          ...(evidence.length === 0 ? (turn.hits ?? []).map((hit) => hit.text) : []),
        ]),
      );
      const support = claim.checks.find((check) => check.key === 'support');
      const detail =
        (support && support.status !== 'pass' && support.status !== 'skip' ? support.detail : '') ||
        claim.missing[0] ||
        claim.howToFix[0] ||
        claim.statusLabel ||
        claim.kindLabel;
      records.push({
        id: `${turn.id}:${claim.id}`,
        turnId: turn.id,
        question: turn.question,
        createdAt: turn.createdAt,
        claimId: claim.id,
        order: claim.order,
        text: claim.text,
        kindLabel: claim.kindLabel,
        status: claim.status,
        statusLabel: claim.statusLabel,
        detail,
        docIds,
        headings,
        quotes,
      });
    }
  }
  return records;
}

export function linkWeakRecordsToGraph(
  model: Pick<GraphModel, 'nodes'> | GraphNode[],
  weakRecords: WeakRecord[],
): WeakGraphLink {
  const nodes = Array.isArray(model) ? model : model.nodes;
  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const byDoc = new Map<string, GraphNode[]>();
  for (const node of nodes) {
    if (!node.docId) continue;
    const list = byDoc.get(node.docId) ?? [];
    list.push(node);
    byDoc.set(node.docId, list);
  }
  const byNode: Record<string, LinkedWeakRecord[]> = {};
  const records: LinkedWeakRecord[] = [];
  const unmatchedIds: string[] = [];
  for (const record of weakRecords) {
    const targets = new Set<string>();
    for (const docId of record.docIds) {
      const docNode = nodeMap.get(`doc:${docId}`);
      if (docNode) targets.add(docNode.id);
      const candidates = byDoc.get(docId) ?? [];
      const sections = candidates.filter((node) => node.kind === 'section');
      const terms = candidates.filter((node) => node.kind === 'term');
      let sectionMatched = false;
      for (const sec of sections) {
        const headingMatch = record.headings.some(
          (heading) => heading && sec.label === heading,
        );
        const excerpt = (sec.excerpt ?? '').replace(/\s+/g, ' ');
        const quoteMatch = record.quotes.some((quote) => {
          const needle = quote.replace(/\s+/g, ' ').slice(0, 16);
          return needle && excerpt.includes(needle);
        });
        if (headingMatch || quoteMatch) {
          targets.add(sec.id);
          sectionMatched = true;
        }
      }
      if (!sectionMatched && docNode && sections.length > 0) targets.add(sections[0].id);
      for (const term of terms) {
        const inText = record.text.includes(term.label);
        const inQuote = record.quotes.some((quote) => quote.includes(term.label));
        if (inText || inQuote) targets.add(term.id);
      }
    }
    const nodeIds = nodes.filter((node) => targets.has(node.id)).map((node) => node.id);
    const linked: LinkedWeakRecord = { ...record, nodeIds };
    records.push(linked);
    if (nodeIds.length === 0) unmatchedIds.push(linked.id);
    for (const nodeId of nodeIds) {
      byNode[nodeId] = [...(byNode[nodeId] ?? []), linked];
    }
  }
  const markedNodeIds = nodes
    .filter((node) => (byNode[node.id]?.length ?? 0) > 0)
    .map((node) => node.id);
  return { records, byNode, markedNodeIds, unmatchedIds };
}
