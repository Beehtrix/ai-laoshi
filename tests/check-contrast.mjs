#!/usr/bin/env node
// 循页双主题令牌对比度检查：核对 21 项令牌值并验证可用文字/图形配对达到 WCAG 2.2 AA
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKENS_CSS = path.join(ROOT, 'src', 'styles', 'tokens.css');

const EXPECTED = {
  light: {
    '--bg': '#FAF9F9',
    '--surface': '#FFFFFF',
    '--surface-sunken': '#F2F1F1',
    '--surface-hover': '#ECEBEB',
    '--line': '#E8E7E7',
    '--line-strong': '#D4D3D3',
    '--ink': '#1D1D1F',
    '--ink-2': '#4F4F55',
    '--ink-3': '#66666D',
    '--accent': '#2B62D0',
    '--accent-soft': '#E7EEFC',
    '--on-accent': '#FFFFFF',
    '--mark': '#FFF0B3',
    '--mark-strong': '#FFDD66',
    '--mark-edge': '#B88600',
    '--amber': '#7A5200',
    '--weak': '#B93226',
    '--weak-soft': '#FCEAE7',
    '--ok': '#1E7348',
    '--ok-soft': '#E3F4EA',
    '--control': '#85858C',
  },
  dark: {
    '--bg': '#131314',
    '--surface': '#1F1F21',
    '--surface-sunken': '#29292C',
    '--surface-hover': '#303034',
    '--line': '#333337',
    '--line-strong': '#4B4B51',
    '--ink': '#F3F3F5',
    '--ink-2': '#BEBEC5',
    '--ink-3': '#A0A0A8',
    '--accent': '#8DB2FF',
    '--accent-soft': '#263350',
    '--on-accent': '#10141F',
    '--mark': '#4B4018',
    '--mark-strong': '#6C5A16',
    '--mark-edge': '#E2BA3C',
    '--amber': '#F2CB66',
    '--weak': '#FF9C92',
    '--weak-soft': '#452826',
    '--ok': '#84D6A6',
    '--ok-soft': '#1F3B2C',
    '--control': '#8E8E97',
  },
};

const TEXT_PAIRS = [
  ['--ink', '--bg'],
  ['--ink', '--surface'],
  ['--ink', '--surface-sunken'],
  ['--ink', '--surface-hover'],
  ['--ink', '--mark'],
  ['--ink', '--mark-strong'],
  ['--ink', '--accent-soft'],
  ['--ink', '--weak-soft'],
  ['--ink', '--ok-soft'],
  ['--ink-2', '--mark'],
  ['--ink-2', '--accent-soft'],
  ['--ink-2', '--weak-soft'],
  ['--ink-2', '--ok-soft'],
  ['--ink-3', '--bg'],
  ['--ink-3', '--accent-soft'],
  ['--accent', '--surface-hover'],
  ['--weak', '--surface-sunken'],
  ['--ok', '--surface-sunken'],
  ['--weak', '--surface-hover'],
  ['--ok', '--surface-hover'],
  ['--accent', '--weak-soft'],
  ['--accent', '--ok-soft'],
  ['--ink-2', '--bg'],
  ['--ink-2', '--surface'],
  ['--ink-2', '--surface-sunken'],
  ['--ink-2', '--surface-hover'],
  ['--ink-3', '--surface'],
  ['--ink-3', '--surface-sunken'],
  ['--ink-3', '--surface-hover'],
  ['--accent', '--bg'],
  ['--accent', '--surface'],
  ['--accent', '--surface-sunken'],
  ['--accent', '--accent-soft'],
  ['--on-accent', '--accent'],
  ['--amber', '--bg'],
  ['--amber', '--surface'],
  ['--amber', '--mark'],
  ['--weak', '--bg'],
  ['--weak', '--surface'],
  ['--weak', '--weak-soft'],
  ['--ok', '--bg'],
  ['--ok', '--surface'],
  ['--ok', '--ok-soft'],
];

