/** 纸面为逻辑像素。落盘只保留折线和压感，轮廓和撤销栈由画布临时持有。 */
export type InkPoint = [number, number, number];
type XY = [number, number];
export type InkStroke = {
  id: string;
  c: 'ink' | 'accent' | 'hl';
  size: 2 | 4 | 12;
  pts: number[];
};
export interface InkDocV1 {
  v: 1;
  w: 720;
  h: number;
  strokes: InkStroke[];
}
export type InkRow = { key: string; value: InkDocV1 };
export type Bounds = { left: number; top: number; right: number; bottom: number };
export const INK_WIDTH = 720;
export const INK_PAGE_HEIGHT = 960;
export const INK_STEP_HEIGHT = 480;
export const INK_MAX_HEIGHT = 11520;
export const INK_WARN_HEIGHT = 10560;
export const INK_SIMPLIFY_TOLERANCE = .30;
export const blankInk = (): InkDocV1 => ({ v: 1, w: INK_WIDTH, h: INK_PAGE_HEIGHT, strokes: [] });

export function strokeSizeFor(tool: InkStroke['c'] | 'eraser', paperWidth: number): 2 | 4 | 12 {
  if (tool === 'hl') return 12;
  return paperWidth >= 800 ? 2 : 4;
}

const strokeBottomCache = new WeakMap<InkStroke, number>();
export function inkContentBottom(doc: Pick<InkDocV1, 'strokes'>): number {
  let maxBottom = 0;
  for (const stroke of doc.strokes) {
    let bottom = strokeBottomCache.get(stroke);
    if (bottom === undefined) {
      const pts = decodePoints(stroke.pts);
      bottom = pts.length ? boundsOf(pts).bottom + stroke.size / 2 : 0;
      strokeBottomCache.set(stroke, bottom);
    }
    if (bottom > maxBottom) maxBottom = bottom;
  }
  return Math.min(INK_MAX_HEIGHT, maxBottom);
}

/** 仅根据实际笔迹最低点按 480 向上取整（且不缩小已有高度、封顶 11520），空白尾页不写入保存高度。 */
export function savedInkHeight(existingH: number, maxBottom: number): number {
  const needed = maxBottom > 0 ? Math.ceil(maxBottom / INK_STEP_HEIGHT) * INK_STEP_HEIGHT : INK_PAGE_HEIGHT;
  return Math.min(INK_MAX_HEIGHT, Math.max(INK_PAGE_HEIGHT, existingH, needed));
}

/** 计算当前打开会话的显示高度：笔迹最低点下方恒留一整屏空白纸面，本次打开只增不减，封顶 11520。 */
export function displayInkHeight(doc: InkDocV1, screenLogicalH: number, prevDisplayH = 0): number {
  const bottom = inkContentBottom(doc);
  const pageH = Math.max(360, Math.ceil(screenLogicalH > 0 ? screenLogicalH : INK_PAGE_HEIGHT));
  const needed = bottom > 0 ? Math.ceil(bottom + pageH) : Math.max(doc.h, pageH);
  return Math.min(INK_MAX_HEIGHT, Math.max(INK_PAGE_HEIGHT, doc.h, prevDisplayH, needed));
}

