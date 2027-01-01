import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyGraphPan,
  applyGraphZoom,
  buildKnowledgeGraph,
  clampGraphZoom,
  collectWeakRecords,
  ensureGraphNodeHorizontalVisible,
  ensureGraphNodeVisible,
  fallbackGraphTextMeasurer,
  findGraphNeighbor,
  GRAPH_LEGEND_WEAK_LABEL,
  GRAPH_NODE_METRICS,
  GRAPH_ZOOM_MAX,
  GRAPH_ZOOM_MIN,
  layoutKnowledgeGraph,
  linkWeakRecordsToGraph,
  wrapGraphLabel,
} from '../src/lib/knowledgeGraph.ts';

// 改前复现：按旧知识图谱的固定列宽 + 固定截断算法重放 28 份长标题资料。
// 旧实现把节点宽度写死为 100/128/144/100，并把标题截成 5/8/10/6 个字；
// 连续加入 28 份长标题文件后，节点数超过 42，长标题只能被截断，若直接排完整标签则全部溢出覆盖。
function legacyReproduce(docCount = 28) {
  const longTitles = Array.from(
    { length: docCount },
    (_, i) =>
      `2026年秋季学期高等数学第${String(i + 1).padStart(2, '0')}讲多元函数微分学与重积分综合讲义`,
  );
  const nodes = [{ kind: 'root', label: '已勾选资料', x: 12, w: 100 }];
  longTitles.forEach((title, row) => {
    nodes.push({ kind: 'doc', label: title, x: 132, w: 128, y: row * 30 });
    nodes.push({ kind: 'section', label: title, x: 278, w: 144, y: row * 30 });
  });
  // 追加到至少 42 个节点（旧实现还会挂关键词节点）
  for (let i = 0; nodes.length < 42; i++) {
    nodes.push({ kind: 'term', label: `关键词${i + 1}`, x: 440, w: 100, y: i * 30 });
  }
  const maxChars = { root: 5, doc: 8, section: 10, term: 6 };
  const fallbackCharW = { root: 16, doc: 13, section: 13, term: 13 };
  const fullWidth = (n) => [...n.label].length * fallbackCharW[n.kind];
  const contentW = (n) => n.w - 16;
  const truncated = nodes.filter((n) => [...n.label].length > maxChars[n.kind]);
  const overflowingIfFull = nodes.filter((n) => fullWidth(n) > contentW(n));
  return { nodes, truncated, overflowingIfFull, longTitles };
}

test('R4-4 改前复现：28 份长标题生成 ≥42 个节点时，旧固定框只能截断长标题，完整标签全部溢出', () => {
  const repro = legacyReproduce(28);
  assert.ok(repro.nodes.length >= 42, `节点数应至少 42，实际 ${repro.nodes.length}`);
  assert.ok(repro.truncated.length >= 28, '旧实现把长标题截成 5/8/10/6 个字，无法完整显示');
  assert.ok(repro.overflowingIfFull.length >= 28, '旧固定框宽不足以容纳实测长标题，排完整标签必然文字覆盖');
});

function buildLongTitleFixture(count = 28) {
  const docs = [];
  const chunks = [];
  for (let i = 0; i < count; i++) {
    const n = String(i + 1).padStart(2, '0');
    const title = `2026年秋季学期高等数学第${n}讲多元函数微分学与重积分综合讲义`;
    const heading = `第${n}章 多元函数微分学与重积分应用综合专题`;
    const docId = `doc-${n}`;
    docs.push({
      id: docId,
      title,
      type: 'md',
      size: 1200,
      addedAt: 1000 + i,
      source: 'user',
      readerText: `${heading}\n\n这是第${n}份长标题资料的正文，用于检查图谱标签实测宽度与避让。`,
      blocks: [],
      chunkCount: 1,
      charCount: 200,
      revisionId: `rev-${n}`,
      revisionNo: 1,
    });
    chunks.push({
      id: `chunk-${n}`,
      docId,
      order: 0,
      heading,
      text: `${heading}\n这是第${n}份长标题资料的正文，用于检查图谱标签实测宽度与避让。`,
      start: 0,
      end: 80,
      terms: [`核心概念${n}`, `综合专题${n}`],
    });
  }
  return { docs, chunks };
}

