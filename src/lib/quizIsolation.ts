// R5-2 闭卷隔离守卫：快捷键/搜索键/媒体键拦截、焦点陷阱索引、幂等提交与位置恢复。
// 纯函数便于本地测试；DOM 副作用函数在非浏览器环境下自动跳过。
export const QUIZ_ISOLATION_EVENT = 'xunye:quiz-isolation';

export interface QuizKeyInput {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  editable?: boolean;
}

export interface QuizGlobalKeyDecision {
  blocked: boolean;
  pauseAudio: boolean;
  reason?: 'media-key' | 'find' | 'modifier-shortcut' | 'quick-search';
}

const SAFE_EDIT_KEYS = new Set(['a', 'c', 'v', 'x', 'z', 'y']);

export function isQuizMediaKey(key: string, code?: string): boolean {
  const k = key ?? '';
  const c = code ?? '';
  return (
    k.startsWith('Media') ||
    /^Media[A-Z]/.test(c) ||
    c === 'MediaPlayPause' ||
    c === 'MediaPlay' ||
    c === 'MediaPause' ||
    c === 'MediaStop' ||
    c === 'MediaTrackNext' ||
    c === 'MediaTrackPrevious'
  );
}

// 闭卷期间全局拦截：Ctrl/⌘+K、Ctrl/⌘+F、F3、Alt+1 等组合、快速查找键与媒体播放键。
export function resolveQuizGlobalKey(input: QuizKeyInput): QuizGlobalKeyDecision {
  if (isQuizMediaKey(input.key, input.code)) {
    return { blocked: true, pauseAudio: true, reason: 'media-key' };
  }
  if (input.isComposing || input.keyCode === 229) {
    return { blocked: false, pauseAudio: false };
  }
  const key = (input.key ?? '').toLowerCase();
  const code = input.code ?? '';
  const ctrlOrMeta = Boolean(input.ctrlKey || input.metaKey);
  const hasModifier = ctrlOrMeta || Boolean(input.altKey);
  if (hasModifier) {
    if (
      input.editable &&
      !input.altKey &&
      !input.shiftKey &&
      SAFE_EDIT_KEYS.has(key)
    ) {
      return { blocked: false, pauseAudio: false };
    }
    const isFind =
      !input.altKey &&
      (key === 'f' ||
        key === 'g' ||
        code === 'KeyF' ||
        code === 'KeyG' ||
        key === 'h');
    return {
      blocked: true,
      pauseAudio: false,
      reason: isFind ? 'find' : 'modifier-shortcut',
    };
  }
  if (key === 'f3' || code === 'F3') {
    return { blocked: true, pauseAudio: false, reason: 'find' };
  }
  if (!input.editable && !input.shiftKey && (key === '/' || key === "'" || code === 'Slash')) {
    return { blocked: true, pauseAudio: false, reason: 'quick-search' };
  }
  return { blocked: false, pauseAudio: false };
}

// 闭卷幕布内键盘决策：数字键只产生“选择选项”动作，不存在提交动作。
export interface QuizOverlayKeyInput extends QuizKeyInput {
  stage: 'setup' | 'taking';
  submitted?: boolean;
}

export interface QuizOverlayKeyDecision {
  action: 'allow' | 'block' | 'close' | 'trap-tab' | 'select-digit';
  shiftKey?: boolean;
  digit?: number;
  pauseAudio?: boolean;
  reason?: QuizGlobalKeyDecision['reason'];
}

export function quizDigitOptionIndex(
  key: string,
  code: string | undefined,
  optionCount: number,
): number | null {
  if (!Number.isFinite(optionCount) || optionCount <= 0) return null;
  const c = code ?? '';
  let digit: number | null = null;
  const codeMatch = /^(?:Digit|Numpad)([1-9])$/.exec(c);
  if (codeMatch) digit = Number(codeMatch[1]);
  else if (/^[1-9]$/.test(key ?? '')) digit = Number(key);
  if (digit === null) return null;
  const index = digit - 1;
  return index < Math.trunc(optionCount) ? index : null;
}

