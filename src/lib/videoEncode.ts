// R7-3 本地视频合成：Canvas 分镜帧 + 获准旁白音轨，经浏览器本地 MediaRecorder 输出真实可播放 WebM
// 仅在本机浏览器内完成；不调用在线模型、付费语音或任何网络接口
import { formatVideoTime, validateVideoNarration, videoTimelineEndSec } from './videoOverview.ts';
import type {
  VideoChapter,
  VideoChartStoryboard,
  VideoNarrationInfo,
  VideoOverviewArtifact,
} from './types.ts';

export class VideoEncodeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'VideoEncodeError';
  }
}

export interface EncodeVideoInput {
  artifact: VideoOverviewArtifact;
  narration: { info: VideoNarrationInfo; bytes: ArrayBuffer };
  signal?: AbortSignal;
  onProgress?: (progress: { stage: string; elapsedSec: number; totalSec: number }) => void;
}

export interface EncodeVideoResult {
  blob: Blob;
  mimeType: string;
  fileName: string;
  durationSec: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

function safeFilename(title: string, fallback: string): string {
  const cleaned = String(title ?? '').replace(/[\\/:*?"<>|\s·]+/g, '_').slice(0, 48);
  return cleaned || fallback;
}

function pickRecorderMime(): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  const candidates = [
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4',
  ];
  for (const candidate of candidates) {
    try {
      if (typeof MediaRecorder.isTypeSupported !== 'function' || MediaRecorder.isTypeSupported(candidate)) {
        return candidate;
      }
    } catch {
      // 继续尝试下一个本地容器与编码
    }
  }
  return null;
}

function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const chars = Array.from(String(text ?? ''));
  const lines: string[] = [];
  let current = '';
  for (const ch of chars) {
    const next = current + ch;
    if (current && ctx.measureText(next).width > maxWidth) {
      lines.push(current);
      current = ch;
      if (lines.length >= maxLines) break;
    } else {
      current = next;
    }
  }
  if (lines.length < maxLines && current) lines.push(current);
  if (lines.length === maxLines && lines.join('').length < chars.length) {
    const last = lines[maxLines - 1];
    lines[maxLines - 1] = `${last.slice(0, Math.max(1, last.length - 1))}…`;
  }
  return lines;
}

function drawRoundedPanel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string,
  stroke?: string,
): void {
  ctx.fillStyle = fill;
  ctx.fillRect(x, y, w, h);
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  }
}

function drawBarStoryboard(
  ctx: CanvasRenderingContext2D,
  chart: VideoChartStoryboard,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const items = chart.items.slice(0, 4);
  const max = Math.max(...items.map((item) => Math.abs(item.numericValue ?? 0)), 1);
  const rowH = Math.min(58, Math.floor((h - 50) / Math.max(1, items.length)));
  const labelW = 230;
  const barMax = w - labelW - 150;
  items.forEach((item, i) => {
    const rowY = y + 48 + i * rowH;
    ctx.fillStyle = '#55504A';
    ctx.font = '500 20px "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(item.label.slice(0, 12), x + 16, rowY + 24);
    const value = Math.abs(item.numericValue ?? 0) || 1;
    const barW = Math.max(8, Math.round((value / max) * barMax));
    ctx.fillStyle = i % 2 === 0 ? '#2D5B88' : '#3C7457';
    ctx.fillRect(x + 16 + labelW, rowY + 4, barW, 28);
    ctx.fillStyle = '#1E1C19';
    ctx.font = '600 22px "JetBrains Mono", "Consolas", monospace';
    ctx.fillText(`${item.value} [${item.evidenceIndex}]`, x + 16 + labelW + barW + 10, rowY + 26);
  });
}

function drawCardStoryboard(
  ctx: CanvasRenderingContext2D,
  chart: VideoChartStoryboard,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const items = chart.items.slice(0, 2);
  const cardW = Math.floor((w - 24) / Math.max(1, items.length));
  items.forEach((item, i) => {
    const cx = x + i * (cardW + 24);
    drawRoundedPanel(ctx, cx, y, cardW, h, '#FCFAF5', '#CFC7B8');
    ctx.fillStyle = '#2D5B88';
    ctx.font = '600 18px "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(item.label.slice(0, 16), cx + 18, y + 34);
    ctx.fillStyle = '#1E1C19';
    ctx.font = '400 21px "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
    const lines = wrapCanvasText(ctx, `${item.text} [${item.evidenceIndex}]`, cardW - 36, 4);
    lines.forEach((line, lineIdx) => ctx.fillText(line, cx + 18, y + 72 + lineIdx * 30));
  });
}

