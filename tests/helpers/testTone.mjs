// 循页 R6-3 隔离测试音夹具：本项目内原创、确定性合成的 PCM16 单声道 WAV 正弦测试音。
// 许可明确：无任何第三方录音、人声或采样，随循页项目在本地测试中自由使用；仅用于验证真实音轨解码与停点。
export const ISOLATED_TONE_LICENSE =
  '本项目内原创合成隔离测试音（无第三方音频或人声采样），许可明确：仅用于循页本地测试。';

export function makeIsolatedToneWav({
  durationSec = 0.4,
  sampleRate = 8000,
  frequency = 440,
  amplitude = 0.4,
  phase = 0,
} = {}) {
  const frames = Math.max(1, Math.round(durationSec * sampleRate));
  const dataSize = frames * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeAscii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < frames; i += 1) {
    const value =
      Math.sin((2 * Math.PI * frequency * i) / sampleRate + phase) * amplitude;
    const pcm = Math.max(-32768, Math.min(32767, Math.round(value * 32767)));
    view.setInt16(44 + i * 2, pcm, true);
  }
  return buffer;
}

export function makeCorruptWavBytes() {
  // 故意只有 4 字节 RIFF 头，验证坏缓存/坏音轨明确失败
  return new Uint8Array([0x52, 0x49, 0x46, 0x46]).buffer;
}
