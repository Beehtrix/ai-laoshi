import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildLectureScript, effectiveLineReadText, toReadableText } from '../src/lib/lectureScript.ts';
import * as steps from '../src/lib/stepDiagram.ts';
import { generateQuiz, QUIZ_ALL_TYPES, validateQuizQuestion } from '../src/lib/quiz.ts';
import * as generated from '../src/lib/generators.ts';
import { createDefaultWorkspace } from '../src/lib/types.ts';
import { buildCards, buildCompare } from '../src/lib/generators.ts';
import { ingestDocument } from '../src/worker/parser.ts';
import { loadSamples } from './w2-samples.mjs';

async function notes(texts) {
  const docs = [], chunks = [];
  for (const [index, text] of texts.entries()) {
    const id = 'doc' + index;
    const { chunks: parts, ...body } = await ingestDocument(id, id, 'md', text);
    docs.push({ ...body, id, title: id, type: 'md' });
    chunks.push(...parts);
  }
  return { docs, chunks, ids: docs.map(d => d.id) };
}

test('B1 只看本次引用，泛问怎么算不触发；快照序列化后不受勾选、原文变化影响', async () => {
  const { docs, chunks } = await loadSamples();
  const chunk = chunks.find(c => c.text.includes('第一家银行吸收存款'));
  const hit = { index: 2, chunkId: chunk.id, docId: chunk.docId, text: chunk.text };
  const freeze = (q, hits) => steps.freezeStepDiagram(q, docs, chunks, hits, 'nb');
  for (const ask of ['怎么算', '如何算', '怎么计算', '如何计算']) {
    assert.equal(freeze('GDP 三种方法' + ask, [hit]), null);
  }
  assert.equal(freeze('存款步骤', []), null);
  assert.equal(freeze('存款步骤', [{ ...hit, docId: 'gdp' }]), null);
  assert.equal(freeze('存款步骤', [{ ...hit, chunkId: chunks.find(c => c.docId === 'money').id }]), null);
  const diagram = freeze('存款派生的步骤', [hit]);
  assert.equal(diagram.steps.length, 3);
  assert.ok(diagram.steps.every(s => s.citation.index === hit.index), '同一引用里的步骤沿用回答的来源编号');
  assert.ok(diagram.steps.every(s => s.chunkId === chunk.id && s.citation.anchor.quote === s.text));
  const copy = JSON.parse(JSON.stringify(diagram));
  chunk.text = '更换过的内容';
  docs.length = 0;
  assert.deepEqual(diagram, copy);
});

test('B1 旧表格、配图和公式行不产生伪步骤或伪变量', () => {
  const text = ['初始化 start = 2。','轮次 ｜ 金额','| 第一步 | 数字 |','![[图.webp]]','![图](a.jpg)',
    '代入 $x=3$。',String.raw`更新 \(y=4\)。`,'最终输出结果。'].join('\n');
  const doc = { id: 'd', readerText: text, title: '实验', type: 'md' };
  const chunk = { docId: 'd', id: 'c', heading: '步骤', text, start: 0, end: text.length, order: 0 };
  const diagram = steps.buildStepDiagram([doc], [chunk], ['d']);
  assert.equal(diagram.steps.length, 4);
  for (const step of diagram.steps) assert.ok(step.variables.every(v => v.name === 'start'));
});

test('B1 步骤里的条件概率原样保留，变量规则不会误读竖线或同行其余公式', () => {
  const text = '第一步：代入 $P(A|B)$。\n第二步：用 \\(x=2\\) 复核。\n第三步：记录结果。';
  const doc = { id:'s',title:'算法',type:'md',readerText:text };
  const chunk = { docId:'s',id:'a',heading:'步骤',text,start:0,end:text.length,order:0 };
  const diagram = steps.buildStepDiagram([doc],[chunk],['s']);
  assert.deepEqual(diagram.steps.map(s=>s.text),text.split('\n'));
  assert.deepEqual(diagram.steps.flatMap(s=>s.variables),[]);
});

