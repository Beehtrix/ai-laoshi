// R7-5 手机视口与键盘避让纯逻辑：可视视口解算、CSS 变量输出、角标浮层夹取
export interface VisualViewportMetrics {
  width: number;
  height: number;
  offsetTop: number;
  offsetLeft: number;
  scale?: number;
}

export interface ViewportFrame {
  height: number;
  offsetTop: number;
  keyboardInset: number;
  keyboardOpen: boolean;
  visual: boolean;
}

export interface PopoverBoundsInput {
  anchorLeft: number;
  anchorTop: number;
  anchorBottom: number;
  viewportWidth: number;
  viewportHeight: number;
  viewportOffsetTop?: number;
  viewportOffsetLeft?: number;
  preferredWidth: number;
  estimatedHeight: number;
  gap?: number;
  margin?: number;
}

export interface PopoverBounds {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  estimatedHeight: number;
  placement: 'below' | 'above';
}

const KEYBOARD_MIN_INSET_PX = 120;

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function resolveViewportFrame(input: {
  layoutWidth: number;
  layoutHeight: number;
  visual?: VisualViewportMetrics | null;
  keyboardThresholdPx?: number;
}): ViewportFrame {
  const layoutHeight = Math.max(1, finiteOr(input.layoutHeight, 1));
  const visual = input.visual;
  const usableVisual =
    Boolean(visual) &&
    typeof visual?.height === 'number' &&
    Number.isFinite(visual.height) &&
    visual.height > 0 &&
    typeof visual?.width === 'number' &&
    Number.isFinite(visual.width) &&
    visual.width > 0;
  if (!usableVisual || !visual) {
    return {
      height: layoutHeight,
      offsetTop: 0,
      keyboardInset: 0,
      keyboardOpen: false,
      visual: false,
    };
  }
  const height = Math.max(1, Math.min(layoutHeight, Math.round(visual.height)));
  const offsetTop = Math.min(
    Math.max(0, Math.round(finiteOr(visual.offsetTop, 0))),
    Math.max(0, layoutHeight - height),
  );
  const keyboardInset = Math.max(0, Math.round(layoutHeight - (offsetTop + height)));
  const threshold = Math.max(1, finiteOr(input.keyboardThresholdPx, KEYBOARD_MIN_INSET_PX));
  return {
    height,
    offsetTop,
    keyboardInset,
    keyboardOpen: keyboardInset >= threshold,
    visual: true,
  };
}

export function formatViewportCssVars(
  frame: ViewportFrame,
): { '--vvh': string; '--vvtop': string; '--kb-inset': string } {
  return {
    '--vvh': `${Math.max(1, Math.round(finiteOr(frame.height, 1)))}px`,
    '--vvtop': `${Math.max(0, Math.round(finiteOr(frame.offsetTop, 0)))}px`,
    '--kb-inset': `${Math.max(0, Math.round(finiteOr(frame.keyboardInset, 0)))}px`,
  };
}

export function computePopoverBounds(input: PopoverBoundsInput): PopoverBounds {
  const viewportWidth = Math.max(1, finiteOr(input.viewportWidth, 1));
  const visibleHeight = Math.max(1, finiteOr(input.viewportHeight, 1));
  const viewportTop = Math.max(0, finiteOr(input.viewportOffsetTop, 0));
  const viewportLeft = Math.max(0, finiteOr(input.viewportOffsetLeft, 0));
  const margin = Math.max(0, finiteOr(input.margin, 12));
  const gap = Math.max(0, finiteOr(input.gap, 8));
  const width = Math.max(120, Math.min(finiteOr(input.preferredWidth, 340), viewportWidth - margin * 2));
  const minLeft = viewportLeft + margin;
  const maxLeft = Math.max(minLeft, viewportLeft + viewportWidth - margin - width);
  const left = Math.min(Math.max(minLeft, finiteOr(input.anchorLeft, minLeft)), maxLeft);
  const boundedTop = viewportTop + margin;
  const boundedBottom = viewportTop + visibleHeight - margin;
  const available = Math.max(1, boundedBottom - boundedTop);
  const estimated = Math.max(1, finiteOr(input.estimatedHeight, 160));
  const anchorTop = finiteOr(input.anchorTop, boundedTop);
  const anchorBottom = finiteOr(input.anchorBottom, anchorTop);
  const belowTop = anchorBottom + gap;
  const belowMax = Math.max(0, boundedBottom - belowTop);
  const canFitBelow = belowMax >= Math.min(estimated, available);
  if (canFitBelow || belowMax >= 96) {
    const clampedTop = Math.min(
      Math.max(boundedTop, belowTop),
      Math.max(boundedTop, boundedBottom - 1),
    );
    const clampedMax = Math.max(1, Math.min(boundedBottom - clampedTop, available));
    return {
      left,
      top: clampedTop,
      width,
      maxHeight: clampedMax,
      estimatedHeight: estimated,
      placement: 'below',
    };
  }
  const aboveBottom = anchorTop - gap;
  const aboveTop = Math.max(boundedTop, aboveBottom - Math.min(estimated, available));
  const aboveMax = Math.max(1, Math.min(aboveBottom - boundedTop, available));
  return {
    left,
    top: aboveTop,
    width,
    maxHeight: aboveMax,
    estimatedHeight: estimated,
    placement: 'above',
  };
}