export function drawVideoFrame(
  ctx: CanvasRenderingContext2D,
  artifact: VideoOverviewArtifact,
  timeSec: number,
  width: number,
  height: number,
): void {
  const totalSec = Math.max(0.1, videoTimelineEndSec(artifact));
  const clamped = Math.min(Math.max(0, timeSec), totalSec);
  const chapter: VideoChapter =
    artifact.chapters.find((item) => clamped >= item.startSec && clamped < item.endSec) ??
    artifact.chapters[artifact.chapters.length - 1];
  if (!chapter) return;

  ctx.fillStyle = '#F6F3EC';
  ctx.fillRect(0, 0, width, height);
  // 顶栏
  ctx.fillStyle = '#1E1C19';
  ctx.textAlign = 'left';
  ctx.font = '600 30px "Noto Serif SC", "SimSun", serif';
  ctx.fillText(artifact.title.slice(0, 28), 48, 56);
  ctx.font = '500 20px "JetBrains Mono", "Consolas", monospace';
  ctx.textAlign = 'right';
  ctx.fillText(`${formatVideoTime(clamped)} / ${formatVideoTime(totalSec)}`, width - 48, 54);
  ctx.fillStyle = '#E3DDD1';
  ctx.fillRect(48, 76, width - 96, 1);

  // 章节标题
  ctx.textAlign = 'left';
  ctx.fillStyle = '#2D5B88';
  ctx.font = '600 20px "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
  ctx.fillText(`${String(chapter.index).padStart(2, '0')} · ${chapter.kicker.slice(0, 22)}`, 48, 120);
  ctx.fillStyle = '#1E1C19';
  ctx.font = '600 40px "Noto Serif SC", "SimSun", serif';
  ctx.fillText(chapter.title.slice(0, 22), 48, 172);

  // 图表分镜面板
  const chartX = 48;
  const chartY = 204;
  const chartW = width - 96;
  const chartH = 258;
  drawRoundedPanel(ctx, chartX, chartY, chartW, chartH, '#FCFAF5', '#CFC7B8');
  ctx.fillStyle = '#55504A';
  ctx.font = '500 18px "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
  ctx.fillText(`图表分镜 · ${chapter.chart.title.slice(0, 32)}`, chartX + 16, chartY + 30);
  if (chapter.chart.kind === 'bar') {
    drawBarStoryboard(ctx, chapter.chart, chartX, chartY, chartW, chartH);
  } else {
    drawCardStoryboard(ctx, chapter.chart, chartX + 16, chartY + 44, chartW - 32, chartH - 58);
  }

  // 同步中文字幕区
  const activeCue =
    chapter.cues.find((cue) => clamped >= cue.startSec && clamped < cue.endSec) ??
    chapter.cues[chapter.cues.length - 1];
  const subtitleY = 486;
  drawRoundedPanel(ctx, 48, subtitleY, width - 96, 142, '#EFEBE2');
  ctx.fillStyle = '#2D5B88';
  ctx.fillRect(48, subtitleY, 6, 142);
  ctx.fillStyle = '#1E1C19';
  ctx.textAlign = 'left';
  ctx.font = '500 30px "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
  const cueLines = wrapCanvasText(ctx, activeCue?.text ?? chapter.subtitle, width - 150, 2);
  cueLines.forEach((line, i) => ctx.fillText(line, 74, subtitleY + 52 + i * 46));
  ctx.fillStyle = '#55504A';
  ctx.font = '500 17px "JetBrains Mono", "Consolas", monospace';
  ctx.fillText(`同步中文字幕 · 证据角标 [${activeCue?.evidenceIndex ?? chapter.evidenceIndex}]`, 74, subtitleY + 128);

  // 证据来源页脚与进度条
  const evidence = artifact.evidence.find((entry) => entry.index === chapter.evidenceIndex);
  ctx.fillStyle = '#55504A';
  ctx.font = '500 17px "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`来源：${chapter.sourceLabel.slice(0, 72)}`, 48, height - 34);
  ctx.textAlign = 'right';
  ctx.fillText('本地合成 · 未调用在线模型 · 获准旁白音轨', width - 48, height - 34);
  if (evidence) {
    ctx.textAlign = 'left';
    ctx.fillStyle = '#2D5B88';
    ctx.font = '500 14px "JetBrains Mono", "Consolas", monospace';
    ctx.fillText(`revisionId ${evidence.revisionId} · v${evidence.revisionNo}`, 48, height - 12);
  }
  ctx.fillStyle = '#CFC7B8';
  ctx.fillRect(0, height - 5, width, 5);
  ctx.fillStyle = '#2D5B88';
  ctx.fillRect(0, height - 5, Math.round((clamped / totalSec) * width), 5);
}