test('B2 三份样本不捏造交集，列名和元数据都不当作来源、概念或冲突', async () => {
  const { docs, chunks } = await loadSamples();
  assert.equal(buildCompare(docs, chunks, docs.map(d => d.id)), null);
  const pair = await notes(['甲','乙'].map((s, i) => [
    '---', '课程: ' + s, '---', '# 资料', '| 分类 | 2024 年 | 2025 年 |', '| --- | --- | --- |',
    '| 共有数 | ' + i + ' | — |', '| 独有' + s + ' | 1 | 2 |',
  ].join('\n')));
  const table = buildCompare(pair.docs, pair.chunks, pair.ids).dimensions;
  assert.deepEqual(table.rows.map(r => r.label), ['doc0','doc1']);
  assert.deepEqual(table.columns.map(c => c.label), ['共有数']);
  assert.ok(table.cells.every(row => row[0].citations.length === 1));
  assert.equal(buildCompare(pair.docs, pair.chunks, ['doc0']), null);
});

test('B2 定义措辞不同只供对照，明确的数值差异仍标冲突',async () => {
  const p = await notes(['常住单位：在本国有经济利益中心的单位。\n抽检数量：3 条。','常住单位：经济利益中心在本国的单位。\n抽检数量：5 条。']);
  const table = buildCompare(p.docs,p.chunks,p.ids).dimensions;
  const definition = table.columns.findIndex(col=>col.label==='常住单位');
  const number = table.columns.findIndex(col=>col.label==='抽检数量');
  assert.ok(table.cells.every(row => row[definition].status === 'value' && row[definition].citations.length > 0));
  assert.ok(table.cells.every(row => row[number].status === 'conflict'));
});

test('B2 维度和关键词合计最多四份乘十二项，独有关键词不补位', async () => {
  const lines = Array.from({length: 16}, (_,i) => '共同指标' + i + '：' + i);
  const { docs, chunks, ids } = await notes(Array.from({length: 6}, (_,i) =>
    ['# 笔记', ...lines, '**共同概念**参与测试。','**独有概念' + i + '**只出现一次。'].join('\n')));
  const artifact = buildCompare(docs, chunks, ids);
  assert.equal(artifact.dimensions.rows.length, 4);
  assert.equal(artifact.dimensions.columns.length + artifact.rows.length, 12);
  assert.ok(artifact.rows.every(r => r.cells.filter(c => c.citation).length >= 2));
  const p = await notes(['**甲概念**在甲中。', '**乙概念**在乙中。']);
  assert.equal(buildCompare(p.docs,p.chunks,p.ids), null);
});

function paper({ docs, chunks }, types = QUIZ_ALL_TYPES, difficulty = 'medium', count = 20) {
  return generateQuiz({ docs, chunks, checkedDocIds: docs.map(d => d.id), config: { types, count, difficulty } }).questions;
}

test('B3 连续 20 份三科卷，题量难度切换后仍无同句、同术语、例题半句及脏选项', async () => {
  const sample = await loadSamples();
  for (let i = 0; i < 20; i++) {
    const questions = paper(sample, QUIZ_ALL_TYPES, ['easy','medium','hard'][i%3], i + 1);
    assert.ok(questions.length >= 1 && questions.length <= i + 1);
    const terms = new Set(), quotes = new Set();
    for (const q of questions) {
      const term = q.subject ?? q.calc?.label ?? q.calc?.resultLabel ?? (q.type === 'cloze' ? q.answerText : q.conditions[0]);
      assert.ok(term && !terms.has(term), q.stem);
      terms.add(term);
      assert.ok(!quotes.has(q.sourceQuote), q.sourceQuote);
      quotes.add(q.sourceQuote);
      if (['numeric', 'conditional'].includes(q.type)) assert.doesNotMatch(q.citation.heading, /例题|练习/);
      for (const opt of q.options) assert.doesNotMatch(opt, /课程[:：]|导航|tags|\.webp|::|[｜|]|\\(?:frac|text)/i);
    }
  }
});

test('B3 真假判断不共享同一释义，推导步骤里的无背景数字不单独出题', async () => {
  const sample = await loadSamples();
  for (const difficulty of ['easy','medium','hard']) {
    const questions = paper(sample, QUIZ_ALL_TYPES, difficulty);
    const definitions = questions.filter(q=>q.type==='judge').map(q=>q.statement.split(/[：:]/).at(-1));
    assert.equal(new Set(definitions).size,definitions.length);
    assert.ok(!questions.some(q=>q.stem.includes('留下准备金是多少') || q.stem.includes('贷出是多少')));
  }
});

