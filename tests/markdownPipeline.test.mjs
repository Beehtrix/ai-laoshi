import test from 'node:test';
import assert from 'node:assert/strict';
import { ingestDocument } from '../src/worker/parser.ts';
import { buildKnowledgeGraph } from '../src/lib/knowledgeGraph.ts';
import { buildCards, buildQuiz } from '../src/lib/generators.ts';
import { generateQuiz, DEFAULT_QUIZ_CONFIG } from '../src/lib/quiz.ts';
import { createDefaultWorkspace } from '../src/lib/types.ts';
import { buildOutgoingPlan } from '../src/lib/qaOutgoing.ts';
import { buildReadonlyPack } from '../src/lib/readonlyPack.ts';
import { buildRevisionUpdate, planSourceImport } from '../src/lib/sourceImport.ts';
import { loadSamples } from './w2-samples.mjs';

const md = raw => ingestDocument('sample', '示例', 'md', raw);
const forbidden = /课程[:：]|tags|导航|\.webp/;

test('W2-A1 三科正文、检索、提问、图谱、闪卡与自测不夹带笔记元信息', async () => {
  const { docs, chunks } = await loadSamples();
  const ids = docs.map(d => d.id);
  assert.equal(docs.length, 3);
  assert.equal(docs[0].meta.课程, '国民经济统计核算');
  assert.equal(docs[1].skippedImages, 1);
  assert.deepEqual(docs.map(doc => doc.cards.length), [5, 2, 0]);
  for (const d of docs) {
    assert.equal(d.pipeline, 2);
    assert.ok(d.rawText.startsWith('---'));
    assert.doesNotMatch(d.readerText, forbidden);
    for (const block of d.blocks) assert.equal(d.readerText.slice(block.start, block.end), block.text);
    for (const card of d.cards) assert.equal(d.readerText.slice(card.start, card.end), card.question + ' :: ' + card.answer);
  }
  for (const ch of chunks) assert.equal(docs.find(d => d.id === ch.docId).readerText.slice(ch.start, ch.end), ch.text);
  const cards = buildCards(docs, chunks, ids, 'local_compose', 10);
  const cloze = buildQuiz(docs, chunks, ids, 10);
  const quiz = generateQuiz({ docs, chunks, checkedDocIds: ids, config: DEFAULT_QUIZ_CONFIG, now: 10 }).questions;
  const graph = buildKnowledgeGraph(docs, chunks);
  assert.ok(cards.length && quiz.length && graph.nodes.length);
  for (const value of [chunks, cards, cloze, quiz, graph]) assert.doesNotMatch(JSON.stringify(value), forbidden);
  const hits = chunks.slice(0, 6).map((c, i) => ({ ...c, chunkId: c.id, docTitle: c.docId, index: i + 1 }));
  for (const includeWholeBook of [false, true]) {
    const plan = buildOutgoingPlan({ hits, checkedDocs: docs, mode: 'brief', sendQuestion: '公式', originalQuestion: '公式', includeWholeBook });
    assert.doesNotMatch(JSON.stringify(plan.payload), forbidden);
  }
});

test('W2-A1 行首比较符当正文保留，引用块和标注块继续去掉外层符号', async () => {
  for (const text of ['>0.05 且 <1', '>= 12 才符合', '> 0.3 且小于 1', 'a<b>x</b>']) {
    const result = await md(text);
    assert.equal(result.readerText, text === 'a<b>x</b>' ? 'ax' : text);
  }
  assert.equal((await md('> 引用内容\n> [!note] 判断依据')).readerText, '引用内容\n判断依据');
});

test('W2-A1 只认首行开始、60 行内闭合且包含键值的元信息，旧式横线后不吞正文', async () => {
  const clean = await md('---\r\n课程: 数学\r\n---\r\n保留正文');
  assert.deepEqual(clean.meta, { 课程: '数学' });
  for (const raw of ['---\n普通正文\n---\n后文', '开头\n---\n普通正文: 在中间\n---',
    '---\n普通正文: 无结尾', '---\n普通正文: 太长\n' + '段落\n'.repeat(60) + '---\n末尾']) {
    assert.match((await md(raw)).readerText, /普通正文/);
  }
});

