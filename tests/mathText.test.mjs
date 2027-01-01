import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mathSpans, expandMathRange, normalizeMath, splitMathTextSegments } from '../src/lib/mathText.ts';

test('W2-A 数学边界识别四种写法，跳过货币、反斜杠转义与不闭合标记', () => {
  const equation = ['$$x<1\n\ny>2$$', '$P(A|B)$', '\\(E[X]=\\mu\\)', '\\[\\frac{a}{b}\\]'];
  const text = '前缀 ' + equation.join('，') + ' 若花 $20 或 $30，也要留出 \\$1。';
  const spans = mathSpans(text);
  assert.deepEqual(spans.map(({ start, end }) => text.slice(start, end)), equation);
  assert.deepEqual(spans.map(x => x.display), [true, false, false, true]);
  for (const s of ['$ 2$', '$2 $', '$20 到 $30', '$100$9', '\\$例子\\$', '只写了 $a+b', '只写了 $$x']) {
    assert.equal(mathSpans(s).length, 0, s);
  }
});

test('W2-A 阅读器区间碰到公式即向两端展开，位置为 UTF-16 原文下标', () => {
  const text = '前言😀：$a+b$ 至 \\(x+y\\)。';
  const spans = mathSpans(text, 8);
  const [a,b] = spans;
  assert.equal(a.start, 8 + text.indexOf('$'));
  assert.deepEqual(expandMathRange(spans, a.start + 2, b.start + 2), { start: a.start, end: b.end });
  assert.deepEqual(expandMathRange(spans, a.end, b.start), { start: a.end, end: b.start });
  assert.deepEqual(expandMathRange(spans, 8, a.start), { start: 8, end: a.start });
});

test('W2-A 只归一排版，保留运算顺序、括号、指数、数字和源码位置', () => {
  const raw = '\\[\\left(\\operatorname{Var}(X)\\pm\\mathrm{Y}\\right)\\le\\frac{a}{\\frac{b}{c}}\\]';
  const norm = normalizeMath(raw);
  assert.equal(norm.text, '(Var(X)±Y)≤(a)/((b)/(c))');
  assert.equal(norm.starts.length, norm.text.length);
  assert.equal(norm.ends.length, norm.text.length);
  assert.equal(norm.starts[0], 0);
  assert.equal(norm.ends.at(-1), raw.length);
  assert.equal(normalizeMath('$\\text{产出}\\,\\times\\alpha\\quad\\div\\beta\\ge\\mu$').text, '产出×α÷β≥μ');
  for (const [left, right] of [['$a+b$', '$b+a$'], ['a-b', 'a+b'], ['a^2','a2'], ['a/(b+c)','a/b+c']]) {
    assert.notEqual(normalizeMath(left).text, normalizeMath(right).text);
  }
});

test('V2.6.1 Unified P2-3：行内公式紧邻尾部中文避头标点并入同组防孤立折行，且 UTF-16 偏移与原文 100% 守恒', () => {
  const sample1 = '设 X 与 Y 独立，求 $D(3X - 2Y)$。';
  const segs1 = splitMathTextSegments(sample1);
  const mathSeg1 = segs1.find((s) => s.kind === 'math');
  assert.ok(mathSeg1 && mathSeg1.kind === 'math');
  assert.equal(mathSeg1.display, false);
  assert.equal(mathSeg1.source, '$D(3X - 2Y)$');
  assert.equal(mathSeg1.tail, '。');
  assert.equal(sample1.slice(mathSeg1.start, mathSeg1.end), '$D(3X - 2Y)$');
  assert.equal(
    segs1.map((s) => (s.kind === 'text' ? s.text : s.source + s.tail)).join(''),
    sample1,
  );

  const sample2 = '来自甲厂概率为 $0.665/0.905 \\approx 0.7348$，即“$p \\approx 73.5\\%$”。独立式 $$a+b=c$$。';
  const segs2 = splitMathTextSegments(sample2);
  const mathSegs2 = segs2.filter((s) => s.kind === 'math');
  assert.equal(mathSegs2.length, 3);
  assert.equal(mathSegs2[0].tail, '，');
  assert.equal(mathSegs2[1].tail, '”。');
  assert.equal(mathSegs2[2].display, true);
  assert.equal(mathSegs2[2].tail, '', '块级 display 公式不应吞并后随句号');
  assert.equal(
    segs2.map((s) => (s.kind === 'text' ? s.text : s.source + s.tail)).join(''),
    sample2,
  );
});

test('V2.6.1 Layout Hotfix：带标点行内公式题干切分完整且 CSS 禁 inline-block 收缩盒减宽折两行与 middle 上漂', () => {
  const varianceStem = '已知随机变量 $X$ 与 $Y$ 相互独立，且 $D(X)=4$、$D(Y)=2$，求 $D(3X-2Y)$。';
  const segs = splitMathTextSegments(varianceStem);
  const mathSegs = segs.filter((s) => s.kind === 'math');
  assert.deepEqual(
    mathSegs.map((s) => ({ source: s.source, tail: s.tail, display: s.display })),
    [
      { source: '$X$', tail: '', display: false },
      { source: '$Y$', tail: '', display: false },
      { source: '$D(X)=4$', tail: '、', display: false },
      { source: '$D(Y)=2$', tail: '，', display: false },
      { source: '$D(3X-2Y)$', tail: '。', display: false },
    ],
  );
  assert.equal(
    segs.map((s) => (s.kind === 'text' ? s.text : s.source + s.tail)).join(''),
    varianceStem,
  );

  const appCss = fs.readFileSync(new URL('../src/styles/app.css', import.meta.url), 'utf8');
  const mathKeepMatch = appCss.match(/\.math-keep\s*\{([^}]*)\}/s);
  assert.ok(mathKeepMatch, 'app.css 应包含 .math-keep 规则');
  assert.match(mathKeepMatch[1], /display:\s*inline\s*;/, '.math-keep 必须为 display: inline 以免收缩包裹压窄公式');
  assert.doesNotMatch(mathKeepMatch[1], /inline-block/, '.math-keep 不得设为 inline-block');
  assert.match(mathKeepMatch[1], /white-space:\s*nowrap\s*;/);
  assert.doesNotMatch(
    appCss,
    /\.math-keep\s*>\s*\.math-unit\s*\{[^}]*calc\(100%\s*-/s,
    '不得用 .math-keep > .math-unit calc(100% - ...) 压窄行内公式导致在 = / - 后强制折两行',
  );

  const mathUnitMatch = appCss.match(/\.math-unit\s*\{([^}]*)\}/s);
  assert.ok(mathUnitMatch, 'app.css 应包含 .math-unit 规则');
  assert.match(mathUnitMatch[1], /vertical-align:\s*baseline\s*;/, '行内公式应与中文基线自然对齐，禁止 middle 上漂');
  assert.doesNotMatch(mathUnitMatch[1], /white-space:\s*pre-wrap/, '.math-unit 不得设 pre-wrap 逼迫短公式折行');
});
