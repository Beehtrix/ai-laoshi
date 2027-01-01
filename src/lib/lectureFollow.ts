// R6-3 逐句跟读与后台恢复纯逻辑：真实时间轴、停点定位、翻稿跟随状态与迟到回调守卫
export interface FollowAnalysisLike {
  durationSec: number;
  peaks?: number[];
}

export interface FollowSegmentInput {
  lineIndex: number;
  kind?: 'opening' | 'line';
  partIndex?: number;
  totalParts?: number;
  status?: string;
  analysis?: FollowAnalysisLike | null;
}

export interface TimelineSegment {
  segmentIndex: number;
  kind: 'opening' | 'line';
  lineIndex: number;
  partIndex: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  analyzed: boolean;
  ready: boolean;
}

export interface TimelineLine {
  lineIndex: number;
  startSec: number;
  endSec: number;
  segmentIndexes: number[];
  analyzed: boolean;
  ready: boolean;
}

export interface LectureAudioTimeline {
  segments: TimelineSegment[];
  lines: TimelineLine[];
  totalDurationSec: number;
  analyzedAll: boolean;
  readyCount: number;
}

export interface LineJumpTarget {
  lineIndex: number;
  segmentIndex: number;
  localTimeSec: number;
  ready: boolean;
  analyzed: boolean;
}

export interface TimelineLocation {
  segmentIndex: number;
  lineIndex: number;
  localTimeSec: number;
  globalTimeSec: number;
  atEnd: boolean;
}

export interface PlaybackStopPoint {
  segmentIndex: number;
  lineIndex: number;
  localTimeSec: number;
  globalTimeSec: number;
  atEnd: boolean;
}

