import { RunAssignmentSchema, openTaskImage, type TaskImageRequest } from '@staff-agent/shared';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homeDir } from './paths.js';
import type {
  EnrollPollResponse,
  PollResponse,
  PollRequest,
  TaskAction,
  RegisterRequest,
  RegisterResponse,
  RunAssignment,
  RunReportRequest,
  StepInput,
} from '@staff-agent/shared';

/** 平台返回的业务错误。 */
export class PlatformError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'PlatformError';
  }
}

/** 网络层重试次数（仅对幂等请求生效）。 */
const RETRY_ATTEMPTS = 3;
/** 单次请求基础超时（毫秒）。长轮询单独设置。 */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * 平台 HTTP 客户端。
 * 所有请求都是网关主动外连，不需要平台访问本机。
 */
export class PlatformApi {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string | null = null,
  ) {}

  /** 设置/替换设备令牌。只有带 body 的请求才声明 JSON，否则 Fastify 会认为空 body 非法。 */
  private authHeaders(hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (hasBody) headers['content-type'] = 'application/json';
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    return headers;
  }

  /** 按邮箱前缀查询飞书绑定的 open_id；多个匹配时平台固定返回第一个。 */
  async resolveOpenId(email: string): Promise<{ ok: true; openId: string; email: string }> {
    const params = new URLSearchParams({ email });
    return this.request<{ ok: true; openId: string; email: string }>('GET', `/api/bridge/open-id?${params.toString()}`, undefined);
  }

  /** 注册设备，返回绑定码。 */
  async register(request: RegisterRequest): Promise<RegisterResponse> {
    return this.request<RegisterResponse>('POST', '/api/bridge/register', request);
  }

  /** 轮询绑定结果。 */
  async enrollPoll(code: string): Promise<EnrollPollResponse> {
    return this.request<EnrollPollResponse>('POST', '/api/bridge/enroll/poll', { code });
  }

  /**
   * 长轮询接任务。
   * @param payload 状态上报
   * @param signal 中断信号（退出时取消挂起请求）
   */
  async poll(
    payload: PollRequest,
    signal: AbortSignal,
  ): Promise<PollResponse> {
    return this.request<PollResponse>('POST', '/api/bridge/poll', payload, {
      signal,
      timeoutMs: 40_000,
    });
  }

  /** 认领任务。 */
  async ack(runId: string, leaseId: string, timeoutMs?: number): Promise<void> {
    await this.request('POST', `/api/bridge/runs/${encodeURIComponent(runId)}/ack`, { leaseId }, { timeoutMs, retry: !timeoutMs });
  }

  /** 任务动作携带稳定请求 ID。唤醒由本机持久队列负责重投。 */
  async taskAction(taskId: string, body: TaskAction): Promise<Record<string, unknown>> {
    return this.request('POST', `/api/bridge/tasks/${encodeURIComponent(taskId)}/action`, body,
      body.action === 'wake' || body.action === 'waiting' ? { retry: false, timeoutMs: 5_000 } : { timeoutMs: 12_000 });
  }

  /** 图片走独立响应，不写入任务操作回执或步骤日志。 */
  async taskImage(taskId: string, body: TaskImageRequest, signal: AbortSignal): Promise<Uint8Array> {
    const privateKey = await readFile(join(homeDir(), 'task-image-key.pem'), 'utf8').catch(() => {
      throw new PlatformError('本机未配对读图密钥，请改用文字补充', 403, 'IMAGE_NOT_PAIRED');
    });
    const data = await this.request<{ envelope: string }>('POST',
      `/api/bridge/tasks/${encodeURIComponent(taskId)}/image`, body, { signal, timeoutMs: 25_000, retry: false });
    try {
      return await openTaskImage(taskId, body, data.envelope, privateKey);
    } catch {
      throw new PlatformError('图片校验失败，请核对设备配对或改用文字补充', 422, 'INVALID_IMAGE');
    }
  }

  /** 上报步骤。 */
  async steps(runId: string, leaseId: string, steps: StepInput[]): Promise<void> {
    await this.request('POST', `/api/bridge/runs/${encodeURIComponent(runId)}/steps`, { leaseId, steps });
  }

  /** 上报任务终态。 */
  async report(runId: string, body: RunReportRequest): Promise<void> {
    await this.request('POST', `/api/bridge/runs/${encodeURIComponent(runId)}/report`, body);
  }

  /** 通用请求，带重试与超时。 */
  private async request<T = unknown>(
    method: string,
    path: string,
    body: unknown,
    options: { signal?: AbortSignal; timeoutMs?: number; retry?: boolean } = {},
  ): Promise<T> {
    const attempts = options.retry === false ? 1 : RETRY_ATTEMPTS;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? REQUEST_TIMEOUT_MS);
      const onAbort = (): void => controller.abort();
      options.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const response = await fetch(`${this.baseUrl.replace(/\/$/, '')}${path}`, {
          method,
          headers: this.authHeaders(body !== undefined),
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        const text = await response.text();
        const payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        if (!response.ok) {
          // 平台自己的错误放在 error；Fastify 内置错误（400/413 等）真正的原因在 message
          const message = errorMessage(payload, response.status);
          const code = typeof payload.code === 'string' ? payload.code : undefined;
          // 4xx 是业务错误，重试没有意义
          if (response.status >= 400 && response.status < 500) {
            throw new PlatformError(message, response.status, code);
          }
          throw new PlatformError(message, response.status, code);
        }
        return payload as T;
      } catch (error) {
        lastError = error;
        if (error instanceof PlatformError && error.status < 500) throw error;
        if (options.signal?.aborted) throw error;
        if (attempt < attempts) {
          await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
        }
      } finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener('abort', onAbort);
      }
    }
    throw lastError instanceof Error ? lastError : new Error('请求平台失败');
  }
}

/** 从错误响应里拼出可读原因：`error` 是平台业务码，Fastify 的 `message` 才是具体原因。 */
function errorMessage(payload: Record<string, unknown>, status: number): string {
  const parts = [payload.error, payload.message]
    .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    // Fastify 的 error 就是「Bad Request」这种泛化短语，和 message 重复时只留一个
    .filter((part, index, all) => index === 0 || part !== all[0]);
  return parts.length > 0 ? parts.join(': ') : `HTTP ${status}`;
}

/** 判断任务包是否完整（防御性检查，避免平台协议变更导致网关崩溃）。 */
export function isRunAssignment(value: unknown): value is RunAssignment {
  return RunAssignmentSchema.safeParse(value).success;
}
