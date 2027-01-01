import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('R6 局部修复：隐藏文件输入固定在视口内，保留导入、键盘与读屏名', () => {
  const css = read('src/styles/app.css');
  const rule = css.match(/\.cards-file-input\s*\{[^}]*\}/)?.[0] ?? '';
  assert.ok(rule, '缺少 .cards-file-input 规则');
  assert.match(rule, /position:\s*fixed;/);
  assert.match(rule, /top:\s*0;/);
  assert.match(rule, /left:\s*0;/);
  assert.doesNotMatch(rule, /position:\s*absolute;/);
  assert.doesNotMatch(rule, /margin:\s*-1px/);

  const right = read('src/components/RightPanel.tsx');
  assert.ok(right.includes('恢复测试记录'));
  assert.ok(right.includes('data-review-test-file'));
  assert.ok(right.includes('aria-label="选择仅测试记录 JSON 文件"'));
  assert.match(right, /testFileRef\.current\??\.click\(\)/);
});

test('R6 局部修复：长稿滚动区成为绝对定位读屏文本的约束块，短屏不撑高整页', () => {
  const css = read('src/styles/app.css');
  const rule = css.match(/\.tab-scroll\s*\{[^}]*\}/)?.[0] ?? '';
  assert.ok(rule, '缺少 .tab-scroll 规则');
  assert.match(rule, /position:\s*relative;/);
  assert.match(rule, /overflow-y:\s*auto;/);
  assert.match(rule, /overflow-x:\s*hidden;/);
  assert.ok(read('src/components/AudioWaveform.tsx').includes('className="sr-only"'));
});

test('R6 局部修复：播放器仅常驻必要控件与合成标识，详情可折叠且不再整体吸顶', () => {
  const player = read('src/components/LectureAudioPlayer.tsx');
  const css = read('src/styles/app.css');
  const playerRule = css.match(/\.lecture-audio-player\s*\{[^}]*\}/)?.[0] ?? '';
  assert.match(playerRule, /position:\s*sticky;/, '保留旧播放器 sticky 守卫以便逐句跟随避让');
  assert.match(css, /\.lecture-audio-player\.details-open\s*\{[^}]*margin-bottom:\s*0;/);
  const detailsRule = css.match(/\.lecture-audio-details\s*\{[^}]*\}/)?.[0] ?? '';
  assert.ok(detailsRule, '缺少 .lecture-audio-details 规则');
  assert.doesNotMatch(detailsRule, /position:\s*(?:sticky|fixed)/);
  assert.ok(player.includes('className={`lecture-audio-player${showControls ? \' has-details\' : \'\'}${detailsExpanded ? \' details-open\' : \'\'}`}'));
  assert.ok(player.includes('</section>\n\n      {showControls && ('), '播放条与详情应为同级节点，避免 sticky 受详情高度限制');
  assert.match(css, /\.lecture-audio-details\[hidden\]\s*\{\s*display:\s*none;/);
  assert.match(css, /\.lecture-interject-trigger\s*\{[^}]*touch-action:\s*manipulation;/);

  assert.ok(player.includes('aria-expanded={detailsExpanded}'));
  assert.ok(player.includes('aria-controls={`lecture-audio-details-'));
  assert.ok(player.includes('hidden={!detailsExpanded}'));
  assert.ok(player.includes("'展开详情'"));
  assert.ok(player.includes("'收起详情'"));
  // 原有真实波形、无音轨降级、合成标识、逐句跟随、闭卷强停与相关操作均保留
  for (const token of [
    '真实采样峰值波形',
    '暂无音轨 · 仅显示脚本与状态',
    'lecture-follow-status',
    '回当前句',
    'QUIZ_ISOLATION_EVENT',
    'AUDIO_SYNTHESIS_DISCLOSURE',
    'AUDIO_SUBTITLE_DISCLOSURE',
    '下载音频',
    '播放倍速',
    '重试本片',
    '回原句',
    '联网补全缺失分片',
    '重新检测语音服务',
    '浏览器本地合成试读',
  ]) {
    assert.ok(player.includes(token), `播放器丢失既有能力：${token}`);
  }
});

test('R6 局部修复：插话指针按下即锁定，松开不重复建支线，保留键盘并处理触摸取消', () => {
  const player = read('src/components/LectureAudioPlayer.tsx');
  assert.ok(player.includes('onPointerDown: handleInterjectPointerDown'));
  assert.ok(player.includes('onClick: handleInterjectClick'));
  assert.ok(player.includes('onPointerCancel: handleInterjectPointerCancel'));
  assert.ok(player.includes('{...interjectTriggerProps}'));
  assert.match(player, /if \(event\.button > 0\) return;/);
  assert.match(player, /if \(event\.detail !== 0\) return;/);
  assert.ok(player.includes('hasPointerCapture'));
  assert.ok(player.includes('releasePointerCapture'));
  assert.ok(player.includes('interjectLockRef.current = true;'));
  assert.match(player, /interjectLockRef\.current \|\|\s*interjectingRef\.current/);
  assert.ok(player.includes('pressedAtMs = monotonicNowMs()'));
  assert.ok(player.includes('onInterject(anchor)'));
  // 键盘激活与读屏仍由按钮原生 click(detail=0) 触发，且播放器不直接触碰麦克风
  for (const forbidden of [
    'getUserMedia',
    'navigator.mediaDevices',
    'MediaRecorder',
    'SpeechRecognition',
    'webkitSpeechRecognition',
  ]) {
    assert.ok(!player.includes(forbidden), `播放器不得出现麦克风调用：${forbidden}`);
  }
});

test('R6 局部修复：展开插话后自动滚入常驻条下方并聚焦，逐句稿与插话独立可达', () => {
  const lecture = read('src/components/tabs/LectureTab.tsx');
  assert.ok(lecture.includes("target.closest('.lecture-audio-player, .lecture-audio-details')"));
  assert.ok(lecture.includes("querySelector<HTMLElement>('.lecture-interject')"));
  assert.ok(lecture.includes("querySelector<HTMLTextAreaElement>('.lecture-interject-input')"));
  assert.ok(lecture.includes("querySelector<HTMLElement>('.lecture-controls')"));
  assert.ok(lecture.includes('computeInterjectRevealScrollTop'));
  assert.ok(lecture.includes('const bandTop = Math.max(cRect.top, barBottom ?? cRect.top);'));
  assert.ok(lecture.includes('const bandBottom = Math.min(cRect.bottom, controlsTop ?? cRect.bottom);'));
  assert.ok(lecture.includes('barBottom: state.barBottom'));
  assert.ok(lecture.includes('controlsTop: state.controlsTop'));
  assert.ok(lecture.includes('verifyAfterLayout'));
  assert.ok(lecture.includes('input.focus({ preventScroll: true })'));
  assert.ok(lecture.includes('interjectSeed?.id'));
  assert.match(lecture, /cont\.scrollTo\(\{ top: target, behavior: 'auto' \}\)/);
  for (const forbidden of [
    'getUserMedia',
    'navigator.mediaDevices',
    'MediaRecorder',
    'SpeechRecognition',
    'webkitSpeechRecognition',
  ]) {
    assert.ok(!lecture.includes(forbidden), `听讲页不得出现麦克风调用：${forbidden}`);
  }
});