function rectsOverlap(a, b) {
  return (
    a.x < b.x + b.w - 0.01 &&
    a.x + a.w > b.x + 0.01 &&
    a.y < b.y + b.h - 0.01 &&
    a.y + a.h > b.y + 0.01
  );
}

test('R4-4 正例：28 份长标题文件 ≥42 节点按实测尺寸换行避让，无重叠且不缩小字号', () => {
  const { docs, chunks } = buildLongTitleFixture(28);
  const model = buildKnowledgeGraph(docs, chunks, '已勾选资料');
  assert.ok(model.nodes.length >= 42, `节点数应 ≥42，实际 ${model.nodes.length}`);
  assert.ok(model.longTitleNodeCount >= 30, `长标题节点应 ≥30，实际 ${model.longTitleNodeCount}`);
  assert.ok(model.tree.length === 28);

  let measureCalls = 0;
  const measured = (text, font) => {
    measureCalls += 1;
    return fallbackGraphTextMeasurer(text, font);
  };
  const layout = layoutKnowledgeGraph(model, { measureText: measured });
  assert.ok(measureCalls > model.nodes.length, '每个长标签都应实际测量后再排版');
  assert.ok(layout.width > 0 && layout.height > 0);
  assert.equal(layout.nodes.length, model.nodes.length);

  // 字号固定，不靠缩小字号塞进固定框
  assert.equal(GRAPH_NODE_METRICS.root.fontSize, 16);
  assert.equal(GRAPH_NODE_METRICS.doc.fontSize, 13);
  assert.equal(GRAPH_NODE_METRICS.section.fontSize, 13);
  assert.equal(GRAPH_NODE_METRICS.term.fontSize, 13);
  for (const node of layout.nodes) {
    assert.ok(node.fontSize >= 13, `${node.id} 字号不应小于 13px`);
    assert.ok(node.lines.length >= 1);
    assert.equal(node.lines.join('').includes('…'), false, '不得以省略号截断长标题');
    assert.equal(
      node.lines.join('').replace(/\s+/g, ''),
      node.label.replace(/\s+/g, ''),
      `${node.id} 的换行标签应完整保留长标题`,
    );
    const maxLine = Math.max(...node.lines.map((line) => measured(line, node.font)));
    assert.ok(
      maxLine <= node.w - node.padX * 2 + 0.01,
      `${node.id} 标签实测宽度 ${maxLine} 超过节点内容宽度 ${node.w - node.padX * 2}`,
    );
    assert.ok(
      node.h >= node.padY * 2 + node.lines.length * node.lineHeight - 0.01,
      `${node.id} 节点高度不足以容纳全部换行`,
    );
  }

  // 任意两个节点矩形不重叠
  for (let i = 0; i < layout.nodes.length; i++) {
    for (let j = i + 1; j < layout.nodes.length; j++) {
      const a = layout.nodes[i];
      const b = layout.nodes[j];
      assert.equal(
        rectsOverlap(a, b),
        false,
        `节点重叠：${a.id} 与 ${b.id}（${JSON.stringify([a.x, a.y, a.w, a.h])} / ${JSON.stringify([b.x, b.y, b.w, b.h])}）`,
      );
    }
  }
  // 同列相邻节点也至少留出避让间距，不贴边覆盖
  const byColumn = new Map();
  for (const node of layout.nodes) {
    const list = byColumn.get(node.x) ?? [];
    list.push(node);
    byColumn.set(node.x, list);
  }
  for (const list of byColumn.values()) {
    list.sort((a, b) => a.y - b.y);
    for (let i = 1; i < list.length; i++) {
      const gap = list[i].y - (list[i - 1].y + list[i - 1].h);
      assert.ok(gap >= 13.9, `同列节点间距不足：${list[i - 1].id} → ${list[i].id} gap=${gap}`);
    }
  }
});

