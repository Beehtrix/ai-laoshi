// 图片只经内存和 Canvas，不把原文件、文件名或 URL 写进工作区。
export const NO_VISION = '现在的 AI 看不了图，请把题目打成文字';
export const NO_PICTURE = '图片已清除，请重新贴图';
const unreadable = '这张图打不开，请截图后再贴';
const tooLarge = '图片太大，请裁掉多余部分再试';
export const imageHint = (n: number) => n
  ? '先识别题目，再对照 ' + n + ' 份资料解答 · 用 2 次'
  : '没勾资料，只靠 AI 解答 · 用 1 次';

export function imageError(status: number, code: string) {
  if (status === 413) return tooLarge;
  if (status === 422) return 'AI 没能读取这张图，请换一张更清楚的';
  if (code === 'images_not_supported') return NO_VISION;
  if (status === 429) return code === 'rate_limited' ? '提问太快，请稍后再试' : '今天的次数已用完';
  if (status === 400) return '图片没发出去，请重新贴图';
  if (status === 401) return '请重新输入内测口令';
  return '没能收到完整回答，请稍后再试';
}

export function splitImageFiles(files: File[]) {
  const images: File[] = [], docs: File[] = [];
  for (const file of files) {
    const photo = file.type.startsWith('image/') || /\.(?:jpe?g|png|webp|gif|heic|heif|avif|bmp)$/i.test(file.name);
    (photo ? images : docs).push(file);
  }
  return { images, docs };
}

export function fitImage(width: number, height: number): [number, number] {
  if (![width,height].every(n => Number.isSafeInteger(n) && n > 0)) throw Error(unreadable);
  if (Math.max(width,height) > 3 * Math.min(width,height)) throw Error('图太长，字会看不清，请截成两张');
  const ratio = Math.min(1, 1300 / Math.sqrt(width * height));
  return [Math.floor(width * ratio), Math.floor(height * ratio)];
}

export async function prepareImage(file: File): Promise<string> {
  if (file.size > 30 * 1024 * 1024) throw Error('单张图片不能超过 30 MB，请裁剪后再试');
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);
  if (!bitmap) throw Error(unreadable);
  const canvas = document.createElement('canvas');
  try {
    let [width,height] = fitImage(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d', {alpha:false});
    if (!ctx) throw Error(unreadable);
    for (let pass=0; pass<6; pass++) {
      canvas.width = width;
      canvas.height = height;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0,0,width,height);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap,0,0,width,height);
      for (const quality of [0.85,0.75,0.65,0.55]) {
        const blob = await new Promise<Blob|null>(resolve => canvas.toBlob(resolve,'image/jpeg',quality));
        if (!blob || blob.type !== 'image/jpeg') throw Error(unreadable);
        if (blob.size > 330000) continue;
        return await new Promise<string>((resolve,reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(Error(unreadable));
          reader.readAsDataURL(blob);
        });
      }
      width = Math.floor(width * 0.85);
      height = Math.floor(height * 0.85);
    }
    throw Error(tooLarge);
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}

export class PhotoMemory {
  #recent = new Map<string,string[]>();
  remember(id: string, urls: string[]) {
    this.#recent.delete(id);
    this.#recent.set(id, [...urls]);
    if (this.#recent.size > 3) this.#recent.delete(this.#recent.keys().next().value!);
  }
  read(id: string) { return this.#recent.get(id); }
  keep(ids:string[]) {
    for(const id of this.#recent.keys())if(!ids.includes(id))this.#recent.delete(id);
  }
  clear() { this.#recent.clear(); }
}
