import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveResumedLineIndex } from '../src/lib/lectureFollow.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('R6 插话复修：按真实续播分片反查逐句稿行号，越界回退锚点行', () => {
  const segments = [
    { lineIndex: 0, partIndex: 0 },
    { lineIndex: 0, partIndex: 1 },
    { lineIndex: 1, partIndex: 0 },
    { lineIndex: 2, partIndex: 0 },
  ];
  assert.equal(resolveResumedLineIndex(segments, 1, 0), 0);
  assert.equal(resolveResumedLineIndex(segments, 2, 0), 1);
  assert.equal(resolveResumedLineIndex(segments, 3, 0), 2);
  assert.equal(resolveResumedLineIndex(segments, 99, 2), 2);
  assert.equal(resolveResumedLineIndex(segments, -1, 2), 2);
  assert.equal(resolveResumedLineIndex(null, 0, 2), 2);
  assert.equal(resolveResumedLineIndex([], 0, 2), 2);
});

test('R6 插话复修：回正篇等支线收起与播放器高度稳定后再按真实分片立即定位', () => {
  const lecture = read('src/components/tabs/LectureTab.tsx');
  assert.ok(lecture.includes("import { buildAudioSegments } from '../../lib/lectureAudio';"));
  assert.ok(lecture.includes('resolveResumedLineIndex('));
  assert.ok(lecture.includes('buildAudioSegments(currentLecture)'));
  assert.ok(lecture.includes('resumeSettledTokenRef.current = null;'));
  assert.ok(lecture.includes('const bodyHidden = !body || body.hasAttribute(\'hidden\');'));
  assert.ok(lecture.includes('stableFrames < 2'));
  assert.ok(lecture.includes('scrollToLine(targetLine, \'auto\');'));
  assert.ok(lecture.includes('if (shouldAutoFollow(followStateRef.current))'));
  assert.ok(lecture.includes("const controlsEl = cont.querySelector<HTMLElement>('.lecture-controls');"));
  assert.ok(lecture.includes('safeBottom: controlsHeight > 0 ? controlsHeight + 8 : 96,'));
  assert.ok(lecture.includes('const resumeLocating = Boolean('));
  assert.ok(lecture.includes('requestNow && (!resultNow || resultNow.token !== requestNow.token)'));
  assert.ok(lecture.includes('if (restoring) return;'));
  assert.ok(lecture.includes('!resumeLocating &&'));
  // 旧的“收到恢复回调立刻按锚点行平滑滚动”路径必须移除，否则会按展开支线的旧布局算错位置
  assert.ok(!lecture.includes("window.requestAnimationFrame(() => scrollToLine(anchor.lineIndex, 'smooth'));"));
  // 用户手动翻稿暂停跟随时保留位置与“回当前句”，不强制拉回
  assert.ok(lecture.includes('shouldOfferReturnToCurrent(followState)'));
  assert.ok(lecture.includes('returnToCurrentLine'));
});

test('R6 插话复修：滚动区焦点按真实播放条与底栏高度校正到安全区，保留焦点框', () => {
  const lecture = read('src/components/tabs/LectureTab.tsx');
  assert.ok(lecture.includes('onFocus={handleTabScrollFocus}'));
  assert.ok(lecture.includes('const revealFocusedControl = useCallback('));
  assert.ok(lecture.includes('if (!keyboardFocusRef.current) return;'));
  assert.ok(lecture.includes("if (e.key === 'Tab') keyboardFocusRef.current = true;"));
  assert.ok(lecture.includes("target.closest('.lecture-audio-player, .lecture-controls, .lecture-interject-input')"));
  assert.ok(lecture.includes("cont.querySelector<HTMLElement>('.lecture-audio-player')"));
  assert.ok(lecture.includes("cont.querySelector<HTMLElement>('.lecture-controls')"));
  assert.ok(lecture.includes('const topBound = Math.max('));
  assert.ok(lecture.includes('const bottomBound = Math.min('));
  assert.ok(lecture.includes('const pad = 6;'));
  assert.ok(lecture.includes('const safeTop = topBound + pad;'));
  assert.ok(lecture.includes('const safeBottom = bottomBound - pad;'));
  assert.ok(lecture.includes("cont.scrollTo({ top: next, behavior: 'auto' });"));
  const base = read('src/styles/base.css');
  assert.match(base, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);[^}]*outline-offset:\s*2px;/s);
  // 键盘与读屏语义不得删减
  assert.ok(lecture.includes('aria-label="朗读串讲稿逐句列表"'));
  assert.ok(lecture.includes('aria-current={current ? \'true\' : undefined}'));
});