test('R4-4 折叠分层：折叠隐藏下游并重排无重叠，展开恢复原节点', () => {
  const { docs, chunks } = buildLongTitleFixture(28);
  const model = buildKnowledgeGraph(docs, chunks, '已勾选资料');
  const full = layoutKnowledgeGraph(model);
  const docId = model.tree[0].id;
  const sectionId = model.tree[0].sections[0].id;
  const termIds = model.tree[0].sections[0].terms.map((term) => term.id);
  assert.ok(termIds.length > 0, '首份资料应包含关键词节点用于检查多层折叠');

  const collapsedDoc = layoutKnowledgeGraph(model, { collapsed: [docId] });
  assert.ok(collapsedDoc.visibleIds.includes(docId), '被折叠的节点本身应保留');
  assert.equal(collapsedDoc.visibleIds.includes(sectionId), false, '折叠资料应隐藏章节');
  for (const termId of termIds) {
    assert.equal(collapsedDoc.visibleIds.includes(termId), false, '折叠资料应隐藏关键词');
    assert.ok(collapsedDoc.hiddenIds.includes(termId));
  }
  assert.ok(collapsedDoc.nodes.length < full.nodes.length);
  const collapsedNode = collapsedDoc.nodes.find((node) => node.id === docId);
  assert.equal(collapsedNode.collapsed, true);
  assert.ok(collapsedNode.hiddenCount >= 1 + termIds.length);
  assert.equal(
    collapsedDoc.edges.some((edge) => edge.from === docId || edge.to === sectionId),
    false,
  );
  for (let i = 0; i < collapsedDoc.nodes.length; i++) {
    for (let j = i + 1; j < collapsedDoc.nodes.length; j++) {
      assert.equal(
        rectsOverlap(collapsedDoc.nodes[i], collapsedDoc.nodes[j]),
        false,
        `折叠后节点重叠：${collapsedDoc.nodes[i].id} / ${collapsedDoc.nodes[j].id}`,
      );
    }
  }

  const collapsedRoot = layoutKnowledgeGraph(model, { collapsed: ['root'] });
  assert.deepEqual(collapsedRoot.visibleIds, ['root']);
  assert.equal(collapsedRoot.nodes.length, 1);
  assert.equal(collapsedRoot.edges.length, 0);

  const expandedAgain = layoutKnowledgeGraph(model, { collapsed: [] });
  assert.deepEqual(
    expandedAgain.visibleIds,
    full.visibleIds,
    '展开后应恢复全部节点与顺序',
  );
});

test('R4-4 键盘方向键导航：仅可见节点之间移动，层级父子与上下顺序可预期', () => {
  const { docs, chunks } = buildLongTitleFixture(6);
  const model = buildKnowledgeGraph(docs, chunks, '已勾选资料');
  const layout = layoutKnowledgeGraph(model);
  const docId = model.tree[0].id;
  const sectionId = model.tree[0].sections[0].id;
  const firstTerm = model.tree[0].sections[0].terms[0];

  assert.equal(findGraphNeighbor(layout.nodes, layout.edges, 'root', 'right'), docId);
  assert.equal(findGraphNeighbor(layout.nodes, layout.edges, docId, 'left'), 'root');
  assert.equal(findGraphNeighbor(layout.nodes, layout.edges, docId, 'right'), sectionId);
  if (firstTerm) {
    assert.equal(findGraphNeighbor(layout.nodes, layout.edges, sectionId, 'right'), firstTerm.id);
    assert.equal(findGraphNeighbor(layout.nodes, layout.edges, firstTerm.id, 'left'), sectionId);
  }
  const ordered = [...layout.nodes].sort(
    (a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id),
  );
  assert.equal(findGraphNeighbor(layout.nodes, layout.edges, ordered[0].id, 'up'), null);
  assert.equal(findGraphNeighbor(layout.nodes, layout.edges, ordered[0].id, 'down'), ordered[1].id);
  assert.equal(
    findGraphNeighbor(layout.nodes, layout.edges, ordered.at(-1).id, 'down'),
    null,
  );
  assert.equal(findGraphNeighbor(layout.nodes, layout.edges, 'missing-node', 'down'), null);

  // 折叠后隐藏节点不再出现在方向键邻接里
  const collapsed = layoutKnowledgeGraph(model, { collapsed: [docId] });
  const hiddenChild = findGraphNeighbor(collapsed.nodes, collapsed.edges, docId, 'right');
  assert.notEqual(hiddenChild, sectionId);
  assert.equal(collapsed.nodes.some((node) => node.id === sectionId), false);
});

