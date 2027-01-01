// R6-2 真实音轨解码与波形峰值：只对可解码真实音频按采样峰值计算，不伪造波形
export const AUDIO_WAVEFORM_BUCKETS = 240;

export interface PcmAudio {
  sampleRate: number;
  channels: number;
  samples: Float32Array;
}

export interface AudioTrackAnalysis {
  durationSec: number;
  sampleRate: number;
  channels: number;
  frameCount: number;
  peaks: number[];
  peakAbs: number;
}

export interface DecodedAudioTrack {
  format: 'wav' | 'browser';
  analysis: AudioTrackAnalysis;
  pcm: PcmAudio;
}

export class AudioDecodeError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AudioDecodeError';
    this.code = code;
  }
}

export interface AudioBufferLike {
  duration: number;
  length: number;
  numberOfChannels: number;
  sampleRate: number;
  getChannelData: (channel: number) => Float32Array;
}

export interface DecodeAudioOptions {
  bucketCount?: number;
  decodeWithAudioBuffer?: (buffer: ArrayBuffer) => Promise<AudioBufferLike>;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function computePeaksFromPcm(
  channels: Float32Array[],
  frameCount: number,
  bucketCount: number = AUDIO_WAVEFORM_BUCKETS,
): { peaks: number[]; peakAbs: number } {
  const safeBuckets = Math.max(1, Math.floor(Number(bucketCount) || AUDIO_WAVEFORM_BUCKETS));
  if (!channels || channels.length === 0 || frameCount <= 0) {
    throw new AudioDecodeError('empty_audio', '音轨没有可解码采样');
  }
  const peaks: number[] = new Array(safeBuckets).fill(0);
  let peakAbs = 0;
  for (let b = 0; b < safeBuckets; b += 1) {
    const start = Math.floor((b * frameCount) / safeBuckets);
    const end = Math.min(
      frameCount,
      Math.max(start + 1, Math.floor(((b + 1) * frameCount) / safeBuckets)),
    );
    let max = 0;
    for (let i = start; i < end && i < frameCount; i += 1) {
      for (let c = 0; c < channels.length; c += 1) {
        const sample = channels[c][i] ?? 0;
        const abs = Math.abs(sample);
        if (abs > max) max = abs;
      }
    }
    const normalized = clamp01(max);
    peaks[b] = normalized;
    if (normalized > peakAbs) peakAbs = normalized;
  }
  return { peaks, peakAbs };
}

interface ParsedWav {
  sampleRate: number;
  channels: number;
  frameCount: number;
  channelData: Float32Array[];
  monoSamples: Float32Array;
}

function readFourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function parseWav(bytes: ArrayBuffer): ParsedWav {
  if (!bytes || bytes.byteLength === 0) {
    throw new AudioDecodeError('empty_audio', '音轨数据为空');
  }
  if (bytes.byteLength < 12) {
    throw new AudioDecodeError('invalid_wav', 'WAV 文件头不完整');
  }
  const view = new DataView(bytes);
  if (readFourCC(view, 0) !== 'RIFF' || readFourCC(view, 8) !== 'WAVE') {
    throw new AudioDecodeError('invalid_wav', '不是有效的 RIFF/WAVE 音频');
  }
  let offset = 12;
  let fmt: {
    format: number;
    channels: number;
    sampleRate: number;
    bitsPerSample: number;
  } | null = null;
  let dataOffset = -1;
  let dataSize = 0;
  while (offset + 8 <= bytes.byteLength) {
    const id = readFourCC(view, offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + size > bytes.byteLength) {
      throw new AudioDecodeError('invalid_wav', 'WAV 数据块被截断');
    }
    if (id === 'fmt ') {
      if (size < 16) throw new AudioDecodeError('invalid_wav', 'WAV 格式块不完整');
      let format = view.getUint16(start, true);
      const channels = view.getUint16(start + 2, true);
      const sampleRate = view.getUint32(start + 4, true);
      const bitsPerSample = view.getUint16(start + 14, true);
      if (format === 0xfffe && size >= 40) {
        const subFormat = view.getUint16(start + 24, true);
        if (subFormat === 1 || subFormat === 3) format = subFormat;
      }
      if (format !== 1 && format !== 3) {
        throw new AudioDecodeError('invalid_wav', '仅支持 PCM 或浮点 WAV');
      }
      if (channels < 1 || channels > 8 || sampleRate < 1000 || sampleRate > 384000) {
        throw new AudioDecodeError('invalid_wav', 'WAV 声道或采样率不合法');
      }
      if (![8, 16, 24, 32].includes(bitsPerSample)) {
        throw new AudioDecodeError('invalid_wav', '不支持的 WAV 位深');
      }
      if (format === 3 && bitsPerSample !== 32) {
        throw new AudioDecodeError('invalid_wav', '浮点 WAV 仅支持 32 位');
      }
      fmt = { format, channels, sampleRate, bitsPerSample };
    } else if (id === 'data' && dataOffset < 0) {
      dataOffset = start;
      dataSize = size;
    }
    offset = start + size + (size % 2);
  }
  if (!fmt) throw new AudioDecodeError('invalid_wav', 'WAV 缺少 fmt 块');
  if (dataOffset < 0) throw new AudioDecodeError('invalid_wav', 'WAV 缺少 data 块');
  if (dataSize <= 0) throw new AudioDecodeError('empty_audio', 'WAV 没有音频采样');
  const bytesPerSample = fmt.bitsPerSample / 8;
  const frameBytes = bytesPerSample * fmt.channels;
  const frameCount = Math.floor(dataSize / frameBytes);
  if (frameCount <= 0) throw new AudioDecodeError('empty_audio', 'WAV 采样帧为空');
  const channelData = Array.from({ length: fmt.channels }, () => new Float32Array(frameCount));
  let cursor = dataOffset;
  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let channel = 0; channel < fmt.channels; channel += 1) {
      let value = 0;
      if (fmt.format === 3) {
        value = view.getFloat32(cursor, true);
      } else if (fmt.bitsPerSample === 8) {
        value = (view.getUint8(cursor) - 128) / 128;
      } else if (fmt.bitsPerSample === 16) {
        value = view.getInt16(cursor, true) / 32768;
      } else if (fmt.bitsPerSample === 24) {
        const b0 = view.getUint8(cursor);
        const b1 = view.getUint8(cursor + 1);
        const b2 = view.getUint8(cursor + 2);
        let int24 = b0 | (b1 << 8) | (b2 << 16);
        if (int24 & 0x800000) int24 |= ~0xffffff;
        value = int24 / 8388608;
      } else {
        value = view.getInt32(cursor, true) / 2147483648;
      }
      channelData[channel][frame] = Number.isFinite(value) ? value : 0;
      cursor += bytesPerSample;
    }
  }
  const monoSamples = new Float32Array(frameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < fmt.channels; channel += 1) {
      sum += channelData[channel][frame];
    }
    monoSamples[frame] = sum / fmt.channels;
  }
  return {
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    frameCount,
    channelData,
    monoSamples,
  };
}