export function resolveQuizOverlayKey(input: QuizOverlayKeyInput): QuizOverlayKeyDecision {
  if (input.isComposing || input.keyCode === 229) return { action: 'allow' };
  const global = resolveQuizGlobalKey(input);
  if (global.blocked) {
    return {
      action: 'block',
      pauseAudio: global.pauseAudio,
      reason: global.reason,
    };
  }
  const key = input.key ?? '';
  if (key === 'Escape' || key === 'Esc') return { action: 'close' };
  if (key === 'Tab') return { action: 'trap-tab', shiftKey: Boolean(input.shiftKey) };
  if (input.editable) return { action: 'allow' };
  if (input.stage !== 'taking' || input.submitted) return { action: 'allow' };
  const digit = quizDigitOptionIndex(key, input.code, 9);
  if (digit !== null) return { action: 'select-digit', digit: digit + 1 };
  // Enter、空格与其他字母一律不触发提交，提交只能由独立按钮点击完成
  return { action: 'allow' };
}

export function nextFocusTrapIndex(
  currentIndex: number,
  count: number,
  shiftKey: boolean,
): number {
  if (!Number.isFinite(count) || count <= 0) return -1;
  const total = Math.trunc(count);
  const idx = Number.isFinite(currentIndex) ? Math.trunc(currentIndex) : -1;
  if (idx < 0 || idx >= total) return shiftKey ? total - 1 : 0;
  return (idx + (shiftKey ? -1 : 1) + total) % total;
}

// 幂等提交：同一幂等号只会写入一条自测记录；缺少幂等号的提交直接拒绝。
export function appendQuizAttemptOnce<T extends { idempotencyKey?: string }>(
  attempts: T[],
  attempt: T,
): { attempts: T[]; added: boolean } {
  const key = (attempt.idempotencyKey ?? '').trim();
  if (!key) return { attempts, added: false };
  if (attempts.some((item) => (item.idempotencyKey ?? '').trim() === key)) {
    return { attempts, added: false };
  }
  return { attempts: [attempt, ...attempts], added: true };
}

export interface QuizAudioTargets {
  media?: ArrayLike<{ pause: () => void }> | null;
  speech?: { cancel?: () => void } | null;
  dispatch?: ((eventName: string) => void) | null;
}

export function pauseAllQuizAudio(targets?: QuizAudioTargets): {
  mediaPaused: number;
  speechStopped: boolean;
} {
  let mediaPaused = 0;
  const media =
    targets && 'media' in targets
      ? targets.media
      : typeof document !== 'undefined'
        ? document.querySelectorAll<HTMLMediaElement>('audio, video')
        : null;
  if (media) {
    for (let i = 0; i < media.length; i += 1) {
      const item = media[i];
      try {
        item.pause();
      } catch {
        // 单个媒体元素异常不影响暂停其余音频
      }
      mediaPaused += 1;
    }
  }
  const speech =
    targets && 'speech' in targets
      ? targets.speech
      : typeof window !== 'undefined'
        ? window.speechSynthesis
        : null;
  let speechStopped = false;
  if (speech && typeof speech.cancel === 'function') {
    try {
      speech.cancel();
      speechStopped = true;
    } catch {
      speechStopped = false;
    }
  }
  const dispatch =
    targets && 'dispatch' in targets
      ? targets.dispatch
      : typeof window !== 'undefined' && typeof window.dispatchEvent === 'function'
        ? (name: string) => window.dispatchEvent(new Event(name))
        : null;
  if (dispatch) dispatch(QUIZ_ISOLATION_EVENT);
  return { mediaPaused, speechStopped };
}

export function isQuizIsolationActive(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.documentElement.dataset.quizIsolation === 'true'
  );
}

let isolationCleanup: (() => void) | null = null;

export function enterQuizIsolation(): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.quizIsolation = 'true';
  root.classList.add('quiz-isolation-on');
  pauseAllQuizAudio();
  if (isolationCleanup) return;
  const onPlay = (event: Event) => {
    if (!isQuizIsolationActive()) return;
    const target = event.target as HTMLMediaElement | null;
    try {
      target?.pause?.();
    } catch {
      // 忽略暂停失败
    }
  };
  const onVisibility = () => {
    if (isQuizIsolationActive() && document.visibilityState !== 'visible') {
      pauseAllQuizAudio();
    }
  };
  document.addEventListener('play', onPlay, true);
  document.addEventListener('visibilitychange', onVisibility);
  let restoreSpeak: (() => void) | null = null;
  const speech = typeof window !== 'undefined' ? window.speechSynthesis : null;
  if (speech && typeof speech.speak === 'function') {
    const rawSpeak = speech.speak;
    try {
      speech.speak = function guardedSpeak(utterance: SpeechSynthesisUtterance) {
        if (isQuizIsolationActive()) {
          try {
            speech.cancel();
          } catch {
            // 忽略取消失败
          }
          return;
        }
        rawSpeak.call(speech, utterance);
      };
      restoreSpeak = () => {
        try {
          speech.speak = rawSpeak;
        } catch {
          // 忽略恢复失败
        }
      };
    } catch {
      restoreSpeak = null;
    }
  }
  isolationCleanup = () => {
    document.removeEventListener('play', onPlay, true);
    document.removeEventListener('visibilitychange', onVisibility);
    restoreSpeak?.();
  };
}