test('R4-4 缩放、平移与定位：范围受限、锚点不变、聚焦节点可平移到可见区', () => {
  const start = { zoom: 1, panX: 0, panY: 0 };
  const zoomed = applyGraphZoom(start, 1.5, { x: 300, y: 120 });
  assert.equal(zoomed.zoom, 1.5);
  assert.equal(start.zoom, 1, '原视图对象不得被原地修改');
  // 锚点在缩放前后保持同一屏幕位置
  const anchorBefore = start.panX + 300 * start.zoom;
  const anchorAfter = zoomed.panX + 300 * zoomed.zoom;
  assert.ok(Math.abs(anchorBefore - anchorAfter) < 0.01);
  assert.equal(clampGraphZoom(99), GRAPH_ZOOM_MAX);
  assert.equal(clampGraphZoom(0.01), GRAPH_ZOOM_MIN);
  assert.equal(clampGraphZoom(Number.NaN), 1);
  assert.equal(applyGraphZoom(zoomed, 0.01).zoom, GRAPH_ZOOM_MIN);

  const panned = applyGraphPan(start, 48, -32);
  assert.deepEqual(panned, { zoom: 1, panX: 48, panY: -32 });
  assert.equal(applyGraphPan(start, 0, 0), start);

  const farNode = { x: 900, y: 1800, w: 140, h: 60 };
  const viewport = { width: 520, height: 600 };
  const ensured = ensureGraphNodeVisible(farNode, start, viewport);
  assert.ok(ensured.panX < 0, '右侧节点应向左平移进入可见区');
  assert.ok(ensured.panY < 0, '下方节点应向上平移进入可见区');
  const leftScreen = ensured.panX + farNode.x * ensured.zoom;
  const rightScreen = ensured.panX + (farNode.x + farNode.w) * ensured.zoom;
  assert.ok(leftScreen >= 19 && rightScreen <= viewport.width - 19);
  const sameView = ensureGraphNodeVisible(farNode, ensured, viewport);
  assert.equal(sameView, ensured, '已在可见区时不产生多余平移');

  const ensuredX = ensureGraphNodeHorizontalVisible(
    farNode,
    start,
    520,
  );
  assert.ok(ensuredX.panX < 0);
  assert.equal(ensuredX.panY, 0, '仅水平定位不改变垂直平移');
});

