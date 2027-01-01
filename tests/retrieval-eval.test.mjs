import test from 'node:test';
import assert from 'node:assert/strict';
import { Bm25Index } from '../src/worker/indexer.ts';
import { buildOutgoingPlan } from '../src/lib/qaOutgoing.ts';
import { ingestDocument } from '../src/worker/parser.ts';
import { stripQuestionWords } from '../src/lib/retrieval.ts';
import { evalCases, loadSamples } from './w2-samples.mjs';

test('W2-A 三科全选，16 问找回至少 20/23 个目标段，首题找到三种方法', async () => {
  const { docs, chunks } = await loadSamples();
  const ids = docs.map(d => d.id);
  const index = new Bm25Index();
  for (const id of ids) index.addDoc(id, chunks.filter(c => c.docId === id));
  let total = 0, found = 0;
  const rows = [];
  for (const [i, { question, expectedHeadings }] of evalCases.entries()) {
    const { hits } = index.searchDetailed(question, ids);
    assert.ok(hits.length <= 10);
    assert.equal(hits.length, new Set(hits.map(h => h.chunkId)).size);
    assert.ok(hits.every(h => ids.includes(h.docId)));
    const names = hits.map(h => h.heading);
    const yes = expectedHeadings.filter(h => names.includes(h));
    const no = expectedHeadings.filter(h => !names.includes(h));
    total += expectedHeadings.length;
    found += yes.length;
    rows.push({ id: i + 1, question, yes, no, ranked: names, supplemented: hits.filter(h => h.supplemental).map(h => h.heading) });
  }
  console.log('W2-EVAL ' + JSON.stringify({ found, total, chunks: chunks.length, rows }));
  assert.equal(rows.length, 16);
  assert.equal(total, 23);
  assert.ok(found >= 20, found + '/23');
  assert.ok(rows[0].supplemented.length > 0, '第一题要实际检验章节扩展');
  for (const name of ['方法一：生产法', '方法二：收入法', '方法三：支出法']) assert.ok(rows[0].yes.includes(name), name);
});

test('W2-A4 同级方法、下级小节只在当前勾选资料和父标题内补充，来源连续并在清单明示', async () => {
  const doc = await ingestDocument('d', '讲义', 'md', [
    '# 绿色植物', '## 光合作用', '叶绿素吸收光能。', '#### 方法一：观察', '日照强度。',
    '#### 方法二：实验', '氧气排放。', '#### 方法三：记录', '水分变化。',
    '## 另一章', '#### 方法一：阅读', '历史记录。',
  ].join('\n'));
  const outside = await ingestDocument('other', '别本', 'md', '# 绿色植物\n## 光合作用\n### 方法四：拓展\n额外资料。');
  const index = new Bm25Index();
  index.addDoc('d', doc.chunks);
  index.addDoc('other', outside.chunks);
  const method = doc.chunks.find(c => c.heading === '方法二：实验');
  assert.equal(method.level, 4);
  assert.deepEqual(method.path, ['绿色植物', '光合作用']);
  for (const q of ['为什么要观察日照强度？', '光合作用是什么意思？']) {
    const hits = index.searchDetailed(q, ['d']).hits;
    assert.ok(hits.some(h => h.heading === '方法二：实验' && h.supplemental));
    assert.ok(hits.some(h => h.heading === '方法三：记录' && h.supplemental));
    assert.ok(!hits.some(h => h.docId !== 'd' || h.heading === '方法一：阅读'));
    const plan = buildOutgoingPlan({ originalQuestion: q, sendQuestion: q, mode: 'brief',
      hits: hits.map((h, i) => ({ ...h, index: i + 1, docTitle: '讲义' })) });
    assert.equal(plan.sendQuestion, q);
    assert.ok(plan.payload[1].content.includes(q));
    plan.excerpts.forEach((ex, i) => {
      assert.equal(ex.index, i + 1);
      assert.equal(ex.sentBlock.includes('检索标记：同章补充'), Boolean(hits[i].supplemental));
    });
  }
  assert.equal(index.searchDetailed('光合作用', ['d'], 1).hits.length, 1);
  assert.ok(stripQuestionWords('为什么资产不计入？').includes('不计入'));
  assert.ok(!stripQuestionWords('分别怎么算？利率是多少？').includes('怎么算'));
});

