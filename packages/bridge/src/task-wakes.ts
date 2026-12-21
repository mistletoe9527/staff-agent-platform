import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { TaskActionSchema, TaskAssignmentSchema } from '@staff-agent/shared';
import { PlatformError, type PlatformApi } from './api.js';
import type { BridgeConfig } from './config.js';
import { log } from './log.js';
import { homeDir } from './paths.js';

const eventSchema = z.object({
  taskId: TaskAssignmentSchema.shape.id,
  body: TaskActionSchema.refine(value => value.action === 'wake'),
}).strict();
type Event = z.infer<typeof eventSchema>;

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 仅保存任务、等待与事件标识。不同平台和用户的队列互相隔离。 */
export class WakeOutbox {
  private readonly dir: string;
  private draining = false;

  constructor(private readonly api: Pick<PlatformApi, 'taskAction'>, config: Pick<BridgeConfig, 'platformUrl' | 'agentId'>) {
    this.dir = join(homeDir(), 'wake', hash(JSON.stringify([config.platformUrl, config.agentId])));
  }

  /** 持久化先于请求。CLI 和守护进程若同时投递，由平台按 requestId 去重。 */
  async submit(taskId: string, waitId: string, requestId: string): Promise<Record<string, unknown>> {
    const event = eventSchema.parse({ taskId, body: { action: 'wake', waitId, requestId } });
    const data = JSON.stringify(event);
    const path = join(this.dir, hash(data) + '.json');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = join(this.dir, randomUUID() + '.tmp');
    writeFileSync(temp, data, { mode: 0o600, flag: 'wx', flush: true });
    renameSync(temp, path);
    return this.deliver(event, path);
  }

  private async deliver(event: Event, path: string): Promise<Record<string, unknown>> {
    try {
      const result = await this.api.taskAction(event.taskId, event.body);
      if (result.ok !== true) throw new Error('missing acknowledgement');
      rmSync(path, { force: true });
      return result;
    } catch (error) {
      if (error instanceof PlatformError && error.status < 500 &&
          error.code !== 'WAIT_NOT_REGISTERED' && error.status !== 429 && error.status !== 408) {
        rmSync(path, { force: true });
        throw error;
      }
      return { ok: true, queued: true };
    }
  }

  /** 启动时立即重放，重试不与领任务长轮询互相阻塞。 */
  async drain(): Promise<void> {
    if (this.draining || !existsSync(this.dir)) return;
    this.draining = true;
    try {
      for (const file of readdirSync(this.dir)) {
        if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
        const path = join(this.dir, file);
        try {
          const event = eventSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
          await this.deliver(event, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          log('warn', '待唤醒事件已失效或文件损坏', { file, status: error instanceof PlatformError ? error.status : null });
        }
      }
    } catch {
      log('warn', '读取待唤醒队列失败，请检查网关数据目录权限');
    } finally {
      this.draining = false;
    }
  }
}
