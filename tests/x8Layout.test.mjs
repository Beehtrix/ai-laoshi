import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('X8-B 右栏顺序固定：四格研习室 → 待复习 → 最近产物 → 摘录 → 隔日复查', () => {
  const right = read('src/components/RightPanel.tsx');
  const six = right.indexOf('className="six-grid"');
  const review = right.indexOf('aria-label="待复习"');
  const artifacts = right.indexOf('aria-label="最近产物"');
  const excerpts = right.indexOf('aria-label="摘录"');
  const recheck = right.indexOf('aria-label="隔日复查"');
  assert.ok(six > -1 && review > -1 && artifacts > -1 && excerpts > -1 && recheck > -1, '右栏五个区块标记应齐全');
  assert.ok(six < review, '四格研习室应在待复习之前');
  assert.ok(review < artifacts, '待复习应在最近产物之前');
  assert.ok(artifacts < excerpts, '最近产物应在摘录之前');
  assert.ok(excerpts < recheck, '摘录应在隔日复查之前');
  assert.ok(!right.includes('<span className="t-meta">六格</span>'), '六格标题右侧的“六格”标签应去掉');
  assert.ok(!right.includes('data-review-empty') && !right.includes('right-empty-text'));
  assert.match(right, /wrongAnswerIndex.total > 0 \|\| staleWrongGroups.length > 0\) && \(\s*<section[^>]*aria-label="待复习"/);
  assert.match(right, /sortedArtifacts.length > 0 && \(\s*<section[^>]*aria-label="最近产物"/);
  assert.match(right, /sortedExcerpts.length > 0 && \(\s*<section[^>]*aria-label="摘录"/);
  assert.ok(right.includes('reviewRechecks.length > 0 && (') && right.includes('data-review-rechecks="true"'), '隔日复查仅在有任务时整段渲染');
});

test('X8-B 隔离测试记录默认不渲染，仅 ?devtools=1 时渲染', () => {
  const right = read('src/components/RightPanel.tsx');
  assert.ok(right.includes("new URLSearchParams(window.location.search).get('devtools') === '1'"), '应读取网址参数 devtools=1');
  const gate = right.indexOf('{showDevtools && (');
  const section = right.indexOf('data-review-test-records="true"');
  assert.ok(gate > -1 && section > -1, '测试记录区块应被 showDevtools 条件包裹');
  assert.ok(gate < section, '渲染测试记录前必须先判断 showDevtools');
  for (const attr of ['data-review-test-file', 'data-review-test-records', 'data-review-test-export', 'data-review-test-import']) {
    assert.ok(right.includes(attr), `应保留测试记录属性 ${attr}`);
  }
});

test('X8-B 空态主按钮两种状态：空草稿选文件实底，有字且勾选资料时提问实底', () => {
  const qa = read('src/components/tabs/QaTab.tsx');
  assert.ok(qa.includes('把不懂的那道题贴进来'), '应保留空态标题');
  assert.ok(qa.includes('只在你勾选的资料里找依据。能算的直接算，也可以点出处看原文。'), '有资料时应明确依据与计算');
  assert.ok(qa.includes('把讲义或笔记拖进来') && qa.includes('选择文件') && qa.includes('先看示例'));
  assert.match(qa, /data-home-import="true"[^>]*onClick=\{pickFiles\}/);
  assert.ok(qa.includes("qa-file${hasDraft && checkedDocs ? '' : ' btn-primary'}"));
  assert.ok(qa.includes('onClick={() => askSuggestion(text)}') && qa.includes('void askQuestion(text, currentMode)'));
  assert.ok(
    qa.includes("className={`btn qa-send${hasDraft ? ' btn-primary' : ''}`}"),
    '输入框有字时“提问”应变为实底主按钮，示例题退回次要按钮',
  );
  assert.ok(qa.includes('data-qa-empty-sample="true"'), '示例题按钮应保留测试标记');
  assert.ok(qa.includes('data-qa-suggestion='), '三条建议应保留测试属性');
  assert.ok(qa.includes('data-qa-overview-summary="true"'), '资料概览摘要应保留测试属性');
  assert.ok(qa.includes('data-qa-history-count='), '历史计数应保留测试属性');
  assert.ok(qa.includes('data-qa-clear-history="true"'), '清空历史按钮应保留测试属性');
  assert.ok(qa.includes('hasTurns && (') && qa.includes('清空问答历史'), '清空历史按钮只在有历史时渲染');
});

test('X8-B 对照表先显示标题与表格，步骤图收进默认关闭的 details', () => {
  const compare = read('src/components/tabs/CompareTab.tsx');
  const title = compare.indexOf('compare-title');
  const table = compare.indexOf('compare-dim-table');
  const details = compare.indexOf('data-compare-step-details="true"');
  const step = compare.indexOf('<StepDiagram />');
  assert.ok(title > -1 && table > -1 && details > -1 && step > -1, '对照表标题、表格、步骤图与 details 应齐全');
  assert.ok(title < details && table < details, '标题与表格应先于步骤图 details');
  assert.ok(details < step, 'StepDiagram 应位于 details 内部');
  assert.ok(compare.includes('<summary className="t-small compare-step-summary">按步骤看原文</summary>'), 'details 摘要应为“按步骤看原文”');
  const detailsTag = compare.slice(compare.lastIndexOf('<details', details), compare.indexOf('>', details) + 1);
  assert.ok(!/\bopen\b/.test(detailsTag), '步骤图 details 默认应关闭');
});

test('X8-B refine.css：无 !important、无渐变、圆角遵循六档令牌、字号不小于 12px', () => {
  const refine = read('src/styles/refine.css');
  assert.ok(!refine.includes('!important'), 'refine.css 不应出现 !important');
  assert.ok(!/gradient\s*\(/i.test(refine), 'refine.css 不应包含渐变');
  for (const match of refine.matchAll(/border-radius\s*:\s*([^;]+);/g)) {
    const value = match[1].trim();
    assert.doesNotMatch(value, /[\d.]+px/);
    assert.doesNotMatch(value, /var\(--r-(?!(?:sm|md|card|lg|xl|full)\))/);
  }
  for (const match of refine.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g)) {
    assert.ok(Number(match[1]) >= 12, `字号 ${match[1]}px 小于 12px`);
  }
  const main = read('src/main.tsx');
  const appIdx = main.indexOf("import './styles/app.css';");
  const refineIdx = main.indexOf("import './styles/refine.css';");
  assert.ok(appIdx > -1 && refineIdx > appIdx, 'refine.css 应在 app.css 之后引入');
});

test('X8-B 顶栏、学习本、左栏的两行与等宽字体收口', () => {
  const top = read('src/components/TopBar.tsx');
  assert.ok(!top.includes('brand-sub') && !top.includes('status-btn') && !top.includes('top-kbd'));
  assert.ok(top.includes('data-service') && top.includes('data-privacy') && top.includes('data-settings') && read('src/components/SettingsDialog.tsx').includes('data-appearance'));
  assert.match(read('src/components/tabs/QaTab.tsx'), /remaining < 5[\s\S]*?data-qa-service/);
  const switcher = read('src/components/NotebookSwitcher.tsx');
  assert.ok(switcher.includes("total === 1 ? ' sr-only' : ''"), '只有一本时当前本位置应 sr-only');
  assert.ok(switcher.includes('nb-current-pos'), '应保留 .nb-current-pos 类名与文本结构');
  assert.ok(!/<span className="nb-current-pos mono">/.test(switcher), '当前本位置不再整体使用等宽字体');
  const left = read('src/components/LeftPanel.tsx');
  assert.ok(left.includes("formatChars(doc.charCount).split(' ')"), '字数应拆成数字与中文单位');
  assert.ok(left.includes('sr-only doc-version'), 'v1 版本号应以读屏文字保留');
  assert.ok(!left.includes('{doc.source === \'demo\' && <span>演示</span>}'), '每行资料不再重复“演示”');
  assert.ok(left.includes('reader-toolbar') && left.includes('reader-search-toggle') && !left.includes('reader-pin-btn'), '搜索可展开，移除固定分栏按钮');
});