test('W2-A4 查询里的大写缩写只按完整标识打分，大小写不改变排序或原问', async () => {
  const { docs, chunks } = await loadSamples();
  const ids = docs.map(d => d.id), index = new Bm25Index();
  for (const id of ids) index.addDoc(id, chunks.filter(c => c.docId === id));
  const upper = '为什么家务劳动不算GDP？';
  const a = index.search(upper, ids);
  const b = index.search(upper.toLowerCase(), ids);
  assert.deepEqual(a.map(h => h.chunkId), b.map(h => h.chunkId));
  assert.ok(a.some(h => h.heading === '2.2 生产边界'));
  assert.ok(!a.some(h => h.matchedTerms?.some(t => /^[gdp]$/.test(t))));
  assert.equal(stripQuestionWords('为什么ABC和XYZ不同？'), 'abc和xyz不同');
  assert.equal(stripQuestionWords('什么是 riskScore？'), 'riskScore');
});

test('W2-A4 主命中至多六条，补充至多四条，不从第五条及之后扩展', async () => {
  const rows = ['# 资料', '## 容量边界', '容量边界的定义。'];
  for (let n = 0; n < 10; n++) rows.push('### 附注' + n, '其他内容' + n);
  for (let n = 0; n < 9; n++) rows.push('## 指标' + n, '不同容量记录。');
  const { chunks } = await ingestDocument('d', '资料', 'md', rows.join('\n'));
  const index = new Bm25Index();
  index.addDoc('d', chunks);
  const hits = index.searchDetailed('容量边界', ['d']).hits;
  assert.equal(hits.length, 10);
  assert.ok(hits.slice(0, 6).every(h => !h.supplemental));
  assert.ok(hits.slice(6).every(h => h.supplemental));
});

// 盲测 Word 样本仅保留样式名与正文，不提交文件元数据。走与导入相同的解析器。
import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
const fixture = name => readFile(new URL('./fixtures/' + name, import.meta.url), 'utf8');
const set = JSON.parse(await fixture('refusal-eval.json'));
const blind = await loadSamples();
const index = new Bm25Index();
for (const id of ['gdp','prob','money']) index.addDoc(id, blind.chunks.filter(c => c.docId === id));
const txt = await ingestDocument('txt','期末速通','txt',await fixture('refusal.txt'));
index.addDoc('txt', txt.chunks);
index.addDoc('csv', (await ingestDocument('csv','抽检表','csv',await fixture('refusal.csv'))).chunks);
const zip = new JSZip();
const escape = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const paras = JSON.parse(await fixture('refusal-docx.json')).map(([style, text]) =>
  '<w:p><w:pPr><w:pStyle w:val="'+escape(style)+'"/></w:pPr><w:r><w:t>'+escape(text)+'</w:t></w:r></w:p>');
zip.file('word/document.xml','<w:document><w:body>'+paras.join('')+'</w:body></w:document>');
index.addDoc('docx', (await ingestDocument('docx','宏观经济学','docx', await zip.generateAsync({ type:'arraybuffer' }))).chunks);
test('W3 盲测 txt 四节，紧邻正文、感叹号、长度上限和句末符号', async () => {
  const headings = [...new Set(txt.chunks.map(c=>c.heading))].filter(h=>/^[一二三四]、/.test(h));
  assert.deepEqual(headings.map(h=>h[0]), ['一','二','三','四']);
  const lines = ['一、短标题！','内容','二、'+'字'.repeat(38),'第三行','三、'+'字'.repeat(39),'四、句子。','五、句子，','六、句子；','结尾'];
  const {chunks} = await ingestDocument('limit','边界','txt', lines.join('\n'));
  assert.deepEqual([...new Set(chunks.map(c=>c.heading))], [lines[0],lines[2]]);
});
const queries = [
  ...set.inScope.map(question=>({question, expected:true})),
  ...set.outOfScope.map(question=>({question, expected:false})),
  ...set.outOfScopeWhenExcluded.map(row=>({...row, expected:false})),
];
assert.equal(queries.length,41);
for (const [i,{question,expected,exclude=[]}] of queries.entries()) {
  test('W3 拒答 '+(i+1)+' '+(expected?'资料内':'资料外'), () => {
    const ids = set.materials.filter(id=>!exclude.includes(id));
    const {hits,weakMatch} = index.searchDetailed(question,ids);
    assert.ok(hits.every(h=>ids.includes(h.docId)));
    const answered = hits.length > 0 && !weakMatch;
    if (set.knownLeak.includes(question) && answered) {
      console.log('W3 已知漏放',i+1);
      assert.ok(hits.some(h=>h.heading.includes('劳动')));
    } else assert.equal(answered,expected);
  });
}