test('B3 挖空连带英文全称、缩写一起隐藏，非英文注释保留，原文仍可唯一还原', async () => {
  for (const suffix of ['（Gross Domestic Product，GDP）', ' (GDP)', '（国内核算口径）']) {
    const data = await notes(['# 核算\n**国内生产总值**' + suffix + '衡量一个经济体生产活动的最终成果。\n\n**劳动报酬**、**最终产品**和**生产税**都属于核算术语。']);
    const q = paper(data, ['cloze']).find(q => q.answerText === '国内生产总值');
    assert.ok(q);
    assert.doesNotMatch(q.stem, /Gross|GDP/);
    assert.equal(q.stem.includes('国内核算口径'), suffix.includes('国内核算口径'));
    assert.ok(q.sourceQuote.includes(suffix));
    assert.equal(validateQuizQuestion(q, data).passed, true);
    assert.equal(validateQuizQuestion({ ...q, stem: q.stem + '错' }, data).passed, false);
  }
});

test('B3 禁用例题及其子节、危险数字，正常章节继续出题，跨资料同句同术语只考一次', async () => {
  const lines = ['# 练习', '## 案例', '每批总量 220 件。若投入不足，则延期交付。', '# 例题', '实时总量 200 件。',
    '# 概念', ...[...'为降升增减'].map(x => '当产品总量' + x + ' 20 件时，暂停加工。库存总量' + x + ' 55 件。'),
    '安全总量 120 件。安全总量 120 件，另须抽检。', '当低温时，暂停发货。'];
  const data = await notes([lines.join('\n'),lines.join('\n')]);
  const questions = paper(data, ['numeric','conditional']);
  assert.equal(questions.length, 2);
  assert.ok(questions.every(q => q.citation.heading === '概念' && /安全总量|低温/.test(q.sourceQuote)));
});

test('B3 表格、现成闪卡和断裂公式不进入题干和选项，保留完整定义', async () => {
  const data = await notes([['# 定义','原始成本：原材料和人工的初始耗费。','边际成本：多生产一件增加的成本。',
    '固定成本：产量改变时不变的成本。','总成本：耗费总额的货币表现。',
    '伪公式：\\frac{a}{b} 残片。','案例 :: 送答案的选项。','| 字段 | 值 |','|---|---|','| 可疑选项：内容很长 | 123 |'].join('\n')]);
  const qs = paper(data, ['single','cloze','judge']);
  assert.ok(qs.length >= 2);
  for (const q of qs) assert.doesNotMatch([q.stem, ...q.options].join(' '), /伪公式|残片|送答案|案例|可疑|[|｜]|::|\\frac/);
});

test('B6 笔记自带卡优先，按出处定位，重复卡去重，上限 40 张并严格遵守勾选', async () => {
  const raw = Array.from({length: 45}, (_,i) => '概念' + i + ' :: 说明' + i);
  const { docs, chunks, ids } = await notes([['# 记忆','**定理**是重要的关系。',raw[0],...raw].join('\n'),'# 其他\n另一本 :: 别的答案']);
  const cards = buildCards(docs, chunks, [ids[0]], 'local_compose', 1);
  assert.equal(cards.length, 40);
  cards.forEach((card,i) => {
    assert.equal(card.front, '概念' + i);
    assert.equal(card.back, '说明' + i);
    assert.equal(card.fromNote, true);
    assert.ok(chunks.some(c => c.id === card.chunkId && c.text.includes(raw[i])));
  });
});

test('B2 老学习本有表格但没有最近记录，重新生成失败时原表仍可重开', () => {
  const compare = {id:'old',title:'旧表',provenance:'local_compose',createdAt:1,columns:[],rows:[]};
  const ws = {...createDefaultWorkspace(1),compare};
  const artifacts = generated.retainCurrentArtifact(ws,'compare');
  assert.equal(artifacts.length,1);
  const empty = {...ws,compare:null,artifacts};
  assert.deepEqual(generated.restoreArtifact(empty,artifacts[0]).compare,compare);
});

test('B6 点旧产物按编号恢复，重新编排、序列化与往返切换均不覆盖校对和手写内容', () => {
  for (const kind of ['lecture','compare','outline']) {
    const old = {id:'v1',title:'旧内容',lines:[{readText:'已校对'}],sections:[],rows:[],columns:[]};
    const next = {...old,id:'v2',title:'新内容'};
    const original = {...createDefaultWorkspace(1), [kind]:old,
      artifacts:[{kind,id:'meta1',refId:'v1',provenance:'preset'}]};
    const stored = generated.retainCurrentArtifact(original,kind);
    assert.equal(original.artifacts[0].saved,undefined);
    const ws = JSON.parse(JSON.stringify({...original,[kind]:next,artifacts:[{kind,id:'v2'},...stored]}));
    const restored = generated.restoreArtifact(ws,ws.artifacts[1]);
    assert.deepEqual(restored[kind],old);
    const edited = {...restored,[kind]:{...old,title:'本次校对'}};
    const newer = generated.restoreArtifact(edited,edited.artifacts[0]);
    assert.equal(newer[kind].id,'v2');
    assert.equal(generated.restoreArtifact(newer,newer.artifacts[1])[kind].title,'本次校对');
    assert.equal(generated.restoreArtifact(ws,{kind,id:'早期只有标题'}),null);
    assert.equal(generated.restoreArtifact(ws,{...ws.artifacts[1],kind:'report'}),null);
  }
});