function validDuration(analysis?: FollowAnalysisLike | null): number {
  const value = analysis?.durationSec;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function buildLectureAudioTimeline(
  segments: FollowSegmentInput[],
): LectureAudioTimeline {
  const list = Array.isArray(segments) ? segments : [];
  const timelineSegments: TimelineSegment[] = [];
  const lineMap = new Map<number, TimelineLine>();
  let cursor = 0;
  for (let i = 0; i < list.length; i += 1) {
    const segment = list[i];
    const durationSec = validDuration(segment.analysis);
    const analyzed = durationSec > 0;
    const ready = segment.status === 'ready' && analyzed;
    const startSec = cursor;
    const endSec = cursor + durationSec;
    const isOpening = segment.kind === 'opening' || segment.lineIndex < 0;
    const item: TimelineSegment = {
      segmentIndex: i,
      kind: isOpening ? 'opening' : 'line',
      lineIndex: segment.lineIndex,
      partIndex: segment.partIndex ?? 0,
      startSec,
      endSec,
      durationSec,
      analyzed,
      ready,
    };
    timelineSegments.push(item);
    cursor = endSec;
    if (isOpening) continue;
    let line = lineMap.get(segment.lineIndex);
    if (!line) {
      line = {
        lineIndex: segment.lineIndex,
        startSec,
        endSec,
        segmentIndexes: [],
        analyzed: true,
        ready: true,
      };
      lineMap.set(segment.lineIndex, line);
    }
    line.segmentIndexes.push(i);
    line.startSec = Math.min(line.startSec, startSec);
    line.endSec = Math.max(line.endSec, endSec);
    line.analyzed = line.analyzed && analyzed;
    line.ready = line.ready && ready;
  }
  const lines = [...lineMap.values()].sort((a, b) => a.lineIndex - b.lineIndex);
  for (const line of lines) {
    if (line.segmentIndexes.length === 0) {
      line.analyzed = false;
      line.ready = false;
    }
  }
  return {
    segments: timelineSegments,
    lines,
    totalDurationSec: cursor,
    analyzedAll: timelineSegments.length === 0 || timelineSegments.every((segment) => segment.analyzed),
    readyCount: timelineSegments.filter((segment) => segment.ready).length,
  };
}

export function resolveLineJumpTarget(
  timeline: LectureAudioTimeline,
  lineIndex: number,
): LineJumpTarget | null {
  if (!timeline || !Number.isInteger(lineIndex)) return null;
  const line = timeline.lines.find((item) => item.lineIndex === lineIndex);
  if (!line || line.segmentIndexes.length === 0) return null;
  const segmentIndex = line.segmentIndexes[0];
  const segment = timeline.segments[segmentIndex];
  if (!segment) return null;
  return {
    lineIndex,
    segmentIndex,
    localTimeSec: 0,
    ready: line.ready,
    analyzed: line.analyzed,
  };
}

export function globalTimeAtSegmentTime(
  timeline: LectureAudioTimeline,
  segmentIndex: number,
  localTimeSec: number,
): number {
  if (!timeline || !Number.isInteger(segmentIndex)) return 0;
  const segment = timeline.segments[segmentIndex];
  if (!segment) return 0;
  const local = Number.isFinite(localTimeSec)
    ? Math.min(segment.durationSec, Math.max(0, localTimeSec))
    : 0;
  return segment.startSec + local;
}

export function resolveStopPoint(
  timeline: LectureAudioTimeline,
  segmentIndex: number,
  localTimeSec: number,
): PlaybackStopPoint | null {
  if (!timeline || !Number.isInteger(segmentIndex)) return null;
  const segment = timeline.segments[segmentIndex];
  if (!segment) return null;
  const local = Number.isFinite(localTimeSec)
    ? Math.min(segment.durationSec, Math.max(0, localTimeSec))
    : 0;
  return {
    segmentIndex,
    lineIndex: segment.lineIndex,
    localTimeSec: local,
    globalTimeSec: segment.startSec + local,
    atEnd: segment.durationSec > 0 && local >= segment.durationSec - 1e-12,
  };
}

export function locateTimelineAtGlobalTime(
  timeline: LectureAudioTimeline,
  globalTimeSec: number,
): TimelineLocation | null {
  if (!timeline || timeline.segments.length === 0) return null;
  const total = timeline.totalDurationSec;
  if (!(total > 0)) {
    const first = timeline.segments[0];
    return {
      segmentIndex: first.segmentIndex,
      lineIndex: first.lineIndex,
      localTimeSec: 0,
      globalTimeSec: 0,
      atEnd: true,
    };
  }
  const raw = Number.isFinite(globalTimeSec) ? globalTimeSec : 0;
  const time = Math.min(total, Math.max(0, raw));
  if (time >= total - 1e-12) {
    for (let i = timeline.segments.length - 1; i >= 0; i -= 1) {
      const segment = timeline.segments[i];
      if (segment.durationSec > 0) {
        return {
          segmentIndex: segment.segmentIndex,
          lineIndex: segment.lineIndex,
          localTimeSec: segment.durationSec,
          globalTimeSec: total,
          atEnd: true,
        };
      }
    }
  }
  for (const segment of timeline.segments) {
    if (!(segment.durationSec > 0)) continue;
    if (time < segment.endSec - 1e-12) {
      const local = Math.min(segment.durationSec, Math.max(0, time - segment.startSec));
      return {
        segmentIndex: segment.segmentIndex,
        lineIndex: segment.lineIndex,
        localTimeSec: local,
        globalTimeSec: segment.startSec + local,
        atEnd: false,
      };
    }
  }
  const last = timeline.segments[timeline.segments.length - 1];
  return {
    segmentIndex: last.segmentIndex,
    lineIndex: last.lineIndex,
    localTimeSec: last.durationSec,
    globalTimeSec: total,
    atEnd: true,
  };
}

export interface FollowSyncState {
  activeLineIndex: number | null;
  pausedByUser: boolean;
  following: boolean;
}

export function createFollowSyncState(): FollowSyncState {
  return { activeLineIndex: null, pausedByUser: false, following: true };
}

export function setFollowActiveLine(
  state: FollowSyncState,
  lineIndex: number | null,
): FollowSyncState {
  const next = typeof lineIndex === 'number' && Number.isFinite(lineIndex) ? Math.trunc(lineIndex) : null;
  if (next === state.activeLineIndex) return state;
  return { ...state, activeLineIndex: next };
}

export function pauseFollowForUserScroll(
  state: FollowSyncState,
  allowWithoutActiveLine = false,
): FollowSyncState {
  if (state.activeLineIndex === null && !allowWithoutActiveLine) return state;
  if (state.pausedByUser) return state;
  return { ...state, pausedByUser: true, following: false };
}

export function resumeFollowToCurrentLine(state: FollowSyncState): FollowSyncState {
  if (!state.pausedByUser && state.following) return state;
  return { ...state, pausedByUser: false, following: true };
}

export function shouldAutoFollow(state: FollowSyncState): boolean {
  return state.following && !state.pausedByUser && state.activeLineIndex !== null;
}

export function shouldOfferReturnToCurrent(state: FollowSyncState): boolean {
  return state.pausedByUser && state.activeLineIndex !== null;
}

// 只有当前代次的异步回调可以生效；点句跳转、取消、闭卷强停都会让旧回调过期
export class FollowCallbackGuard {
  private epoch = 0;

  begin(): number {
    this.epoch += 1;
    return this.epoch;
  }

  invalidate(): void {
    this.epoch += 1;
  }

  current(): number {
    return this.epoch;
  }

  isCurrent(token: number): boolean {
    return Number.isInteger(token) && token === this.epoch;
  }
}

// 按真实续播分片反查所属逐句稿行号；分片越界或缺失时回退到插话锚点行号
export function resolveResumedLineIndex(
  segments: Array<{ lineIndex?: number }> | null | undefined,
  segmentIndex: number | null | undefined,
  fallbackLineIndex: number,
): number {
  if (
    !Array.isArray(segments) ||
    typeof segmentIndex !== 'number' ||
    !Number.isInteger(segmentIndex) ||
    segmentIndex < 0 ||
    segmentIndex >= segments.length
  ) {
    return fallbackLineIndex;
  }
  const value = segments[segmentIndex]?.lineIndex;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : fallbackLineIndex;
}

export function computeFollowScrollTop(input: {
  scrollTop: number;
  containerTop: number;
  containerBottom: number;
  lineTop: number;
  lineBottom: number;
  stickyHeight: number;
  safeBottom?: number;
}): number | null {
  const safeBottom = input.safeBottom ?? 96;
  const visibleTop = input.containerTop + Math.max(0, input.stickyHeight) + 8;
  const visibleBottom = input.containerBottom - safeBottom;
  if (!(visibleBottom > visibleTop)) return null;
  if (input.lineTop < visibleTop) {
    const target = input.scrollTop + (input.lineTop - visibleTop);
    return Math.max(0, target);
  }
  if (input.lineBottom > visibleBottom) {
    const target = input.scrollTop + (input.lineBottom - visibleBottom);
    return Math.max(0, target);
  }
  return null;
}

export interface InterjectRevealGeometry {
  scrollTop: number;
  maxScroll: number;
  containerTop: number;
  containerBottom: number;
  panelTop: number;
  panelBottom: number;
  inputTop: number;
  inputBottom: number;
  barBottom: number | null;
  controlsTop: number | null;
}

// 按顶部播放条底边与底栏顶边之间的实际可见带定位插话输入框，保证整个输入框位于安全区内
export function computeInterjectRevealScrollTop(
  input: InterjectRevealGeometry,
  padding = 8,
): number {
  const maxScroll = Math.max(0, Number.isFinite(input.maxScroll) ? input.maxScroll : 0);
  const scrollTop = Math.max(
    0,
    Math.min(maxScroll, Number.isFinite(input.scrollTop) ? input.scrollTop : 0),
  );
  const bandTop = Math.max(input.containerTop, input.barBottom ?? input.containerTop);
  const bandBottom = Math.min(input.containerBottom, input.controlsTop ?? input.containerBottom);
  const inputHeight = Math.max(0, input.inputBottom - input.inputTop);
  if (!(bandBottom > bandTop) || inputHeight <= 0) return scrollTop;
  const safePad = Math.max(0, Math.min(padding, Math.max(0, (bandBottom - bandTop - inputHeight) / 2)));
  const inputOffsetTop = input.inputTop - input.panelTop;
  let target = scrollTop + input.panelTop - (bandTop + safePad);
  let inputTopAtTarget = bandTop + safePad + inputOffsetTop;
  const inputBottomAtTarget = inputTopAtTarget + inputHeight;
  if (inputBottomAtTarget > bandBottom - safePad) {
    target += inputBottomAtTarget - (bandBottom - safePad);
    inputTopAtTarget = bandBottom - safePad - inputHeight;
  }
  if (inputTopAtTarget < bandTop + safePad) {
    target -= bandTop + safePad - inputTopAtTarget;
  }
  return Math.max(0, Math.min(maxScroll, target));
}
