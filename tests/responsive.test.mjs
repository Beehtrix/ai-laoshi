import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('双主题 21 项颜色令牌与文字/图形对比度检查通过', () => {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'tests', 'check-contrast.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /2 套主题 × 21 项令牌/);
});

test('使用系统苹方与本地黑体，无衬线或等宽字体包、无外部资源', () => {
  const main = read('src/main.tsx');
  const tokens = read('src/styles/tokens.css');
  for (const weight of [400, 500, 600]) {
    assert.ok(main.includes('@fontsource/noto-sans-sc/chinese-simplified-' + weight + '.css'));
  }
  assert.doesNotMatch(main + read('package.json') + read('package-lock.json'), /@fontsource\/(?:noto-serif-sc|jetbrains-mono)/);
  assert.match(tokens, /--font-sans:\s*-apple-system,[^;]*'PingFang SC'[^;]*'Noto Sans SC'[^;]+sans-serif;/);
  assert.doesNotMatch(tokens, /--font-(?:serif|mono)|monospace/);
  assert.match(read('src/styles/base.css'), /font-variant-numeric:\s*tabular-nums;/);

  const files = [
    'index.html',
    'src/main.tsx',
    'src/styles/tokens.css',
    'src/styles/base.css',
    'src/styles/app.css',
  ];
  for (const rel of files) {
    const text = read(rel).replace(/https?:\/\/www\.w3\.org\//g, '');
    assert.doesNotMatch(text, /https?:\/\//, `${rel} 含有外部链接`);
    assert.doesNotMatch(text, /@import\s+(?:url\()?['"]?https?:/, `${rel} 含有外部样式导入`);
  }
});

test('键盘焦点统一 2px 实线强调环，贴边元素使用内收养焦点', () => {
  const base = read('src/styles/base.css');
  const app = read('src/styles/app.css');
  assert.match(base, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);[^}]*outline-offset:\s*2px;/);
  assert.match(base, /\.focus-inset:focus-visible\s*\{[^}]*outline-offset:\s*-2px;/);
  assert.match(
    base,
    /\.input:focus-visible,\s*\.textarea:focus-visible,\s*\.select:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);[^}]*outline-offset:\s*-2px;/,
  );
  assert.match(app, /\.palette-input:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);[^}]*outline-offset:\s*2px;/);
});

test('减弱动态与主题原子切换规则存在', () => {
  const base = read('src/styles/base.css');
  assert.match(base, /html\.theme-switching[\s\S]*?transition:\s*none\s*!important;[\s\S]*?animation:\s*none\s*!important;/);
  assert.match(base, /@media \(prefers-reduced-motion:\s*reduce\)/);
  const reduced = base.match(/@media \(prefers-reduced-motion:\s*reduce\)\s*{\s*\*,\s*\*::before,\s*\*::after\s*{([^}]+)}/)?.[1] ?? '';
  assert.match(reduced, /animation:\s*none\s*!important;/);
  assert.match(reduced, /transition:\s*none\s*!important;/);
  assert.doesNotMatch(reduced, /(?:animation|transition)-duration/);
  assert.match(reduced, /scroll-behavior:\s*auto\s*!important;/);
});

test('全站圆角使用八档令牌，无渐变、毛玻璃或额外硬编码颜色', () => {
  const tokens = read('src/styles/tokens.css');
  for (const [name, size] of Object.entries({ sm: 8, md: 12, card: 16, lg: 18, panel: 28, xl: 24, input: 32, full: 999 })) {
    assert.ok(tokens.includes('--r-' + name + ': ' + size + 'px;'), name);
  }
  for (const rel of ['src/styles/base.css', 'src/styles/app.css', 'src/styles/refine.css']) {
    const css = read(rel);
    for (const match of css.matchAll(/border-radius:\s*([^;]+);/g)) {
      assert.match(match[1], /^(?:0|50%|var\(--r-(?:sm|md|card|lg|panel|xl|input|full)\))(?:\s+(?:0|50%|var\(--r-(?:sm|md|card|lg|panel|xl|input|full)\)))*$/, rel + ' ' + match[0]);
    }
    const mask = 'mask-image: linear-gradient(transparent, currentColor 28px);';
    if (rel.endsWith('/app.css')) assert.ok(css.includes('.qa-scroll {\n  ' + mask));
    assert.doesNotMatch(css.replace(mask,''), /linear-gradient|radial-gradient|conic-gradient|backdrop-filter/, `${rel} 出现禁用视觉效果`);
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, `${rel} 出现令牌之外的硬编码颜色`);
  }
});

test('窄屏、短屏与触控规则齐备，禁用主按钮不使用实底强调色', () => {
  const app = read('src/styles/app.css');
  const base = read('src/styles/base.css');
  assert.match(app, /@media \(max-width: 480px\)\s*\{[\s\S]*?\.top-btn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/);
  assert.match(app, /@media \(max-height: 480px\)\s*\{[\s\S]*?\.qa-textarea\s*\{[^}]*max-height:\s*64px;/);
  assert.match(app, /@media \(pointer: coarse\)\s*\{[\s\S]*?\.drawer-close\s*\{[^}]*min-width:\s*44px;/);
  assert.match(app, /\.left-nb-bar\s*\{/);
  assert.match(app, /\.drawer-close/);
  assert.match(base, /\.btn-primary:disabled\s*\{[^}]*background:\s*var\(--surface\)/);
});