test('R4-4 原句薄弱记录：只标记支撑失败/待核/撤回/冲突，段外标记避让并配图例', () => {
  const { docs, chunks } = buildLongTitleFixture(4);
  const model = buildKnowledgeGraph(docs, chunks, '已勾选资料');
  const [doc1, doc2] = docs;
  const chunk1 = chunks[0];
  const weakTurn = {
    id: 'turn-1',
    question: '这段结论有哪些原句依据？',
    createdAt: 5000,
    mode: 'local_retrieval',
    hits: [],
    verification: {
      items: [
        {
          id: 'claim-verified',
          order: 1,
          text: '已核验的结论：核心概念01 有原句支撑。',
          kind: 'paraphrase',
          kindLabel: '释义',
          status: 'verified',
          statusLabel: '已核验',
          refs: [1],
          checks: [{ key: 'support', label: '原句支撑', status: 'pass', detail: '原句支撑通过' }],
          evidence: [
            {
              index: 1,
              docId: doc1.id,
              docTitle: doc1.title,
              heading: chunk1.heading,
              quote: '这是第01份长标题资料的正文',
            },
          ],
          conflictEvidence: [],
          missing: [],
          howToFix: [],
        },
        {
          id: 'claim-fail',
          order: 2,
          text: '核心概念01 的命中率提高到 99%。',
          kind: 'numeric',
          kindLabel: '数值',
          status: 'checking',
          statusLabel: '待核',
          refs: [1],
          checks: [
            { key: 'support', label: '原句支撑', status: 'fail', detail: '原文没有 99% 这个数' },
          ],
          evidence: [
            {
              index: 1,
              docId: doc1.id,
              docTitle: doc1.title,
              heading: chunk1.heading,
              quote: '这是第01份长标题资料的正文',
            },
          ],
          conflictEvidence: [],
          missing: ['缺少 99% 的原文'],
          howToFix: ['回到原文核对数值'],
          incomplete: true,
        },
        {
          id: 'claim-conflict',
          order: 3,
          text: '综合专题02 在两份资料中结论冲突。',
          kind: 'conflict',
          kindLabel: '冲突',
          status: 'conflict',
          statusLabel: '原文冲突',
          refs: [1],
          checks: [{ key: 'support', label: '原句支撑', status: 'pass', detail: '双方原句存在' }],
          evidence: [
            {
              index: 1,
              docId: doc2.id,
              docTitle: doc2.title,
              heading: chunks[1].heading,
              quote: '这是第02份长标题资料的正文',
            },
          ],
          conflictEvidence: [
            {
              index: 2,
              docId: doc2.id,
              docTitle: doc2.title,
              heading: chunks[1].heading,
              quote: '这是第02份长标题资料的正文',
            },
          ],
          missing: [],
          howToFix: [],
        },
        {
          id: 'claim-unmatched',
          order: 4,
          text: '未勾选资料里的薄弱原句。',
          kind: 'quote',
          kindLabel: '引文',
          status: 'withdrawn',
          statusLabel: '已撤回',
          refs: [],
          checks: [{ key: 'support', label: '原句支撑', status: 'fail', detail: '原句不在快照内' }],
          evidence: [
            {
              index: 1,
              docId: 'doc-not-checked',
              docTitle: '未勾选资料',
              quote: '不在当前图谱中的句子',
            },
          ],
          conflictEvidence: [],
          missing: [],
          howToFix: [],
        },
      ],
      counts: { verified: 1, checking: 1, conflict: 1, withdrawn: 1 },
      refusal: false,
      missing: [],
      howToFix: [],
    },
  };
  const records = collectWeakRecords([weakTurn]);
  assert.deepEqual(
    records.map((record) => record.claimId),
    ['claim-fail', 'claim-conflict', 'claim-unmatched'],
    '已核验且支撑通过的原句不应进入薄弱记录',
  );
  assert.equal(
    records.some((record) => record.claimId === 'claim-verified'),
    false,
  );
  const link = linkWeakRecordsToGraph(model, records);
  assert.ok(link.byNode['doc:doc-01']?.length >= 1, '薄弱记录应连接资料节点');
  assert.ok(
    link.byNode[`sec:doc-01:${chunk1.heading}`]?.length >= 1,
    '薄弱记录应连接匹配的章节节点',
  );
  assert.ok(
    link.byNode['term:核心概念01']?.length >= 1,
    '薄弱记录应连接原句/结论中出现的关键词节点',
  );
  assert.equal(link.byNode['term:核心概念02'] ?? undefined, undefined, '无关关键词不被误标');
  assert.equal(link.unmatchedIds.length, 1, '未勾选资料对应记录保持未匹配而非硬标');
  assert.equal(
    link.byNode['doc:doc-01'].some((record) => record.claimId === 'claim-verified'),
    false,
  );
  assert.ok(link.markedNodeIds.includes('doc:doc-01'));
  assert.ok(link.markedNodeIds.includes('doc:doc-02'));

  const weakCounts = {};
  for (const id of link.markedNodeIds) weakCounts[id] = link.byNode[id].length;
  const layout = layoutKnowledgeGraph(model, { weakCounts });
  const marker = layout.markers.find((item) => item.nodeId === 'doc:doc-01');
  const node = layout.nodes.find((item) => item.id === 'doc:doc-01');
  assert.ok(marker && node);
  assert.ok(marker.x >= node.x + node.w + 4, '段外标记必须停在节点框外');
  assert.ok(
    marker.x + marker.size <= node.x + node.w + 22,
    '段外标记应落在预留的右侧槽位内，不挤占下一列',
  );
  const markerRect = { x: marker.x, y: marker.y, w: marker.size, h: marker.size };
  for (const other of layout.nodes) {
    assert.equal(rectsOverlap(markerRect, other), false, `段外标记与节点重叠：${other.id}`);
  }
  // 图例文案明确说明段外标记与原句薄弱记录的对应关系
  assert.match(GRAPH_LEGEND_WEAK_LABEL, /段外标记/);
  assert.match(GRAPH_LEGEND_WEAK_LABEL, /原句薄弱记录/);
  assert.match(GRAPH_LEGEND_WEAK_LABEL, /原句支撑未通过/);
  assert.match(GRAPH_LEGEND_WEAK_LABEL, /待核|撤回/);

  // 反例：全部支撑通过时不产生任何段外标记
  const cleanTurn = {
    ...weakTurn,
    verification: {
      ...weakTurn.verification,
      items: [weakTurn.verification.items[0]],
    },
  };
  const cleanRecords = collectWeakRecords([cleanTurn]);
  assert.equal(cleanRecords.length, 0);
  const cleanLink = linkWeakRecordsToGraph(model, cleanRecords);
  assert.equal(cleanLink.markedNodeIds.length, 0);
  const cleanLayout = layoutKnowledgeGraph(model, { weakCounts: {} });
  assert.equal(cleanLayout.markers.length, 0);
});