export function exitQuizIsolation(): void {
  if (typeof document === 'undefined') return;
  delete document.documentElement.dataset.quizIsolation;
  document.documentElement.classList.remove('quiz-isolation-on');
  isolationCleanup?.();
  isolationCleanup = null;
}

export interface QuizScrollEntry {
  el: { scrollTop: number; scrollLeft: number; isConnected?: boolean };
  top: number;
  left: number;
}

export interface QuizReturnSnapshot {
  winX: number;
  winY: number;
  active: {
    focus?: (options?: { preventScroll?: boolean }) => void;
    isConnected?: boolean;
  } | null;
  scrolls: QuizScrollEntry[];
}

export function captureQuizReturnSnapshot(options?: {
  root?: { querySelectorAll?: (selector: string) => ArrayLike<Element | HTMLElement> } | null;
  win?: { scrollX?: number; scrollY?: number } | null;
  active?: Element | null;
}): QuizReturnSnapshot | null {
  const fallbackRoot =
    typeof document !== 'undefined'
      ? document.querySelector<HTMLElement>('.app-bg')
      : null;
  const root = options?.root !== undefined ? options.root : fallbackRoot;
  if (!root || typeof root.querySelectorAll !== 'function') return null;
  let nodes: ArrayLike<Element | HTMLElement>;
  try {
    nodes = root.querySelectorAll('*');
  } catch {
    return null;
  }
  const scrolls: QuizScrollEntry[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i] as HTMLElement;
    if (!el) continue;
    if (typeof el.closest === 'function' && el.closest('.quiz-curtain')) continue;
    if (
      typeof el.scrollTop === 'number' &&
      typeof el.scrollLeft === 'number' &&
      (el.scrollTop !== 0 || el.scrollLeft !== 0)
    ) {
      scrolls.push({ el, top: el.scrollTop, left: el.scrollLeft });
    }
  }
  const win =
    options?.win !== undefined
      ? options.win
      : typeof window !== 'undefined'
        ? window
        : null;
  let active: QuizReturnSnapshot['active'] = null;
  const rawActive =
    options?.active !== undefined
      ? options.active
      : typeof document !== 'undefined'
        ? document.activeElement
        : null;
  if (rawActive) {
    const activeEl = rawActive as HTMLElement;
    const inQuiz =
      typeof activeEl.closest === 'function' && activeEl.closest('.quiz-curtain');
    if (!inQuiz) active = activeEl;
  }
  return {
    winX: Number(win?.scrollX ?? 0),
    winY: Number(win?.scrollY ?? 0),
    active,
    scrolls,
  };
}

export function restoreQuizReturnSnapshot(
  snapshot: QuizReturnSnapshot | null,
  options?: { win?: { scrollTo?: (x: number, y: number) => void } | null },
): boolean {
  if (!snapshot) return false;
  for (const entry of snapshot.scrolls) {
    if (entry.el.isConnected === false) continue;
    entry.el.scrollTop = entry.top;
    entry.el.scrollLeft = entry.left;
  }
  const win =
    options?.win !== undefined
      ? options.win
      : typeof window !== 'undefined'
        ? window
        : null;
  if (win && typeof win.scrollTo === 'function') {
    try {
      win.scrollTo(snapshot.winX, snapshot.winY);
    } catch {
      // 忽略滚动恢复异常
    }
  }
  if (snapshot.active && snapshot.active.isConnected !== false) {
    if (typeof snapshot.active.focus === 'function') {
      try {
        snapshot.active.focus({ preventScroll: true });
      } catch {
        try {
          snapshot.active.focus();
        } catch {
          // 忽略焦点恢复异常
        }
      }
    }
  }
  return true;
}