test('B6 串讲不把相邻的笔记卡和表格拼成一句，涉及公式的读法没有源码', async () => {
  const { docs, chunks } = await loadSamples();
  const lecture = buildLectureScript(docs,chunks,docs.map(d=>d.id),'local_compose',100,{notebookId:'nb'});
  assert.ok(lecture?.lines.length);
  for (const line of lecture.lines) {
    assert.doesNotMatch(line.text,/营业盈余 GDP 支出法|中间投入 GDP 收入法|::| ｜ /);
    assert.doesNotMatch(line.readText,/\$|\\(?:frac|operatorname|text)/);
  }
});

test('B6 行内与块公式在朗读时整体替换，原文和用户校对不被改写', () => {
  const expected = '此处有公式，请看原文';
  const text = '获得 $=\\text{获得}-\\text{处置}$。';
  assert.equal(toReadableText(text), '获得' + expected + '。');
  for (const f of ['$$a\n\n+b$$','\\(x+y\\)','\\[E(X)\\]','$P(A|B)$']) {
    assert.equal(toReadableText(f), expected);
    assert.equal(effectiveLineReadText({text:f,readText:f}), expected);
  }
  assert.equal(effectiveLineReadText({text,readText:'请自行查阅',readEdited:true}), '请自行查阅');
  assert.ok(!toReadableText('样品价格 $20。').includes(expected));
});

test('B6 主位固定四格，实验区、示例产物默认可折叠，备份明确，窄屏学习本可点', () => {
  const read = file => readFileSync(new URL('../src/components/' + file + '.tsx', import.meta.url),'utf8');
  const right = read('RightPanel');
  const cells = right.slice(right.indexOf('const CELLS:'),right.indexOf('];',right.indexOf('const CELLS:')));
  assert.deepEqual([...cells.matchAll(/label: '([^']+)'/g)].map(m=>m[1]),['闭卷自测','闪卡','复习提纲','知识图谱']);
  assert.match(right, /<details [^>]*data-experiments/);
  for (const name of ['更多 · 实验','朗读串讲（实验）','对照表','逐页讲义','信息图','视频概览','交互练习','FAQ','简报','带练习报告','学习指南','示例产物']) assert.ok(right.includes(name),name);
  assert.match(read('TopBar'), /data-privacy[\s\S]*?资料保存在这个浏览器里[\s\S]*?先备份学习本/);
  assert.match(read('TopBar'), /data-top-more[\s\S]*?data-open-backup[\s\S]*?备份与恢复/);
  assert.match(read('NotebookSwitcher'),/data-open-backup[\s\S]*?备份与恢复/);
  assert.doesNotMatch(read('TopBar'), /data-mobile-notebook|打开资料面板|打开复习面板/);
  assert.match(read('LeftPanel'), /viewport.width <= 600[\s\S]*?data-mobile-notebook[\s\S]*?<NotebookSwitcher/);
  const shell = readFileSync(new URL('../src/App.tsx', import.meta.url),'utf8');
  assert.match(shell, /className="mobile-tabs"[\s\S]*?data-panel="left"[\s\S]*?data-panel="qa"[\s\S]*?data-panel="right"/);
  assert.doesNotMatch(read('tabs/QaTab'),/你还有 .* 份没读完/);
  assert.match(read('tabs/QaTab'),/qa-overview-line t-meta">\s*收起提问记录\s*<\/summary>/);
  assert.match(read('TopBar'),/data-history[\s\S]+提问记录/);
  assert.match(read('tabs/QaTab'),/data-scope-warning="true"/);
  assert.match(read('tabs/QaTab'),/data-home-import[\s\S]*?onClick=\{pickFiles\}[\s\S]*?选择文件/);
  assert.ok(!read('LeftPanel').includes('doc.chunkCount'));
});
