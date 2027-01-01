export type ShortcutAction =
  | 'palette'
  | 'theme'
  | 'tab-qa'
  | 'tab-graph'
  | 'tab-notes'
  | 'new-question'
  | 'quiz'
  | 'panel-left'
  | 'panel-center'
  | 'panel-right'
  | 'focus-ask';

export interface ShortcutInput {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  editable?: boolean;
  quizOpen?: boolean;
  paletteOpen?: boolean;
}

export function isImeKeyEvent(input: {
  isComposing?: boolean;
  keyCode?: number;
  key?: string;
  composing?: boolean;
}): boolean {
  return Boolean(
    input.composing ||
      input.isComposing ||
      input.keyCode === 229 ||
      input.key === 'Process',
  );
}

export function shouldSubmitOnEnter(input: {
  key: string;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  composing?: boolean;
}): boolean {
  if (input.key !== 'Enter') return false;
  if (input.shiftKey) return false;
  if (isImeKeyEvent(input)) return false;
  return true;
}

// 全局快捷键解析：闭卷隔离优先、编辑中不抢单键、中文组词期间不触发
export function resolveShortcut(input: ShortcutInput): ShortcutAction | null {
  if (isImeKeyEvent(input)) return null;
  if (input.quizOpen) return null;
  const key = (input.key ?? '').toLowerCase();
  const code = input.code ?? '';
  const ctrlOrMeta = Boolean(input.ctrlKey || input.metaKey);

  if (ctrlOrMeta && !input.altKey && !input.shiftKey) {
    if (key === 'k' || code === 'KeyK') return 'palette';
    return null;
  }
  if (ctrlOrMeta) return null;

  if (input.altKey) {
    if (input.shiftKey) return null;
    if (input.paletteOpen) return null;
    const codeLetter = /^Key([A-Z])$/.exec(code)?.[1];
    const letter = (codeLetter ?? key).toLowerCase();
    if (letter === 'j') return 'theme';
    if (letter === 'q') return 'tab-qa';
    if (letter === 'm') return 'tab-graph';
    if (letter === 'e') return 'tab-notes';
    if (letter === 'n') return 'new-question';
    if (letter === 't') return 'quiz';
    const codeDigit = /^Digit([1-3])$/.exec(code)?.[1];
    const digit = codeDigit ?? key;
    if (digit === '1') return 'panel-left';
    if (digit === '2') return 'panel-center';
    if (digit === '3') return 'panel-right';
    return null;
  }

  if (input.paletteOpen) return null;
  if (!input.editable && !input.shiftKey && key === '/' && (!code || code === 'Slash')) {
    return 'focus-ask';
  }
  return null;
}

// 判断按键是否属于应用快捷键意图（闭卷隔离时据此吞掉默认行为）
export function isShortcutIntent(input: ShortcutInput): boolean {
  return resolveShortcut({ ...input, quizOpen: false, paletteOpen: false }) !== null;
}

export type EscapeLayer =
  | 'palette'
  | 'quiz'
  | 'guided-tour'
  | 'drawer-right'
  | 'reader'
  | 'drawer-left'
  | null;

export interface EscapeInput {
  paletteOpen?: boolean;
  quizOpen?: boolean;
  tourOpen?: boolean;
  drawer?: 'left' | 'right' | null;
  readerOpen?: boolean;
}

// Esc 每次只退最顶层：命令面板 > 闭卷 > 30秒带逛 > 右抽屉 > 原文阅读器 > 左抽屉
export function pickEscapeLayer(input: EscapeInput): EscapeLayer {
  if (input.paletteOpen) return 'palette';
  if (input.quizOpen) return 'quiz';
  if (input.tourOpen) return 'guided-tour';
  if (input.drawer === 'right') return 'drawer-right';
  if (input.readerOpen) return 'reader';
  if (input.drawer === 'left') return 'drawer-left';
  return null;
}

export const shortcutList = [
  ['Ctrl / ⌘ + ,','设置'], ['Ctrl / ⌘ + K','搜索'], ['Alt + J','切换主题'],
  ['Alt + Q','问答'], ['Alt + M','知识图谱'], ['Alt + E','笔记'], ['Alt + N','新问题'],
  ['Alt + T','闭卷自测'], ['Alt + 1 / 2 / 3','资料 / 工作区 / 复习'], ['/','聚焦提问框'],
];
