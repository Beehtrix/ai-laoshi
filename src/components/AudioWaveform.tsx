import { useCallback, useEffect, useRef } from 'react';
import { formatAudioTime, ratioAtTime, timeAtWaveformRatio } from '../lib/audioTrack';

const BAR_GAP_MIN = 1;

// R6-2 真实波形：仅根据可解码真实音轨的采样峰值绘制，不使用随机数或占位条
export function AudioWaveform({
  peaks,
  durationSec,
  currentTime,
  onSeek,
  label,
  disabled = false,
}: {
  peaks: number[];
  durationSec: number;
  currentTime: number;
  onSeek: (timeSec: number) => void;
  label: string;
  disabled?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const cssWidth = Math.max(120, Math.floor(wrap.clientWidth));
    const cssHeight = 64;
    const dpr = typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1;
    const width = Math.floor(cssWidth * dpr);
    const height = Math.floor(cssHeight * dpr);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    if (!Array.isArray(peaks) || peaks.length === 0 || !(durationSec > 0)) return;
    const computed = getComputedStyle(canvas);
    const accent = computed.getPropertyValue('--accent').trim();
    const control = computed.getPropertyValue('--control').trim();
    const line = computed.getPropertyValue('--line-strong').trim();
    const progress = ratioAtTime(currentTime, durationSec);
    const count = peaks.length;
    const slot = width / count;
    const barWidth = Math.max(1 * dpr, slot - Math.max(BAR_GAP_MIN * dpr, slot * 0.35));
    const centerY = height / 2;
    ctx.fillStyle = line;
    ctx.fillRect(0, Math.floor(centerY) - Math.max(1, Math.floor(dpr / 2)), width, Math.max(1, dpr));
    for (let i = 0; i < count; i += 1) {
      const peak = Math.min(1, Math.max(0, Number.isFinite(peaks[i]) ? peaks[i] : 0));
      const barHeight = Math.max(1 * dpr, peak * (height - 10 * dpr));
      const x = i * slot + (slot - barWidth) / 2;
      const y = centerY - barHeight / 2;
      ctx.fillStyle = i / count <= progress ? accent : control;
      ctx.fillRect(x, y, barWidth, barHeight);
    }
    if (progress > 0) {
      const cursorX = Math.min(width - dpr, Math.max(0, progress * width));
      ctx.fillStyle = accent;
      ctx.fillRect(cursorX, 0, Math.max(1, dpr), height);
    }
  }, [peaks, durationSec, currentTime]);

  useEffect(() => {
    draw();
    if (typeof ResizeObserver === 'undefined' || !wrapRef.current) return undefined;
    const observer = new ResizeObserver(() => draw());
    observer.observe(wrapRef.current);
    const themeObserver =
      typeof MutationObserver !== 'undefined' && typeof document !== 'undefined'
        ? new MutationObserver(() => draw())
        : null;
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => {
      observer.disconnect();
      themeObserver?.disconnect();
    };
  }, [draw]);

  if (!Array.isArray(peaks) || peaks.length === 0 || !(durationSec > 0)) return null;

  const handleSeekByPointer = (clientX: number, rect: DOMRect) => {
    if (disabled || rect.width <= 0) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    onSeek(timeAtWaveformRatio(ratio, durationSec));
  };

  const ratio = ratioAtTime(currentTime, durationSec);
  return (
    <div className="audio-waveform">
      <div
        ref={wrapRef}
        className="audio-waveform-canvas"
        role="slider"
        tabIndex={0}
        aria-label={`${label}（按真实采样峰值绘制，点击或方向键定位真实时间）`}
        aria-valuemin={0}
        aria-valuemax={Number(durationSec.toFixed(2))}
        aria-valuenow={Number(Math.min(durationSec, Math.max(0, currentTime)).toFixed(2))}
        aria-valuetext={`${formatAudioTime(currentTime)} / ${formatAudioTime(durationSec)}`}
        aria-disabled={disabled || undefined}
        onClick={(e) => handleSeekByPointer(e.clientX, e.currentTarget.getBoundingClientRect())}
        onKeyDown={(e) => {
          if (disabled) return;
          let next: number | null = null;
          const step = e.shiftKey ? 10 : 5;
          if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = Math.max(0, currentTime - step);
          if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
            next = Math.min(durationSec, currentTime + step);
          }
          if (e.key === 'Home') next = 0;
          if (e.key === 'End') next = durationSec;
          if (next !== null) {
            e.preventDefault();
            onSeek(timeAtWaveformRatio(ratioAtTime(next, durationSec), durationSec));
          }
        }}
      >
        <canvas ref={canvasRef} className="audio-waveform-graphic" aria-hidden="true" />
      </div>
      <div className="audio-waveform-times t-meta mono" aria-hidden="true">
        <span>{formatAudioTime(currentTime)}</span>
        <span>{formatAudioTime(durationSec)}</span>
      </div>
      <span className="sr-only">
        波形位置 {Math.round(ratio * 100)}%，真实时长 {formatAudioTime(durationSec)}
      </span>
    </div>
  );
}