export function decodeWavBytes(
  bytes: ArrayBuffer,
  options: { bucketCount?: number } = {},
): DecodedAudioTrack {
  const parsed = parseWav(bytes);
  const { peaks, peakAbs } = computePeaksFromPcm(
    parsed.channelData,
    parsed.frameCount,
    options.bucketCount ?? AUDIO_WAVEFORM_BUCKETS,
  );
  return {
    format: 'wav',
    analysis: {
      durationSec: parsed.frameCount / parsed.sampleRate,
      sampleRate: parsed.sampleRate,
      channels: parsed.channels,
      frameCount: parsed.frameCount,
      peaks,
      peakAbs,
    },
    pcm: {
      sampleRate: parsed.sampleRate,
      channels: parsed.channels,
      samples: parsed.monoSamples,
    },
  };
}

function isRiffWave(bytes: ArrayBuffer): boolean {
  if (!bytes || bytes.byteLength < 12) return false;
  const view = new DataView(bytes);
  return readFourCC(view, 0) === 'RIFF' && readFourCC(view, 8) === 'WAVE';
}

function analysisFromBrowserBuffer(
  buffer: AudioBufferLike,
  bucketCount: number,
): DecodedAudioTrack {
  const frameCount = buffer.length;
  const channels = Math.max(1, buffer.numberOfChannels);
  if (frameCount <= 0) throw new AudioDecodeError('empty_audio', '解码结果没有音频采样');
  const channelData: Float32Array[] = [];
  for (let c = 0; c < channels; c += 1) {
    channelData.push(buffer.getChannelData(c));
  }
  const monoSamples = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    let sum = 0;
    for (let c = 0; c < channels; c += 1) sum += channelData[c][i] ?? 0;
    monoSamples[i] = sum / channels;
  }
  const { peaks, peakAbs } = computePeaksFromPcm(channelData, frameCount, bucketCount);
  return {
    format: 'browser',
    analysis: {
      durationSec: frameCount / buffer.sampleRate,
      sampleRate: buffer.sampleRate,
      channels,
      frameCount,
      peaks,
      peakAbs,
    },
    pcm: {
      sampleRate: buffer.sampleRate,
      channels,
      samples: monoSamples,
    },
  };
}

