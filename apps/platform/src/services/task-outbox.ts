import { randomUUID } from 'node:crypto';
import type { Db } from '../db/client.js';
import { ReplyUnavailableError, type FeishuPort } from '../feishu/client.js';
import type { Logger } from '../util/logger.js';

interface Pending {
  id: number;
  chat_id: string;
  parent_id: string;
  task_id: string | null;
  question_id: string | null;
  uuid: string;
  text: string;
  attempts: number;
}

/** 与状态更新同事务写入。重试只发送通知，不重新执行业务。 */
export function enqueueReply(
  db: Db, chat: string, parent: string, text: string, task?: string, question?: string,
): void {
  db.prepare('INSERT INTO task_outbox(uuid,chat_id,parent_id,task_id,question_id,text) VALUES(?,?,?,?,?,?)')
    .run(randomUUID(), chat, parent, task ?? null, question ?? null, text);
}

export class TaskOutbox {
  private busy = false;
  constructor(private db: Db, private client: FeishuPort, private logger: Logger) {}

  async drain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      // 同一任务的通知按先后顺序发送。不同任务不受前一条通知退避的影响。
      const pending = this.db.prepare(`SELECT o.* FROM task_outbox o WHERE delivered_at IS NULL AND due_at<=?
        AND EXISTS (SELECT 1 FROM chat_cursors c WHERE c.chat_id=o.chat_id AND c.enabled_at<>0 AND c.synced=1)
        AND NOT EXISTS (SELECT 1 FROM task_outbox p WHERE p.task_id=o.task_id AND p.id<o.id AND p.delivered_at IS NULL)
        ORDER BY id LIMIT 25`).all(Date.now()) as unknown as Pending[];
      for (const row of pending) await this.deliver(row);
    } finally {
      this.busy = false;
    }
  }

  private async deliver(row: Pending): Promise<void> {
    const db = this.db;
    if (row.question_id && !db.prepare('SELECT 1 FROM task_questions WHERE id=? AND closed=0').get(row.question_id)) {
      db.prepare("UPDATE task_outbox SET delivered_at=?,text='' WHERE id=?").run(Date.now(), row.id);
      return;
    }
    try {
      let messageId: string;
      try {
        messageId = await this.client.replyTracked(row.parent_id, row.text, row.uuid);
      } catch (error) {
        if (!(error instanceof ReplyUnavailableError) || !this.client.sendTracked || !row.task_id) throw error;
        // 原消息已撤回时不在主时间线重发正文。
        messageId = await this.client.sendTracked(row.chat_id, `［${row.task_id}］原消息已不可用，请联系发起人核对任务状态。`, row.uuid);
      }
      db.exec('SAVEPOINT delivered');
      try {
        db.prepare("UPDATE task_outbox SET delivered_at=?,message_id=?,text='' WHERE id=?").run(Date.now(), messageId, row.id);
        if (row.question_id) db.prepare('UPDATE task_questions SET reply_id=? WHERE id=?').run(messageId, row.question_id);
        db.exec('RELEASE delivered');
      } catch (error) {
        db.exec('ROLLBACK TO delivered; RELEASE delivered');
        throw error;
      }
    } catch {
      const delay = Math.min(300_000, 1000 * 2 ** row.attempts);
      db.prepare('UPDATE task_outbox SET attempts=attempts+1,due_at=? WHERE id=?').run(Date.now() + delay, row.id);
      this.logger.warn({ id: row.id, attempts: row.attempts + 1 }, '群任务通知稍后重试');
    }
  }
}
