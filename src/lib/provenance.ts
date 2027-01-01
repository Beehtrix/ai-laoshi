import type { ArtifactMeta, ProvenanceKind } from './types';

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function formatDate(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatDateTime(ts: number): string {
  const d = new Date(ts);
  return `${formatDate(ts)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function provenanceLabel(
  kind: ProvenanceKind,
  opts?: { createdAt?: number; model?: string },
): string {
  switch (kind) {
    case 'preset':
      return `预制演示${opts?.createdAt ? ` · ${formatDate(opts.createdAt)}` : ''}`;
    case 'live_ai':
      return `AI 生成${opts?.model ? ` · ${opts.model}` : ''}`;
    case 'local_compose':
      return '本地摘录编排（非 AI）';
    case 'local_retrieval':
      return '本地原文检索';
    case 'calc':
      return '受控计算';
    case 'handwritten':
      return '手写';
    case 'excerpt':
      return '原文摘录';
  }
}

// 导出和旧数据继续使用原身份名，界面只展示用户需要识别的来源。
export function displayProvenance(kind: ProvenanceKind, opts?: { createdAt?: number; model?: string }): string {
  if (kind === 'preset') return opts?.createdAt ? `示例（${formatDate(opts.createdAt)}）` : '示例';
  if (kind === 'calc') return '按原数据算出';
  if (kind === 'local_compose') return '由本机整理';
  if (kind === 'local_retrieval') return '资料原句';
  return provenanceLabel(kind, opts);
}

export function displayArtifactTitle(artifact: Pick<ArtifactMeta, 'kind' | 'title'>): string {
  if (artifact.kind === 'lecture') return artifact.title.replace(/^双人听讲/, '朗读串讲（实验）');
  if (artifact.kind === 'exercise') return artifact.title.replace(/^受控交互练习/, '交互练习');
  return artifact.title;
}

export function provenanceTagClass(kind: ProvenanceKind): string {
  switch (kind) {
    case 'live_ai':
      return 'tag tag-accent';
    case 'preset':
      return 'tag tag-outline';
    case 'handwritten':
      return 'tag tag-sunken';
    case 'excerpt':
      return 'tag tag-sunken';
    case 'calc':
      return 'tag tag-sunken';
    case 'local_compose':
      return 'tag tag-sunken';
    case 'local_retrieval':
      return 'tag tag-sunken';
  }
}

export function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}
