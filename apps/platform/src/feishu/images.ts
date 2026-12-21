import type { Readable } from 'node:stream';
import { TASK_IMAGE_MAX_BYTES, taskImageFormat } from '@staff-agent/shared';

export class InvalidImageError extends Error {}

/** 不信任资源的类型和长度声明，下载过程也执行上限，确保异常流及时关闭。 */
export async function readImageStream(stream: Readable, size?: unknown): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const timer = setTimeout(() => stream.destroy(new Error('下载图片超时')), 12_000);
  try {
    if (Number(size) > TASK_IMAGE_MAX_BYTES) throw new InvalidImageError();
    for await (const part of stream) {
      const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
      total += bytes.length;
      if (total > TASK_IMAGE_MAX_BYTES) throw new InvalidImageError();
      chunks.push(bytes);
    }
    const image = Buffer.concat(chunks, total);
    if (!taskImageFormat(image)) throw new InvalidImageError();
    return image;
  } finally {
    clearTimeout(timer);
    stream.destroy();
  }
}
