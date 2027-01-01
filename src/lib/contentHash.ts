// 正文内容指纹：不含文件名与来源 id，因此改名同内容也能在本册识别为重复
export function sourceContentHash(readerText: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const source = `${readerText.length}\u0000${readerText}`;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  const a = (h1 >>> 0).toString(16).padStart(8, '0');
  const b = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${a}${b}`;
}

export const stemFingerprint=(stem:string)=>sourceContentHash(stem.trim().replace(/\r\n?/g,'\n'));