export async function decodeAudioBytes(
  bytes: ArrayBuffer,
  contentType: string,
  options: DecodeAudioOptions = {},
): Promise<DecodedAudioTrack> {
  if (!bytes || bytes.byteLength === 0) {
    throw new AudioDecodeError('empty_audio', '音轨数据为空');
  }
  const bucketCount = options.bucketCount ?? AUDIO_WAVEFORM_BUCKETS;
  const mime = (contentType ?? '').toLowerCase();
  if (isRiffWave(bytes) || mime.includes('wav')) {
    if (!isRiffWave(bytes)) throw new AudioDecodeError('invalid_wav', '不是有效的 RIFF/WAVE 音频');
    return decodeWavBytes(bytes, { bucketCount });
  }
  if (typeof options.decodeWithAudioBuffer === 'function') {
    try {
      const buffer = await options.decodeWithAudioBuffer(bytes.slice(0));
      return analysisFromBrowserBuffer(buffer, bucketCount);
    } catch (error) {
      if (error instanceof AudioDecodeError) throw error;
      throw new AudioDecodeError('decode_failed', '音轨无法解码');
    }
  }
  const Ctor =
    typeof globalThis !== 'undefined'
      ? (globalThis as unknown as {
          AudioContext?: new () => {
            decodeAudioData: (data: ArrayBuffer) => Promise<AudioBufferLike>;
            close?: () => Promise<void> | void;
          };
          webkitAudioContext?: new () => {
            decodeAudioData: (data: ArrayBuffer) => Promise<AudioBufferLike>;
            close?: () => Promise<void> | void;
          };
        })
      : undefined;
  const AudioCtor = Ctor?.AudioContext ?? Ctor?.webkitAudioContext;
  if (!AudioCtor) {
    throw new AudioDecodeError('decode_unavailable', '当前环境无法解码该音频格式');
  }
  let context: {
    decodeAudioData: (data: ArrayBuffer) => Promise<AudioBufferLike>;
    close?: () => Promise<void> | void;
  } | null = null;
  try {
    context = new AudioCtor();
    const buffer = await context.decodeAudioData(bytes.slice(0));
    return analysisFromBrowserBuffer(buffer, bucketCount);
  } catch (error) {
    if (error instanceof AudioDecodeError) throw error;
    throw new AudioDecodeError('decode_failed', '音轨无法解码');
  } finally {
    try {
      await context?.close?.();
    } catch {
      // 关闭解码上下文失败不影响解码结果
    }
  }
}

