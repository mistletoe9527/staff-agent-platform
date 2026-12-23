import { z } from 'zod';

export const TASK_WINDOW = 500;
export const CLARIFICATION_MS = 10 * 60 * 1000;
export const TaskStatusSchema = z.enum([
  'CREATED', 'QUEUED', 'RUNNING', 'WAITING_USER', 'WAITING_EXTERNAL',
  'COMPLETED', 'REJECTED', 'EXPIRED', 'FAILED', 'CANCELLED',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;
const key = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/);
const seq = z.number().int().safe().nonnegative();

export const TaskAssignmentSchema = z.object({
  id: key, version: seq, trigger: z.enum(['request', 'answer', 'external', 'deadline', 'cancel', 'followup']),
  creatorId: z.string(), chatId: z.string(), rootMessageId: z.string(),
  startSeq: seq, deadlineSeq: seq, questionId: key.optional(), waitId: key.optional(),
  deadlineAt: seq.max(8_640_000_000_000_000).optional(), invalidatedMessageId: key.optional(),
  hasImages: z.boolean().optional(),
});
export type TaskAssignment = z.infer<typeof TaskAssignmentSchema>;

const lease = { runId: key, leaseId: key, version: seq };
export const TASK_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const TaskImageRequestSchema = z.object({
  ...lease, messageId: key, index: z.number().int().min(1).max(100).default(1), nonce: z.string().uuid(),
}).strict();
export type TaskImageRequest = z.infer<typeof TaskImageRequestSchema>;

/** 只接收常见光栅格式。忽略文件名、资源 URL 和不可靠的 Content-Type。 */
export function taskImageFormat(bytes: Uint8Array): 'png' | 'jpeg' | 'webp' | 'gif' | undefined {
  if (bytes.length < 12 || bytes.length > TASK_IMAGE_MAX_BYTES) return;
  const starts = (s: string, offset = 0) =>
    Array.from(s).every((c, i) => bytes[i + offset] === c.charCodeAt(0));
  if (starts('\x89PNG\r\n\x1a\n')) return 'png';
  if (starts('\xff\xd8\xff')) return 'jpeg';
  if (starts('RIFF') && starts('WEBP', 8)) return 'webp';
  if (starts('GIF87a') || starts('GIF89a')) return 'gif';
}

const write = { ...lease, requestId: key, sessionRef: z.string().max(256).nullable().optional() };
// 唤醒使用设备身份和一次性等待标识，暂停时原运行租约已经释放。
export const TaskActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.enum(['context', 'messages', 'search']), ...lease,
    keyword: z.string().trim().min(1).max(256).optional(), senderId: key.optional(),
    before: seq.optional(), after: seq.optional(), limit: z.number().int().min(1).max(100).optional(),
  }).strict(),
  z.object({
    action: z.enum(['ask', 'progress', 'complete', 'reject', 'fail', 'cancelled', 'expire']), ...write,
    text: z.string().trim().min(1).max(3500), confirmation: z.boolean().optional(),
  }).strict(),
  z.object({ action: z.literal('suspend'), ...write, waitId: key }).strict(),
  z.object({ action: z.enum(['ignore', 'busy', 'cancel']), ...write }).strict(),
  z.object({ action: z.literal('accept'), ...write, messageId: key }).strict(),
  z.object({ action: z.literal('waiting'), waitId: key }).strict(),
  z.object({ action: z.literal('wake'), requestId: key, waitId: key }).strict(),
]);
export type TaskAction = z.infer<typeof TaskActionSchema>;