export async function verifyPlayableVideoBlob(blob: Blob): Promise<{
  ok: boolean;
  width: number;
  height: number;
  durationSec: number;
  reason?: string;
}> {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof Blob === 'undefined'
  ) {
    return { ok: false, width: 0, height: 0, durationSec: 0, reason: '环境不支持视频元数据回验' };
  }
  if (!blob || blob.size < 256) {
    return { ok: false, width: 0, height: 0, durationSec: 0, reason: '视频数据为空' };
  }
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.style.position = 'fixed';
  video.style.left = '-9999px';
  video.style.width = '2px';
  video.style.height = '2px';
  video.src = url;
  let timer = 0;
  try {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      video.addEventListener('loadedmetadata', finish, { once: true });
      video.addEventListener('loadeddata', finish, { once: true });
      video.addEventListener('canplay', finish, { once: true });
      video.addEventListener('error', finish, { once: true });
      timer = window.setTimeout(finish, 5000);
      document.body.appendChild(video);
      try {
        video.load();
      } catch {
        finish();
      }
    });
    const width = video.videoWidth;
    const height = video.videoHeight;
    const durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const ok = width > 0 && height > 0 && video.readyState >= 1;
    return {
      ok,
      width,
      height,
      durationSec,
      ...(ok ? {} : { reason: '浏览器未能读取有效视频尺寸或元数据' }),
    };
  } finally {
    if (timer) window.clearTimeout(timer);
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.remove();
    } catch {
      // 忽略清理异常
    }
    try {
      URL.revokeObjectURL(url);
    } catch {
      // 忽略回收异常
    }
  }
}