test('R4-4 长标签换行反例与正例：单字不缩字号、超宽词换行但不丢字', () => {
  const title =
    '2026年秋季学期高等数学第01讲多元函数微分学与重积分综合讲义以及超长标题压力测试';
  const wrapped = wrapGraphLabel(title, 'doc', fallbackGraphTextMeasurer);
  assert.ok(wrapped.lines.length >= 3, '长标题应换行成多行');
  assert.equal(wrapped.lines.join(''), title, '换行不得截断或改写标题');
  for (const line of wrapped.lines) {
    const width = fallbackGraphTextMeasurer(line, `${GRAPH_NODE_METRICS.doc.fontWeight} ${GRAPH_NODE_METRICS.doc.fontSize}px ${GRAPH_NODE_METRICS.doc.fontFamily}`);
    assert.ok(width <= GRAPH_NODE_METRICS.doc.maxTextWidth + 0.01);
  }
  const short = wrapGraphLabel('短标题', 'term', fallbackGraphTextMeasurer);
  assert.equal(short.lines.length, 1);
  assert.equal(short.lines[0], '短标题');
  const empty = wrapGraphLabel('   ', 'doc', fallbackGraphTextMeasurer);
  assert.deepEqual(empty.lines, ['未命名']);
});

import { buildMap, pointsOf, allPoints, flattenMap, layoutMap } from '../src/lib/knowledgePoints.ts';
import { loadSamples as readPointSamples } from './w2-samples.mjs';
test('S7 位置来自原文，按节收起并能还原每条，展开后不重叠', async()=>{
  const {docs,chunks}=await readPointSamples();
  for (const chunk of chunks) {
    const doc=docs.find(d=>d.id===chunk.docId), pts=pointsOf(chunk);
    if (chunk.text.trim()) assert.ok(pts.length);
    for(const p of pts) assert.equal(doc.readerText.slice(p.start,p.end),p.quote);
  }
  const many={...chunks[0],id:'many',heading:'长节',path:[],text:Array.from({length:21},(_,i)=>'第'+i+'条完整知识点。').join('')};
  const input=chunks.concat(many);
  const tree=buildMap(docs,input), shown=flattenMap(tree);
  assert.ok(shown.some(n=>n.kind==='more'));
  for(const n of shown) {
    assert.ok(n.children.filter(k=>k.kind==='point').length<=8);
    assert.ok(n.children.filter(k=>k.kind==='more').length<=1);
  }
  const full=buildMap(docs,input,new Set(shown.map(n=>n.id)));
  assert.deepEqual(allPoints(full).map(n=>n.id).sort(),input.flatMap(c=>pointsOf(c).map(p=>p.id)).sort());
  const layout=layoutMap(full,new Set(flattenMap(full).map(n=>n.id)), n=>({w:n.point?392:180,h:n.point?110:34}));
  for(const [i,x] of layout.entries()) for(const y of layout.slice(i+1))
    assert.ok(x.x+x.w<=y.x||y.x+y.w<=x.x||x.y+x.h<=y.y||y.y+y.h<=x.y);
});
test('S7 六类及含空格跨行公式和同名表格行',()=>{
 const lines=['总量：当期产出的总和。','$$','  P=3/4','$$','名称 ｜ 口径','收入法 ｜ 收入','题目 :: 答案','1. 先判断时期。','这段文字另作补充。'];
 const doc={id:'m',title:'总览'};
 const c={id:'a',docId:'m',heading:'算法',text:lines.join('\n'),start:7,order:1};
 const pts=pointsOf(c);
 assert.equal(new Set(pts.map(p=>p.kind)).size,6);
 for(const p of pts) assert.equal(p.quote,c.text.slice(p.start-7,p.end-7));
 const map=buildMap([doc],[c,{...c,id:'b',path:['算法'],heading:'方法一：收入法',text:'另一段说明。',order:2}]);
 assert.equal(allPoints(map).filter(n=>n.point.kind==='row').length,1);
 assert.ok(flattenMap(map).find(n=>n.label==='方法一：收入法').children.some(n=>n.point?.kind==='row'));
});