test('W2-A1 清除笔记装饰，保留正文、链接显示文字、块引导内的内容和闪卡原位置', async () => {
  const raw = ['导航：[[课程首页]]', '[[首页]] | [[下一篇]]', '## 章节',
    '术语见[[概念|别名]]，并比较[[名词#定义]]。 ^line-id',
    '> [!note] 判断要点', '> 文本%%删除注释%%保留 ![[a.webp]] ![](figure.webp)',
    '%%多行', '隐藏的注释%%', '', '问题 :: 答案', '问题 :: 答案'].join('\n');
  const data = await md(raw);
  assert.equal(data.skippedImages, 2);
  assert.match(data.readerText, /别名/);
  assert.match(data.readerText, /定义/);
  assert.match(data.readerText, /判断要点/);
  assert.match(data.readerText, /文本保留/);
  assert.doesNotMatch(data.readerText, /导航|下一篇|\[\[|\.webp|删除注释|隐藏的注释|line-id|\[!note\]/);
  assert.equal(data.cards.length, 2);
  assert.ok(data.cards[1].start > data.cards[0].start);
  for (const card of data.cards) assert.equal(data.readerText.slice(card.start, card.end), '问题 :: 答案');
  const plain = await ingestDocument('x', '旧笔记', 'txt', '  保持原始空白。\r\n');
  assert.equal(plain.rawText, '  保持原始空白。\r\n');
  assert.equal(plain.pipeline, 2);
});

test('W2-A1 围栏内不解析标题、公式、双链、闪卡和注释，块级公式保留内部空行', async () => {
  const code = '# 注释\n[[目标|显示]]\n$x<1$ :: 保留\n%%保留%%\n![[代码.webp]]';
  const formula = '$$\n\\begin{aligned}a&=1\\\\\n\nb&=2\\end{aligned}\n$$';
  const other = '\\[\nx<1\n\ny>2\n\\]';
  const doc = await md(['# 章', '~~~ts', code, '~~~', '', formula, '', other, '', '正文 $x<1$ 且 $y>2$。'].join('\n'));
  assert.equal(doc.blocks.filter(b => b.type === 'h').length, 1);
  assert.equal(doc.blocks.find(b => b.code).text, code);
  assert.equal(doc.cards.length, 0);
  assert.equal(doc.skippedImages, 0);
  for (const piece of [formula, other]) assert.ok(doc.blocks.some(b => b.text === piece));
  assert.match(doc.readerText, /正文 \$x<1\$ 且 \$y>2\$/);
});

test('W2-A1 表格仍是段落，公式、转义竖线与显示文本不拆列，所有单元格带绝对偏移', async () => {
  const doc = await md('# 条件概率\n\n| 分类 | 说明 | 公式 |\n|---|---|---|\n| [[甲|事件]] | 甲\\|乙 | $P(A|B)$ |\n| 第二行 | 保留 | $P(A\\|B)$ |');
  const block = doc.blocks.find(b => b.table);
  assert.equal(block.type, 'p');
  assert.deepEqual(block.table.headers.map(c => c.text), ['分类', '说明', '公式']);
  assert.deepEqual(block.table.rows[0].map(c => c.text), ['事件', '甲|乙', '$P(A|B)$']);
  assert.equal(block.table.rows[1][2].text, '$P(A\\|B)$');
  assert.ok(block.text.includes('事件 ｜ 甲|乙 ｜ $P(A|B)$'));
  for (const row of [block.table.headers, ...block.table.rows]) for (const cell of row) {
    assert.equal(doc.readerText.slice(cell.start, cell.end), cell.text);
  }
});

test('W2-A1 长表按整行切块并附表头，超长公式不被硬切开', async () => {
  const rows = Array.from({ length: 60 }, (_, i) => '|第' + i + '行|这里是用于验证长表按行切块的描述' + i + '|');
  const doc = await md(['|行号|内容|', '|---|---|', ...rows].join('\n'));
  assert.ok(doc.chunks.length >= 3);
  for (const c of doc.chunks) {
    assert.deepEqual(c.tableHeaders, ['行号', '内容']);
    assert.equal(doc.readerText.slice(c.start, c.end), c.text);
    assert.ok(c.start === 0 || doc.readerText[c.start - 1] === '\n');
    assert.ok(c.end === doc.readerText.length || doc.readerText[c.end] === '\n');
  }
  const long = '$$' + 'x+'.repeat(270) + '1$$';
  const extended = await md('前文。' + long + '后文。');
  assert.equal(extended.chunks.filter(c => c.text.includes(long)).length, 1);
});

test('W2-A1 旧资料手动重导净正文相同也可确认升级，已升级和仅改名导入仍去重', async () => {
  const old = { id: 'old', type: 'md', title: '旧资料', readerText: '单一正文。', source: 'user' };
  const incoming = { title: old.title, readerText: old.readerText, docType: 'md', pipeline: 2 };
  assert.equal(planSourceImport(incoming, [old]).kind, 'conflict');
  assert.equal(planSourceImport({ ...incoming, title: '改名' }, [old]).kind, 'duplicate');
  assert.equal(planSourceImport(incoming, [{ ...old, pipeline: 2 }]).kind, 'duplicate');
  assert.equal(planSourceImport({ ...incoming, pipeline: undefined }, [old]).kind, 'duplicate');
  assert.equal(old.pipeline, undefined);
});

test('W2-A1 TXT 块级公式内换行与空白不拆段，也不会当作标题', async () => {
  const formula = '$$\n  a+b\n\n = c\n$$';
  const raw = '计算。\n\n' + formula + '\n\n结束。';
  const doc = await ingestDocument('t','讲义','txt',raw);
  assert.equal(doc.readerText,raw);
  assert.deepEqual(doc.blocks.map(b => b.type), ['p','p','p']);
  assert.equal(doc.blocks[1].text,formula);
});

test('W2-A1 不重新解析旧版本，修订替换而不继承旧元信息，公开只读副本只含净正文', async () => {
  const result = await md('---\n课程: 仅元信息\n---\n# 表格\n|头甲|头乙|\n|---|---|\n|行甲|行乙|');
  const doc = { ...result, id: 's', title: '资料', source: 'demo', type: 'md', size: 123, addedAt: 5,
    publicShare: { authorized: true, basis: 'preset_demo', revisionId: 'r1' }, revisionId: 'r1', revisionNo: 1 };
  const product = buildReadonlyPack({ notebook: { id: 'nb', name: '演示' }, docs: [doc], chunks: result.chunks,
    workspace: createDefaultWorkspace() }, { selectedSourceIds: ['s'], selectedArtifactKeys: [] });
  assert.equal(product.ok, true);
  const encoded = JSON.stringify(product.pack);
  assert.match(encoded, /行甲/);
  assert.doesNotMatch(encoded, /仅元信息|"(rawText|meta|cards|pipeline)":/);
  const next = await md('---\n作者: 新作者\n---\n新问题 :: 新答案');
  const update = buildRevisionUpdate(doc, { ...next, title: doc.title, docType: 'md', size: 99 }, 'nb', 12);
  assert.deepEqual(update.doc.meta, { 作者: '新作者' });
  assert.equal(update.doc.cards[0].question, '新问题');
  assert.equal(update.doc.revisionNo, 2);
  assert.equal(update.archiveEntry.readerText, doc.readerText);
  assert.equal(doc.revisionNo, 1);
  const csv = await ingestDocument('id', '资料', 'csv', '编号,数量\nA,2');
  const other = buildRevisionUpdate(doc, { ...csv, title: doc.title, docType: 'csv', size: 18 }, 'nb', 13);
  assert.equal(other.doc.meta, undefined);
  assert.equal(other.doc.cards, undefined);
  assert.equal(other.doc.pipeline, undefined);
});