const GRAPHIC_PAIRS = [
  ['--ink', '--surface-hover'],
  ['--ink-3', '--surface-hover'],
  ['--weak', '--bg'],
  ['--accent', '--bg'],
  ['--accent', '--surface-sunken'],
  ['--control', '--surface-hover'],
  ['--control', '--accent-soft'],
  ['--accent', '--surface-hover'],
  ['--accent', '--accent-soft'],
  ['--control', '--bg'],
  ['--control', '--surface'],
  ['--control', '--surface-sunken'],
  ['--accent', '--surface'],
];

function parseThemes(css) {
  const themes = {};
  const blockPattern = /html\[data-theme=['"]?(light|dark)['"]?\]\s*\{([\s\S]*?)\}/g;
  for (const match of css.matchAll(blockPattern)) {
    const theme = match[1];
    const tokens = {};
    const tokenPattern = /(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g;
    for (const tokenMatch of match[2].matchAll(tokenPattern)) {
      tokens[tokenMatch[1]] = tokenMatch[2].toUpperCase();
    }
    themes[theme] = tokens;
  }
  return themes;
}

function luminance(hex) {
  const channels = [1, 3, 5]
    .map((index) => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map((value) =>
      value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4),
    );
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(foreground, background) {
  const first = luminance(foreground);
  const second = luminance(background);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

function fail(message) {
  throw new Error(message);
}

function main() {
  const css = fs.readFileSync(TOKENS_CSS, 'utf8');
  const themes = parseThemes(css);
  let textMin = Infinity, graphicMin = Infinity;
  let textChecks = 0;
  let graphicChecks = 0;

  for (const themeName of ['light', 'dark']) {
    const actual = themes[themeName];
    if (!actual) fail(`缺少主题：${themeName}`);
    const expected = EXPECTED[themeName];
    const expectedNames = Object.keys(expected);
    const actualNames = Object.keys(actual);
    if (actualNames.length !== expectedNames.length || actualNames.length !== 21) {
      fail(
        `主题 ${themeName} 令牌数量应为 21，实际 ${actualNames.length}：${actualNames.join(', ')}`,
      );
    }
    for (const name of expectedNames) {
      if (!(name in actual)) fail(`主题 ${themeName} 缺少令牌 ${name}`);
      if (actual[name] !== expected[name]) {
        fail(
          `主题 ${themeName} 令牌 ${name} 应为 ${expected[name]}，实际 ${actual[name]}`,
        );
      }
    }
    for (const [fg, bg] of TEXT_PAIRS) {
      const ratio = contrastRatio(actual[fg], actual[bg]);
      textMin = Math.min(textMin, ratio);
      textChecks++;
      if (ratio < 4.5) {
        fail(
          `主题 ${themeName} 文字对比度不足：${fg}(${actual[fg]}) on ${bg}(${actual[bg]}) = ${ratio.toFixed(3)}:1 < 4.5:1`,
        );
      }
    }
    for (const [fg, bg] of GRAPHIC_PAIRS) {
      const ratio = contrastRatio(actual[fg], actual[bg]);
      graphicMin = Math.min(graphicMin, ratio);
      graphicChecks++;
      if (ratio < 3) {
        fail(
          `主题 ${themeName} 图形对比度不足：${fg}(${actual[fg]}) on ${bg}(${actual[bg]}) = ${ratio.toFixed(3)}:1 < 3:1`,
        );
      }
    }
  }

  console.log(
    `对比度检查通过：2 套主题 × 21 项令牌；文字配对 ${textChecks} 项（最低 ${textMin.toFixed(3)}:1，≥ 4.5:1），图形配对 ${graphicChecks} 项（最低 ${graphicMin.toFixed(3)}:1，≥ 3:1）。`,
  );
}

try {
  main();
} catch (err) {
  console.error(`对比度检查失败：${err?.message || err}`);
  process.exitCode = 1;
}