export async function encodeVideoOverview(input: EncodeVideoInput): Promise<EncodeVideoResult> {
  const { artifact, narration, signal, onProgress } = input;
  const narrationCheck = validateVideoNarration(narration?.info);
  if (!narrationCheck.ok) {
    throw new VideoEncodeError(narrationCheck.draftReason ?? 'unauthorized_audio', narrationCheck.reason ?? '获准旁白校验未通过');
  }
  if (!narration?.bytes || narration.bytes.byteLength < 44) {
    throw new VideoEncodeError('narration_bytes_missing', '未载入获准旁白的本地音频字节');
  }
  if (
    typeof MediaRecorder === 'undefined' ||
    typeof document === 'undefined' ||
    typeof HTMLCanvasElement === 'undefined' ||
    typeof HTMLCanvasElement.prototype.captureStream !== 'function'
  ) {
    throw new VideoEncodeError('encoder_unavailable', '当前浏览器不支持本地视频合成');
  }
  const mimeType = pickRecorderMime();
  if (!mimeType) {
    throw new VideoEncodeError('encoder_unavailable', '当前浏览器没有可用的本地视频容器');
  }
  const audioWindow = window as typeof window & { webkitAudioContext?: typeof AudioContext };
  const AudioCtor = audioWindow.AudioContext ?? audioWindow.webkitAudioContext;
  if (!AudioCtor) {
    throw new VideoEncodeError('encoder_unavailable', '当前浏览器缺少本地音频解码能力');
  }
  const width = 1280;
  const height = 720;
  const totalSec = Math.max(1.5, Math.round(videoTimelineEndSec(artifact) * 100) / 100);
  let audioCtx: AudioContext | null = null;
  let mediaDest: MediaStreamAudioDestinationNode | null = null;
  let sourceNode: AudioBufferSourceNode | null = null;
  let canvasStream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let timer = 0;
  try {
    audioCtx = new AudioCtor();
    if (audioCtx.state === 'suspended') {
      try {
        await audioCtx.resume();
      } catch {
        // 部分无界面环境保持挂起，仍继续尝试本地音轨编码，失败则走草稿降级
      }
    }
    let decoded: AudioBuffer;
    try {
      decoded = await audioCtx.decodeAudioData(narration.bytes.slice(0));
    } catch {
      throw new VideoEncodeError('encode_failed', '获准旁白音频解码失败，无法合成音轨');
    }
    if (!decoded || decoded.length <= 0) {
      throw new VideoEncodeError('encode_failed', '获准旁白解码后为空');
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new VideoEncodeError('encoder_unavailable', '当前环境缺少 Canvas 绘制能力');
    drawVideoFrame(ctx, artifact, 0, width, height);

    mediaDest = audioCtx.createMediaStreamDestination();
    sourceNode = audioCtx.createBufferSource();
    sourceNode.buffer = decoded;
    sourceNode.connect(mediaDest);

    canvasStream = canvas.captureStream(24);
    const videoTracks = canvasStream.getVideoTracks();
    const audioTracks = mediaDest.stream.getAudioTracks();
    if (videoTracks.length === 0 || audioTracks.length === 0) {
      throw new VideoEncodeError('encoder_unavailable', '无法采集本地视频帧或获准旁白音轨');
    }
    const mixed = new MediaStream([...videoTracks, ...audioTracks]);
    try {
      recorder = new MediaRecorder(mixed, {
        mimeType,
        videoBitsPerSecond: 900_000,
        audioBitsPerSecond: 64_000,
      });
    } catch {
      try {
        recorder = new MediaRecorder(mixed, { mimeType });
      } catch {
        throw new VideoEncodeError('encode_failed', '无法初始化本地视频编码器');
      }
    }
    const chunks: BlobPart[] = [];
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    };
    const stopped = new Promise<void>((resolve, reject) => {
      if (!recorder) {
        resolve();
        return;
      }
      recorder.onstop = () => resolve();
      recorder.onerror = () => reject(new VideoEncodeError('encode_failed', '本地视频编码器报错'));
    });
    const startedAt = performance.now();
    try {
      recorder.start(200);
      sourceNode.start(0, 0, Math.min(decoded.duration || totalSec, totalSec));
    } catch {
      throw new VideoEncodeError('encode_failed', '本地视频编码启动失败');
    }
    let aborted = false;
    await new Promise<void>((resolve) => {
      const tick = () => {
        if (signal?.aborted) {
          aborted = true;
          resolve();
          return;
        }
        const elapsed = (performance.now() - startedAt) / 1000;
        const clamped = Math.min(elapsed, totalSec);
        try {
          drawVideoFrame(ctx, artifact, clamped, width, height);
        } catch {
          // 单帧绘制异常不中断整体录制，最终由可播放回验兜底
        }
        onProgress?.({
          stage: '正在本地合成视频帧与获准旁白音轨',
          elapsedSec: Math.round(clamped * 10) / 10,
          totalSec,
        });
        if (elapsed >= totalSec + 0.2) {
          resolve();
          return;
        }
        timer = window.setTimeout(tick, 100);
      };
      tick();
    });
    if (timer) {
      window.clearTimeout(timer);
      timer = 0;
    }
    try {
      if (recorder.state !== 'inactive') recorder.stop();
    } catch {
      // 忽略停止异常，由后续空数据判定失败
    }
    try {
      sourceNode.stop();
    } catch {
      // 已自然播放完
    }
    await Promise.race([stopped, new Promise<void>((resolve) => window.setTimeout(resolve, 5000))]);
    if (aborted) throw new VideoEncodeError('cancelled', '视频合成已取消');
    if (recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // 忽略
      }
      await Promise.race([stopped, new Promise<void>((resolve) => window.setTimeout(resolve, 1500))]);
    }
    const blob = new Blob(chunks, { type: mimeType });
    if (blob.size < 1024) {
      throw new VideoEncodeError('encode_failed', '本地编码未产生有效视频数据');
    }
    const playable = await verifyPlayableVideoBlob(blob);
    if (!playable.ok) {
      throw new VideoEncodeError('playback_unverified', playable.reason ?? '生成视频未通过真实可播放回验');
    }
    const ext = mimeType.includes('mp4') ? '.mp4' : '.webm';
    const finalType = blob.type || mimeType;
    return {
      blob,
      mimeType: finalType,
      fileName: `${safeFilename(artifact.title, '视频概览')}${ext}`,
      durationSec: totalSec,
      width: playable.width || width,
      height: playable.height || height,
      hasAudio: true,
    };
  } finally {
    if (timer) window.clearTimeout(timer);
    try {
      if (recorder && recorder.state !== 'inactive') recorder.stop();
    } catch {
      // 忽略
    }
    try {
      sourceNode?.stop();
    } catch {
      // 已停止
    }
    try {
      canvasStream?.getTracks().forEach((track) => track.stop());
    } catch {
      // 忽略
    }
    try {
      mediaDest?.stream.getTracks().forEach((track) => track.stop());
    } catch {
      // 忽略
    }
    if (audioCtx) {
      try {
        await audioCtx.close();
      } catch {
        // 忽略关闭异常
      }
    }
  }
}