type PaperRect = Pick<DOMRect, 'left' | 'top' | 'width'>;
function addSample(points: InkPoint[], event: PointerEvent, rect: PaperRect, height: number) {
  // 无效的合并样本只丢这一个点，不能让 NaN 或越界压感在提笔时拖累整页校验。
  if (!(rect.width > 0) || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
  const ratio = 720 / rect.width;
  const x = Math.min(720, Math.max(0, (event.clientX - rect.left) * ratio));
  const y = Math.min(height, Math.max(0, (event.clientY - rect.top) * ratio));
  const prev = points.at(-1);
  if (prev && (prev[0] - x) ** 2 + (prev[1] - y) ** 2 < .25) return;
  // 部分笔在合并采样或抬笔时丢失压力。只沿用本笔上一采样的有效值。
  let p = .5;
  if (event.pointerType === 'pen') {
    p = Number.isFinite(event.pressure) && event.pressure > 0
      ? Math.min(1, event.pressure) : prev?.[2] ?? .5;
  }
  points.push([x, y, p]);
}
export function collectSamples(points: InkPoint[], e: PointerEvent, rect: PaperRect, height: number) {
  // 旧 WebKit 没有合并接口，部分内核支持该方法但会返回空序列。
  if (typeof e.getCoalescedEvents === 'function') {
    try {
      for (const ev of e.getCoalescedEvents()) addSample(points, ev, rect, height);
    } catch { /* 部分 WebView 暴露了接口但调用会抛错，继续取当前事件。 */ }
  }
  addSample(points, e, rect, height);
}

function segmentDistance2(p: XY | InkPoint, a: InkPoint, b: InkPoint) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const t = Math.min(1, Math.max(0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
  return (p[0] - a[0] - dx * t) ** 2 + (p[1] - a[1] - dy * t) ** 2;
}

/** 非递归 Ramer–Douglas–Peucker。直线上的明显压感变化也应保留。 */
function simplify(points: InkPoint[], tolerance: number) {
  if (points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  const last = points.length - 1;
  keep[0] = keep[last] = 1;
  const stack = [0, last];
  while (stack.length) {
    const end = stack.pop()!, start = stack.pop()!;
    const a = points[start], b = points[end];
    let best = tolerance ** 2, split = -1;
    for (let i = start + 1; i < end; i++) {
      const pressure = a[2] + (b[2] - a[2]) * (i - start) / (end - start);
      const error = Math.max(segmentDistance2(points[i], a, b), ((points[i][2] - pressure) * 5) ** 2);
      if (error > best) { best = error; split = i; }
    }
    if (split >= 0) {
      keep[split] = 1;
      stack.push(start, split, split, end);
    }
  }
  return points.filter((_, i) => keep[i]);
}

export function encodePoints(samples: InkPoint[], tolerance = INK_SIMPLIFY_TOLERANCE): number[] {
  const pts: number[] = [];
  let x = 0, y = 0, p = 0;
  for (const [u, v, pressure] of simplify(samples, tolerance)) {
    const nx = Math.round(u * 10), ny = Math.round(v * 10), np = Math.round(pressure * 100);
    pts.push(nx - x, ny - y, np - p);
    x = nx; y = ny; p = np;
  }
  return pts;
}

export function decodePoints(pts: number[]): InkPoint[] {
  const samples: InkPoint[] = [];
  let x = 0, y = 0, p = 0;
  for (let i = 0; i < pts.length; i += 3) {
    x += pts[i]; y += pts[i + 1]; p += pts[i + 2];
    samples.push([x / 10, y / 10, p / 100]);
  }
  return samples;
}

export function boundsOf(points: number[][]): Bounds {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const [x, y] of points) {
    left = Math.min(left, x); right = Math.max(right, x);
    top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  return { left, top, right, bottom };
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** 与 InkPad Canvas Path2D 一致的闭合二次贝塞尔轮廓路径，用于无损矢量 SVG 导出。 */
export function polygonToSvgPath(polygon: number[][]): string {
  if (!polygon.length) return '';
  if (polygon.length === 1) {
    const [x, y] = polygon[0];
    return `M ${round1(x)} ${round1(y)} Z`;
  }
  const parts: string[] = [`M ${round1(polygon[0][0])} ${round1(polygon[0][1])}`];
  for (let i = 0; i < polygon.length; i++) {
    const [x, y] = polygon[i];
    const next = polygon[(i + 1) % polygon.length];
    parts.push(`Q ${round1(x)} ${round1(y)} ${round1((x + next[0]) / 2)} ${round1((y + next[1]) / 2)}`);
  }
  parts.push('Z');
  return parts.join(' ');
}

/** 无轮廓渲染器时的矢量折线兜底路径（单点保留微小位移以便 round linecap 可见）。 */
export function polylineSvgPath(pts: number[]): string {
  const samples = decodePoints(pts);
  if (!samples.length) return '';
  const [x0, y0] = samples[0];
  if (samples.length === 1) {
    return `M ${round1(x0)} ${round1(y0)} L ${round1(x0 + 0.1)} ${round1(y0)}`;
  }
  const parts: string[] = [`M ${round1(x0)} ${round1(y0)}`];
  for (let i = 1; i < samples.length; i++) {
    parts.push(`L ${round1(samples[i][0])} ${round1(samples[i][1])}`);
  }
  return parts.join(' ');
}

const hitCache = new WeakMap<InkStroke, { line: InkPoint[]; box: Bounds }>();
export function eraseAt(doc: InkDocV1, point: XY, radius: number): InkDocV1 {
  const [x, y] = point;
  const strokes = doc.strokes.filter(stroke => {
    let entry = hitCache.get(stroke);
    if (!entry) {
      const line = decodePoints(stroke.pts);
      hitCache.set(stroke, entry = { line, box: boundsOf(line) });
    }
    const { line, box } = entry, r = radius + stroke.size / 2;
    if (x < box.left - r || y < box.top - r || x > box.right + r || y > box.bottom + r) return true;
    return !line.some((end, i) => segmentDistance2(point, line[i - 1] ?? end, end) <= r * r);
  });
  return strokes.length === doc.strokes.length ? doc : { ...doc, strokes };
}

export type InkHistory = { past: InkDocV1[]; present: InkDocV1; future: InkDocV1[] };
export function editInk(h: InkHistory, next: InkDocV1): InkHistory {
  return next === h.present ? h : { past: [...h.past.slice(-49), h.present], present: next, future: [] };
}
export function undoInk(h: InkHistory): InkHistory {
  const prev = h.past.at(-1);
  return prev ? { past: h.past.slice(0, -1), present: prev, future: [h.present, ...h.future] } : h;
}
export function redoInk(h: InkHistory): InkHistory {
  const next = h.future[0];
  return next ? { past: [...h.past, h.present], present: next, future: h.future.slice(1) } : h;
}

/** 以实际墨迹轮廓居中，四边至少留 24 个输出像素。取整之后再补短边，避免越过 2.8。 */
export function exportFrame({ left, top, right, bottom }: Bounds, wide=false) {
  const w = right - left, h = bottom - top;
  if (wide) {
    // 随题查稿固定 14:5。用整数倍补白，不拉伸字形；长纸按高度等比缩小。
    const units = Math.min(Math.floor(4096 / 14), Math.ceil(Math.max((w*2+48)/14, (h*2+48)/5)));
    const width = units*14, height = units*5;
    const scale = Math.min(2, (width-48)/Math.max(1,w), (height-48)/Math.max(1,h));
    return {width,height,scale,x:(width-(left+right)*scale)/2,y:(height-(top+bottom)*scale)/2};
  }
  const scale = Math.min(2, (4096 - 48) / Math.max(1, w, h));
  const minW = Math.ceil(w * scale) + 48, minH = Math.ceil(h * scale) + 48;
  const width = Math.max(minW, Math.ceil(minH * 5 / 14));
  const height = Math.max(minH, Math.ceil(minW * 5 / 14));
  return { width, height, scale, x: (width - (right + left) * scale) / 2, y: (height - (bottom + top) * scale) / 2 };
}

/** 选区只在输出画布裁切，跨过边界的原始笔画仍完整保存在学习本。 */
export function drawExport(ctx: CanvasRenderingContext2D, shapes: { path: Path2D; box: Bounds }[], clip?: Bounds, wide=false) {
  const area: Bounds = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  const visible = shapes.filter(({ box }) => {
    if (clip && (box.right <= clip.left || box.left >= clip.right || box.bottom <= clip.top || box.top >= clip.bottom)) return false;
    area.left = Math.min(area.left, box.left); area.right = Math.max(area.right, box.right);
    area.top = Math.min(area.top, box.top); area.bottom = Math.max(area.bottom, box.bottom);
    return true;
  });
  if (!visible.length) return false;
  if (clip) {
    area.left = Math.max(area.left, clip.left); area.right = Math.min(area.right, clip.right);
    area.top = Math.max(area.top, clip.top); area.bottom = Math.min(area.bottom, clip.bottom);
  }
  const { width, height, x, y, scale } = exportFrame(area,wide);
  ctx.canvas.width = width; ctx.canvas.height = height;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.setTransform(scale, 0, 0, scale, x, y);
  if (clip) {
    ctx.beginPath();
    ctx.rect(clip.left, clip.top, clip.right - clip.left, clip.bottom - clip.top);
    ctx.clip();
  }
  ctx.fillStyle = '#111111';
  for (const { path } of visible) ctx.fill(path);
  return true;
}