function writeFourCC(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < 4; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

function buildInfoChunk(metadata: { title?: string; comment?: string; software?: string }): Uint8Array {
  const encoder = new TextEncoder();
  const entries: { id: string; value: string }[] = [];
  if (metadata.title) entries.push({ id: 'INAM', value: metadata.title });
  if (metadata.comment) entries.push({ id: 'ICMT', value: metadata.comment });
  if (metadata.software) entries.push({ id: 'ISFT', value: metadata.software });
  const parts: Uint8Array[] = [];
  const infoHeader = encoder.encode('INFO');
  parts.push(infoHeader);
  let total = infoHeader.length;
  for (const entry of entries) {
    const valueBytes = encoder.encode(entry.value);
    const chunk = new Uint8Array(8 + valueBytes.length + 1 + ((valueBytes.length + 1) % 2));
    const view = new DataView(chunk.buffer);
    writeFourCC(view, 0, entry.id);
    view.setUint32(4, valueBytes.length + 1, true);
    chunk.set(valueBytes, 8);
    parts.push(chunk);
    total += chunk.length;
  }
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

export function encodeWavMono(
  samples: Float32Array,
  sampleRate: number,
  metadata: { title?: string; comment?: string; software?: string } = {},
): ArrayBuffer {
  const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(sampleRate) : 8000;
  const pcmBytes = samples.length * 2;
  const info = buildInfoChunk(metadata);
  const infoChunkSize = info.length > 0 ? 8 + info.length + (info.length % 2) : 0;
  const total = 44 + infoChunkSize + pcmBytes;
  const buffer = new ArrayBuffer(total);
  const view = new DataView(buffer);
  writeFourCC(view, 0, 'RIFF');
  view.setUint32(4, total - 8, true);
  writeFourCC(view, 8, 'WAVE');
  writeFourCC(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  let offset = 36;
  if (infoChunkSize > 0) {
    writeFourCC(view, offset, 'LIST');
    view.setUint32(offset + 4, info.length, true);
    new Uint8Array(buffer, offset + 8, info.length).set(info);
    offset += 8 + info.length;
    if (info.length % 2 === 1) offset += 1;
  }
  writeFourCC(view, offset, 'data');
  view.setUint32(offset + 4, pcmBytes, true);
  offset += 8;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, Number.isFinite(samples[i]) ? samples[i] : 0));
    const value = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
    view.setInt16(offset + i * 2, value, true);
  }
  return buffer;
}

function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || samples.length === 0) return samples.slice();
  const ratio = toRate / fromRate;
  const targetLength = Math.max(1, Math.round(samples.length * ratio));
  const out = new Float32Array(targetLength);
  for (let i = 0; i < targetLength; i += 1) {
    const position = i / ratio;
    const index = Math.floor(position);
    const frac = position - index;
    const a = samples[Math.min(samples.length - 1, index)] ?? 0;
    const b = samples[Math.min(samples.length - 1, index + 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export function mergeDecodedTracksToWav(
  tracks: DecodedAudioTrack[],
  metadata: { title?: string; comment?: string; software?: string } = {},
): { bytes: ArrayBuffer; sampleRate: number; durationSec: number } {
  if (!tracks || tracks.length === 0) {
    throw new AudioDecodeError('empty_audio', '没有可合并的音轨');
  }
  const targetRate = tracks[0].pcm.sampleRate;
  const chunks: Float32Array[] = [];
  let totalFrames = 0;
  for (const track of tracks) {
    if (!track.pcm || track.pcm.samples.length === 0) {
      throw new AudioDecodeError('empty_audio', '待合并音轨缺少采样');
    }
    const samples =
      track.pcm.sampleRate === targetRate
        ? track.pcm.samples
        : resampleLinear(track.pcm.samples, track.pcm.sampleRate, targetRate);
    chunks.push(samples);
    totalFrames += samples.length;
  }
  const merged = new Float32Array(totalFrames);
  let cursor = 0;
  for (const chunk of chunks) {
    merged.set(chunk, cursor);
    cursor += chunk.length;
  }
  const bytes = encodeWavMono(merged, targetRate, metadata);
  return { bytes, sampleRate: targetRate, durationSec: totalFrames / targetRate };
}

export function timeAtWaveformRatio(ratio: number, durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  if (!Number.isFinite(ratio)) return 0;
  return clamp01(ratio) * durationSec;
}

export function ratioAtTime(timeSec: number, durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  if (!Number.isFinite(timeSec)) return 0;
  return clamp01(timeSec / durationSec);
}

export function formatAudioTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const total = Math.floor(seconds + 1e-9);
  const minutes = Math.floor(total / 60);
  const remain = total % 60;
  return `${minutes}:${String(remain).padStart(2, '0')}`;
}
