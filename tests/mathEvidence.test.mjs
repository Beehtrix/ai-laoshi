import assert from 'node:assert/strict';
import test from 'node:test';
import { createSourceAnchor, resolveSourceAnchor, searchSourceText } from '../src/lib/sourceAnchor.ts';
import { buildGroundedAnswer, stripQuoteMarkers } from '../src/lib/groundedAnswer.ts';
import { buildOutgoingPlan } from '../src/lib/qaOutgoing.ts';
import { ingestDocument } from '../src/worker/parser.ts';
import { loadSamples } from './w2-samples.mjs';

async function dataFor(raw) {
  const { chunks, ...ingested } = await ingestDocument('d', '概率', 'md', raw);
  const doc = { ...ingested, id: 'd', title: '概率', type: 'md', revisionId: 'r1', revisionNo: 1 };
  return { doc, chunks };
}
function verify(doc, text, answer) {
  const n = doc.readerText.indexOf(text);
  const hit = { docId: doc.id, index: 1, docTitle: doc.title, chunkId: 'x', heading: '公式',
    text, sentStart: n, anchor: createSourceAnchor(doc, 'nb', n, n + text.length) };
  return buildGroundedAnswer({ answer, docs: [doc], hits: [hit], question: '解释这个结论',
    scope: { notebookId: 'nb', docIds: [doc.id], revisions: [{ sourceId: doc.id, revisionId: hit.anchor.revisionId, revisionNo: 1 }] } });
}

test('W2-A2 搜索只碰到公式中间仍高亮整个独立单元，前后汉字定位不变，重复命中合并', async () => {
  const formula = '$\\operatorname{Var}(aX+b)=a^2\\operatorname{Var}(X)$';
  const { doc } = await dataFor('前一个例子。公式 ' + formula + ' 结束。后一句正常。');
  const index = doc.readerText.indexOf(formula);
  const matches = searchSourceText(doc, 'Var');
  assert.equal(matches.length, 1);
  assert.deepEqual([matches[0].start, matches[0].end], [index, index + formula.length]);
  const partial = createSourceAnchor(doc, 'nb', index + 8, index + 11);
  assert.equal(partial.quote, formula);
  const result = resolveSourceAnchor(partial, { notebookId: 'nb', docs: [doc] });
  assert.equal(result.quote, formula);
  const after = searchSourceText(doc, '结束')[0];
  assert.equal(doc.readerText.slice(after.start, after.end), '结束');
});

test('W2-A2 表格定位只取所选单元格的公式，代码区保留原始搜索区间', async () => {
  const { doc } = await dataFor('| 指标 | 定义 |\n|---|---|\n| 概率 | $P(A|B)$ |\n\n~~~\n$x+y$\n~~~');
  const [m] = searchSourceText(doc, 'A|B');
  const a = createSourceAnchor(doc, 'nb', m.start, m.end);
  assert.equal(resolveSourceAnchor(a, { notebookId: 'nb', docs: [doc] }).quote, '$P(A|B)$');
  const code = searchSourceText(doc, 'x+y')[0];
  assert.equal(doc.readerText.slice(code.start, code.end), 'x+y');
});

test('W2-A3 方差、协方差、生产法附真实 LaTeX 引句，长度按排版归一后衡量', async () => {
  const { docs, chunks } = await loadSamples();
  for (const [heading, fragment, sentence] of [
    ['期望与方差', '\\operatorname{Var}(aX+b)=a^2\\operatorname{Var}(X)', '常数平移不改变方差'],
    ['协方差与相关系数', '\\operatorname{Cov}(X,Y)=E(XY)-E(X)E(Y)', '可用乘积的期望减去各自期望的乘积'],
    ['方法一：生产法', '\\text{增加值} = \\text{总产出} - \\text{中间投入}', '用总产出扣掉中间投入得到增加值'],
  ]) {
    const ch = chunks.find(c => c.heading === heading && c.text.includes(fragment));
    const doc = docs.find(d => d.id === ch.docId);
    for (const q of [fragment, '$$' + fragment + '$$']) {
      const { verification, cleanAnswer } = verify(doc, ch.text, sentence + '[1|' + q + ']。');
      assert.equal(cleanAnswer, sentence + '[1]。');
      const [item] = verification.items;
      assert.equal(item.status, 'cited');
      assert.equal(item.statusLabel, '附原句可对照');
      const ev = item.evidence[0];
      assert.equal(ev.quote, '$$' + fragment + '$$');
      assert.equal(doc.readerText.slice(ev.anchor.start, ev.anchor.end), ev.quote);
    }
  }
});