import { buildNetwork,layoutNetwork,placeLabels } from '../src/lib/conceptNetwork.ts';
test('S8 空图、单资料、同概念连到所有命中章节，节点不重叠',()=>{
  assert.deepEqual(layoutNetwork(buildNetwork([],[])),{nodes:[],edges:[]});
  const docs=[{id:'d',title:'讲义'}];
  const chunks=Array.from({length:12},(_,i)=>({id:'c'+i,docId:'d',heading:'章节'+i,order:i,terms:['共同概念'],text:'共同概念关联材料'}));
  const make=()=>layoutNetwork(buildNetwork(docs,chunks));
  const net=make();
  assert.deepEqual(net,make());
  assert.equal(net.edges.filter(e=>e.to==='term:共同概念').length,12);
  for(const [i,n] of net.nodes.entries())for(const m of net.nodes.slice(i+1))
    assert.ok(Math.hypot(n.x-m.x,n.y-m.y)>=n.r+m.r);
  const labels=placeLabels(net,1,new Set(net.nodes.map(n=>n.id)),'term:共同概念');
  assert.ok(labels.length>1);
  for(const [i,a] of labels.entries()) for(const b of labels.slice(i+1))
    assert.ok(a.x+a.w<=b.x||b.x+b.w<=a.x||a.y+a.h<=b.y||b.y+b.h<=a.y);
});
test('S8 悬停标签避开相邻标签，优先尝试上方',()=>{
  const nodes=[{id:'a',kind:'doc',degree:2,x:0,y:0,label:'第一节标题',r:6},{id:'b',kind:'section',degree:1,x:25,y:1,label:'第二节标题',r:6}];
  const labels=placeLabels({nodes,edges:[]},1,new Set(['a','b']),'a');
  assert.equal(labels.length,2);assert.ok(labels[1].above);
});
test('S8 160 节点布局低于 300 毫秒',()=>{
  const nodes=Array.from({length:160},(_,i)=>({id:String(i),kind:i%16===0?'doc':'section',docId:String(Math.floor(i/16)),degree:1,r:i%16?6:13,x:0,y:0,label:'节'+i}));
  const edges=nodes.slice(1).map((n,i)=>({from:String(i),to:n.id}));
  const start=performance.now();
  const net=layoutNetwork({nodes,edges});
  const elapsed=performance.now()-start;
  console.log('S8 layout ms',elapsed.toFixed(1));assert.ok(elapsed<300);
  for(const [i,n] of net.nodes.entries())for(const m of net.nodes.slice(i+1))
    assert.ok(Math.hypot(n.x-m.x,n.y-m.y)>=n.r+m.r);
});

test('S7 TXT、CSV、DOCX 的知识点逐一核对原文区间', async()=>{
  const {readFile}=await import('node:fs/promises');
  const {ingestDocument}=await import('../src/worker/parser.ts');
  const {default:JSZip}=await import('jszip');
  const fixture=name=>readFile(new URL('./fixtures/'+name,import.meta.url),'utf8');
  const xml=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const paras=JSON.parse(await fixture('refusal-docx.json')).map(([style,text])=>
    '<w:p><w:pPr><w:pStyle w:val="'+xml(style)+'"/></w:pPr><w:r><w:t>'+xml(text)+'</w:t></w:r></w:p>');
  const zip=new JSZip();
  zip.file('word/document.xml','<w:document><w:body>'+paras.join('')+'</w:body></w:document>');
  for(const type of ['txt','csv','docx']){
    const data=type==='docx'?await zip.generateAsync({type:'arraybuffer'}):await fixture('refusal.'+type);
    const parsed=await ingestDocument(type,'课程笔记',type,data);
    assert.ok(parsed.chunks.length);
    for(const chunk of parsed.chunks){
      const points=pointsOf(chunk);
      if(chunk.text.trim())assert.ok(points.length);
      for(const p of points){
        assert.ok(p.end>p.start);
        assert.equal(parsed.readerText.slice(p.start,p.end),p.quote);
      }
    }
  }
});