test('W2-A3 仅消除排版差异，代数换序、改变运算符、跨片段、超过源码上限都不匹配', async () => {
  const formula = '$\\operatorname{Var}(X\\pm Y)=\\mathrm{Var}(X)+\\mathrm{Var}(Y)$';
  const { doc } = await dataFor('原位置 ' + formula + '。另有 $\\frac{a}{b}=c$。');
  const cited = quote => verify(doc, formula, '说明[1|' + quote + ']。').verification.items[0];
  assert.equal(cited('Var(X±Y)=Var(X)+Var(Y)').evidence[0].quote, formula);
  for (const q of ['Var(Y±X)=Var(X)+Var(Y)', 'Var(X±Y)=Var(X)-Var(Y)', '(a)/(b)=c',
    '\\quad'.repeat(33) + 'Var(X±Y)']) {
    assert.equal(cited(q).statusLabel, '原句待对照');
  }
  const frac = verify(doc, doc.readerText, '可写成分式[1|(a)/(b)=c]。').verification.items[0];
  assert.equal(frac.evidence[0].quote, '$\\frac{a}{b}=c$');
});

test('W2-A3 保留完整的方差加减公式，不能把顺序、正负号不同的表达式当排版差异', async () => {
  const { docs, chunks } = await loadSamples();
  const doc = docs.find(d => d.id === 'prob');
  const ch = chunks.find(c => c.heading === '期望与方差');
  const q = 'Var(X±Y)=Var(X)+Var(Y)±2Cov(X,Y)';
  const real = verify(doc, ch.text, '可按协方差项调整[1|' + q + ']。').verification.items[0];
  assert.equal(real.statusLabel, '附原句可对照');
  assert.ok(real.evidence[0].quote.startsWith('$$\\operatorname{Var}'));
  assert.ok(real.evidence[0].quote.endsWith('$$'));
  for (const changed of [q.replace('+','-'), q.replace('X±Y','Y±X'), q.replace('±2','+2')]) {
    assert.equal(verify(doc, ch.text, '说法[1|' + changed + ']。').verification.items[0].statusLabel, '原句待对照');
  }
});

test('W2-A3 标记中的嵌套方括号不可截断，正文公式内的编号不当作引用，流式半截不泄露', async () => {
  const raw = '第一句。$E[X]=\\mu$。第二句。';
  const { doc } = await dataFor(raw);
  const mark = '[1|E[X]=\\mu]';
  for (let i = 1; i < mark.length; i++) assert.equal(stripQuoteMarkers('提示' + mark.slice(0, i)), '提示');
  assert.equal(stripQuoteMarkers('提示[2|E[X]=\\mu]。'), '提示[2]。');
  const q = verify(doc, raw, '均值用 $E[X]=\\mu$ 表示' + mark + '。');
  assert.equal(q.cleanAnswer, '均值用 $E[X]=\\mu$ 表示[1]。');
  assert.equal(q.verification.items[0].evidence[0].quote, '$E[X]=\\mu$');
  const compound = '$$p[2]=1.2;\\quad q=2.\n\nx=3$$';
  const other = verify(doc, raw, '公式 ' + compound + ' 表示条件' + mark + '。');
  assert.equal(other.verification.items.length, 1);
  assert.deepEqual(other.verification.items[0].refs, [1]);
  assert.equal(other.cleanAnswer, '公式 ' + compound + ' 表示条件[1]。');
  assert.equal(stripQuoteMarkers('$p[3]$【2｜E[X]=\\mu】'), '$p[3]$[2]');
  const prompt = buildOutgoingPlan({ originalQuestion: '问', sendQuestion: '问', hits: [], mode: 'brief' }).payload[0].content;
  assert.ok(prompt.includes('160') && prompt.includes('成对'));
});
