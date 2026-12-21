import type { SQLOutputValue } from 'node:sqlite';
import type { Db } from '../db/client.js';
import { sha256 } from '../util/hash.js';
import type { Logger } from '../util/logger.js';
import type { FeishuPort, IncomingMessage } from './client.js';

const REORDER_MS = 1_500;
const DAY = 86_400_000;

// 每个部署仅绑定一个自建应用。seq 为 NULL 的消息已持久化，尚在排序或补拉中。
// synced=0 等待同步，1 可用，-1 表示已确认的顺序存在冲突，需要人工核验。
export const CHAT_STREAM_V7_SQL = `
CREATE TABLE chat_cursors (
  chat_id TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0,
  synced INTEGER NOT NULL DEFAULT 0, enabled_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL DEFAULT 0, last_id TEXT NOT NULL DEFAULT ''
);
CREATE TABLE chat_messages (
  chat_id TEXT NOT NULL, message_id TEXT NOT NULL, seq INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  parent_id TEXT, root_id TEXT, thread_id TEXT,
  sender_id TEXT NOT NULL, message_type TEXT NOT NULL, text TEXT NOT NULL,
  mentions TEXT NOT NULL, mentioned_bot INTEGER NOT NULL, answer_digest TEXT,
  revoked INTEGER NOT NULL, live INTEGER NOT NULL,
  PRIMARY KEY(chat_id, message_id), UNIQUE(chat_id, seq)
);
CREATE INDEX chat_pending ON chat_messages(chat_id, created_at, message_id) WHERE seq IS NULL;
CREATE INDEX chat_history ON chat_messages(chat_id, sender_id, seq);
CREATE INDEX chat_old ON chat_messages(created_at);
CREATE TABLE chat_recalls (
  chat_id TEXT NOT NULL, message_id TEXT NOT NULL, observed_at INTEGER NOT NULL,
  PRIMARY KEY(chat_id, message_id)
);
`;

export interface StoredMessage extends IncomingMessage {
  seq: number;
  parentId: string | null;
  rootId: string | null;
  createdAt: number;
  updatedAt: number;
  revoked: boolean;
  imageCount?: number;
  imageDigest?: string;
}

// NULL 表示从 v7 升级后尚未核对过的历史行，不将图片本身或可下载的 key 写入库。
export const CHAT_IMAGE_SQL = `
ALTER TABLE chat_messages ADD COLUMN image_count INTEGER;
ALTER TABLE chat_messages ADD COLUMN image_digest TEXT;
CREATE INDEX task_image_messages ON chat_messages(chat_id,seq) WHERE image_count>0 AND revoked=0;
`;
export const CHAT_STREAM_SQL = CHAT_STREAM_V7_SQL + CHAT_IMAGE_SQL;

function imageDigest(message: IncomingMessage): string | null {
  return message.imageKeys?.length ? sha256(JSON.stringify(message.imageKeys)) : null;
}

/** 飞书有时只更新消息元数据。忽略更新标志前，同时核对身份、正文、引用、指派和有序图片。 */
export function sameMessage(original: StoredMessage, current: IncomingMessage): boolean {
  return current.chatId === original.chatId && current.messageId === original.messageId &&
    current.senderOpenId === original.senderOpenId && current.createdAt === original.createdAt &&
    current.messageType === original.messageType && current.text === original.text &&
    (current.parentId ?? null) === original.parentId && (current.rootId ?? null) === original.rootId &&
    current.threadId === original.threadId && current.mentionedBot === original.mentionedBot &&
    JSON.stringify(current.mentionedOpenIds) === JSON.stringify(original.mentionedOpenIds) &&
    (original.imageDigest ?? null) === imageDigest(current);
}

interface Cursor {
  seq: number;
  synced: number;
  enabled_at: number;
  checked_at: number;
  last_at: number;
  last_id: string;
}

function cursor(db: Db, chatId: string): Cursor | undefined {
  return db.prepare('SELECT * FROM chat_cursors WHERE chat_id=?').get(chatId) as Cursor | undefined;
}

export function currentSeq(db: Db, chatId: string): number {
  return cursor(db, chatId)?.seq ?? 0;
}

export function isSynced(db: Db, chatId: string): boolean {
  return cursor(db, chatId)?.synced === 1;
}

type Row = Record<string, SQLOutputValue>;

function toMessage(row: Row): StoredMessage {
  return {
    chatType: 'group', chatId: String(row.chat_id), messageId: String(row.message_id),
    seq: Number(row.seq), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    parentId: row.parent_id as string | null, rootId: row.root_id as string | null,
    threadId: row.thread_id as string | null, senderOpenId: String(row.sender_id),
    messageType: String(row.message_type), text: String(row.text),
    ...(row.image_count && { imageCount: Number(row.image_count), imageDigest: String(row.image_digest) }),
    mentionedOpenIds: JSON.parse(String(row.mentions)) as string[],
    mentionedBot: !!row.mentioned_bot, revoked: !!row.revoked,
  };
}

export function getMessage(db: Db, chatId: string, messageId: string): StoredMessage | null {
  const row = db.prepare('SELECT * FROM chat_messages WHERE chat_id=? AND message_id=? AND seq IS NOT NULL AND revoked=0 AND answer_digest IS NULL')
    .get(chatId, messageId);
  return row ? toMessage(row) : null;
}

export function readMessages(db: Db, chatId: string, opts: {
  before?: number; after?: number; limit: number; keyword?: string; senderId?: string;
}): StoredMessage[] {
  const values: (string | number)[] = [chatId, opts.after ?? 0, opts.before ?? Number.MAX_SAFE_INTEGER];
  let sql = 'SELECT * FROM chat_messages WHERE chat_id=? AND revoked=0 AND answer_digest IS NULL AND seq>? AND seq<?';
  if (opts.senderId) {
    sql += ' AND sender_id=?';
    values.push(opts.senderId);
  }
  if (opts.keyword) {
    sql += ' AND instr(lower(text), lower(?))>0';
    values.push(opts.keyword);
  }
  return db.prepare(sql + ' ORDER BY seq DESC LIMIT ?').all(...values, Math.min(500, Math.max(0, opts.limit))).map(toMessage);
}

interface Options {
  db: Db;
  client: FeishuPort;
  logger: Logger;
  chatIds: string[];
  retentionDays?: number;
  /** 这两个回调必须同步执行。任务和群游标一起提交，重启后不重复派单。 */
  onMessage: (message: StoredMessage) => void;
  onInvalidate?: (message: StoredMessage) => void;
}

function atomic(db: Db, work: () => void): void {
  db.exec('SAVEPOINT stream_write');
  try {
    work();
    db.exec('RELEASE stream_write');
  } catch (e) {
    db.exec('ROLLBACK TO stream_write; RELEASE stream_write');
    throw e;
  }
}

/** 群维度的持久化输入。长连接收件与历史补拉都先进入同一个去重表。 */
export class ChatStream {
  private readonly groups: Set<string>;
  private readonly db: Db;
  private readonly retentionMs: number;
  private timer?: NodeJS.Timeout;
  private connection = 0;
  private lastSync = 0;
  private activeSync?: Promise<void>;
  private checkingChat?: string;

  constructor(private readonly opts: Options) {
    this.groups = new Set(opts.chatIds);
    this.db = opts.db;
    this.retentionMs = (opts.retentionDays ?? 7) * DAY;
    this.pause();
    this.purge();
    // 重新启用一个曾退出白名单的群时，停用期间的 @ 只能作为背景，不能补派。
    for (const row of this.db.prepare('SELECT chat_id FROM chat_cursors WHERE enabled_at<>0').all()) {
      const chatId = String(row.chat_id);
      if (this.groups.has(chatId)) continue;
      this.db.prepare('UPDATE chat_cursors SET enabled_at=0 WHERE chat_id=?').run(chatId);
      this.db.prepare('UPDATE chat_messages SET live=0 WHERE chat_id=? AND seq IS NULL').run(chatId);
    }
    const add = this.db.prepare(`INSERT INTO chat_cursors(chat_id,enabled_at) VALUES(?,?)
      ON CONFLICT(chat_id) DO UPDATE SET enabled_at=excluded.enabled_at WHERE enabled_at=0`);
    for (const chatId of this.groups) add.run(chatId, Date.now());
  }

  private pause(): void {
    this.connection++;
    this.activeSync = undefined;
    this.checkingChat = undefined;
    this.db.exec('UPDATE chat_cursors SET synced=0 WHERE synced=1');
  }

  start(): void {
    if (this.timer || !this.groups.size) return;
    const { client } = this.opts;
    client.onRecall?.((chat, id) => this.recall(chat, id));
    client.onConnectionChange?.(connected => {
      if (!this.timer) return;
      if (connected) void this.sync();
      else this.pause();
    });
    this.timer = setInterval(() => {
      try {
        this.flush();
        if (client.connectionState() === 'connected' && Date.now() - this.lastSync > 60_000) void this.sync();
      } catch {
        this.opts.logger.error({}, '群消息提交异常，保留待处理记录');
      }
    }, 500);
    this.timer.unref();
    if (client.connectionState() === 'connected') void this.sync();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.pause();
  }

  accept(message: IncomingMessage): void {
    if (!this.groups.has(message.chatId) || message.chatType !== 'group' || !message.senderOpenId ||
        !message.messageId || message.messageType === 'system') return;
    const enabled = cursor(this.db, message.chatId)?.enabled_at ?? Infinity;
    this.stage(message, (message.createdAt ?? Date.now()) >= enabled);
  }

  /** 返回值表示本次补拉是否增加了待排序消息或使已有证据失效。 */
  private stage(message: IncomingMessage, live: boolean): boolean {
    const { chatId, messageId } = message;
    const at = message.createdAt ?? Date.now();
    const updated = message.updatedAt ?? at;
    const existing = this.db.prepare('SELECT * FROM chat_messages WHERE chat_id=? AND message_id=?')
      .get(chatId, messageId);
    if (message.revoked) {
      this.recall(chatId, messageId);
      if (existing) return !existing.revoked;
    }
    if (existing?.revoked) return false;
    // 历史补拉可能包含账户绑定消息。保留其计数，禁止落下绑定码或再次触发绑定。
    const binding = message.mentionedBot && /^\d{6}$/.test(message.text.replace(/@_user_\d+|@_all/g, '').trim());
    const count = message.imageKeys?.length ?? 0;
    const digest = imageDigest(message);
    if (existing) {
      const original = toMessage(existing);
      if (existing.image_count === null && !existing.answer_digest && !message.edited && !binding &&
          sameMessage({ ...original, imageDigest: digest ?? undefined }, message)) {
        this.db.prepare('UPDATE chat_messages SET image_count=?,image_digest=? WHERE chat_id=? AND message_id=?')
          .run(count, digest, chatId, messageId);
        return false;
      }
      const edited = message.edited && (!existing.live || !sameMessage(original, message) ||
        this.isConfirmation(chatId, messageId));
      const changedImages = existing.image_count !== null && digest !== existing.image_digest;
      if (binding || edited || changedImages || (updated > Number(existing.updated_at) && message.text !== existing.text)) {
        // 编辑不重发指令，也不将事后修改的正文写回已冻结的证据。
        this.invalidate(chatId, messageId, false);
        return true;
      }
      return false;
    }
    const hidden = binding || message.revoked || message.edited ||
      this.db.prepare('SELECT 1 FROM chat_recalls WHERE chat_id=? AND message_id=?').get(chatId, messageId);
    this.db.prepare(`INSERT INTO chat_messages
      (chat_id,message_id,created_at,updated_at,parent_id,root_id,thread_id,sender_id,message_type,
       text,mentions,mentioned_bot,revoked,live,image_count,image_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(chatId, messageId, at, updated, message.parentId ?? null, message.rootId ?? null, message.threadId,
        message.senderOpenId, message.messageType, hidden ? '' : message.text,
        hidden ? '[]' : JSON.stringify(message.mentionedOpenIds), Number(message.mentionedBot), hidden ? 1 : 0, live ? 1 : 0,
        hidden ? 0 : count, hidden ? null : digest);
    return true;
  }

  private isConfirmation(chatId: string, messageId: string): boolean {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_questions'").get()) return false;
    return !!this.db.prepare(`SELECT 1 FROM task_questions q JOIN tasks t ON q.task_id=t.id
      WHERE q.confirmation=1 AND q.answer_id=? AND t.chat_id=?`).get(messageId, chatId);
  }

  recall(chatId: string, messageId: string): void {
    if (this.groups.has(chatId)) this.invalidate(chatId, messageId, true);
  }

  private invalidate(chatId: string, messageId: string, recalled: boolean): void {
    atomic(this.db, () => {
      // revoked 表示隐藏正文。只有真实撤回才留撤回记录，先编辑再撤回也应取消根任务。
      const firstRecall = recalled && this.db.prepare('INSERT OR IGNORE INTO chat_recalls VALUES(?,?,?)')
        .run(chatId, messageId, Date.now()).changes === 1;
      const row = this.db.prepare(`UPDATE chat_messages SET revoked=1,text='',mentions='[]',image_count=0,image_digest=NULL
        WHERE chat_id=? AND message_id=? AND (revoked=0 OR ?=1) RETURNING *`).get(chatId, messageId, Number(firstRecall));
      if (row?.seq) this.opts.onInvalidate?.({ ...toMessage(row), revoked: recalled });
    });
  }

  /** 群巡检覆盖仍在使用的回答；单任务执行前只核实授权问题，避免将闲聊当作授权。 */
  private answerIds(chatId: string, taskId?: string): Set<string> {
    // 消息池可单独初始化，此时还没有任务证据。
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_questions'").get()) return new Set();
    const rows = this.db.prepare(`SELECT DISTINCT q.answer_id FROM tasks t
      JOIN task_questions q ON q.task_id=t.id
      WHERE t.chat_id=? AND t.status IN ('CREATED','QUEUED','RUNNING','WAITING_USER','WAITING_EXTERNAL')
      AND q.answer_id IS NOT NULL AND (? IS NULL OR (t.id=? AND q.confirmation=1))`)
      .all(chatId, taskId ?? null, taskId ?? null);
    return new Set(rows.map(row => String(row.answer_id)));
  }

  private async checkAnswer(chatId: string, id: string, generation: number): Promise<boolean> {
    const stored = this.db.prepare(`SELECT * FROM chat_messages WHERE chat_id=? AND message_id=?
      AND seq IS NOT NULL AND revoked=0`).get(chatId, id);
    if (!stored) return false;
    const original = toMessage(stored);
    const { client } = this.opts;
    if (!client.getHistoryMessage) throw new Error('缺少消息核验接口');
    const current = await client.getHistoryMessage(chatId, id);
    if (generation !== this.connection) return false;
    if (current && (current.messageId !== id || current.chatId !== chatId ||
        current.senderOpenId !== original.senderOpenId || current.createdAt !== original.createdAt)) {
      throw new Error('消息身份不符');
    }
    if (!current || current.revoked) {
      this.recall(chatId, id);
      return false;
    }
    const changed = stored.answer_digest
      ? answerDigest(id, current.text, imageDigest(current)) !== stored.answer_digest
      : !sameMessage(original, current);
    if ((current.edited && (stored.answer_digest || this.isConfirmation(chatId, id))) ||
        changed || current.messageType !== original.messageType) {
      this.invalidate(chatId, id, false);
      return false;
    }
    return !!this.db.prepare('SELECT 1 FROM chat_messages WHERE chat_id=? AND message_id=? AND revoked=0')
      .get(chatId, id);
  }

  /** 不恢复被删正文。核验期间若断线、任务变更或查询失败，本次均不允许执行。 */
  async verifyTask(taskId: string): Promise<boolean> {
    const generation = this.connection;
    try {
      const lookup = this.db.prepare(`SELECT chat_id,version FROM tasks WHERE id=?
        AND status IN ('CREATED','QUEUED','RUNNING','WAITING_USER','WAITING_EXTERNAL')`);
      const task = lookup.get(taskId);
      if (!task) return false;
      const chatId = String(task.chat_id);
      if (!this.groups.has(chatId) || !isSynced(this.db, chatId)) return false;
      for (const id of this.answerIds(chatId, taskId)) {
        if (!await this.checkAnswer(chatId, id, generation)) return false;
      }
      return generation === this.connection && isSynced(this.db, chatId) && lookup.get(taskId)?.version === task.version;
    } catch {
      this.opts.logger.warn({ taskId }, '暂时无法核验任务确认消息');
      return false;
    }
  }

  /** 短暂等待乱序事件。已有游标之前的新消息不得更改已派发任务的 500 条边界。 */
  flush(now = Date.now()): void {
    for (const chatId of this.groups) {
      if (this.checkingChat !== chatId && isSynced(this.db, chatId)) this.commitBatch(chatId, now);
    }
  }

  private commitBatch(chatId: string, now: number): boolean {
    const state = cursor(this.db, chatId)!;
    if (state.synced === -1) return false;
    const pending = this.db.prepare(`SELECT * FROM chat_messages WHERE chat_id=? AND seq IS NULL
      AND created_at<=? ORDER BY created_at,message_id LIMIT 1000`).all(chatId, now - REORDER_MS);
    if (!pending.length) return false;
    const first = pending[0]!;
    if (Number(first.created_at) < state.last_at ||
        (first.created_at === state.last_at && String(first.message_id) < state.last_id)) {
      this.db.prepare('UPDATE chat_cursors SET synced=-1 WHERE chat_id=?').run(chatId);
      this.opts.logger.error({ chatId, messageId: first.message_id }, '晚到消息可能改变窗口，暂停调度，需人工核验');
      return false;
    }
    atomic(this.db, () => {
      const setSeq = this.db.prepare('UPDATE chat_messages SET seq=? WHERE chat_id=? AND message_id=?');
      const advance = this.db.prepare('UPDATE chat_cursors SET seq=?,last_at=?,last_id=? WHERE chat_id=?');
      let seq = state.seq;
      for (const row of pending) {
        const message = toMessage(row);
        message.seq = ++seq;
        setSeq.run(seq, chatId, message.messageId);
        advance.run(seq, message.createdAt, message.messageId, chatId);
        if (row.live) this.opts.onMessage(message);
      }
    });
    return pending.length === 1000;
  }

  /** 确认全量权限后才开放群调度。重连期间只接收，待所有分页成功后再合并排序。 */
  sync(now = Date.now()): Promise<void> {
    if (this.activeSync) return this.activeSync;
    const generation = this.connection;
    this.lastSync = now;
    const { logger } = this.opts;
    this.activeSync = this.backfill(generation, now)
      .catch(() => logger.error({}, '群消息同步异常，稍后重试'))
      .finally(() => { if (generation === this.connection) this.activeSync = undefined; });
    return this.activeSync;
  }

  private async backfill(generation: number, now: number): Promise<void> {
    const { client, logger } = this.opts;
    const cutoff = now - this.retentionMs;
    for (const chatId of this.groups) {
      if (generation !== this.connection) return;
      const previous = cursor(this.db, chatId)!;
      if (previous.synced === -1) continue;
      if (previous.checked_at && previous.checked_at < cutoff) {
        this.db.prepare('UPDATE chat_cursors SET synced=-1 WHERE chat_id=?').run(chatId);
        logger.error({ chatId }, '离线超过保留时间，需核验群消息缺口');
        continue;
      }
      try {
        if (!client.history) throw new Error('缺少历史消息接口');
        // 在线也必须等倒序分页全部成功后再推进 seq。普通重复巡检不打断在途租约，
        // 一旦发现缺失消息、证据变化或待核验的回答，先暂停该群派发。
        this.checkingChat = chatId;
        let blocked = previous.synced !== 1;
        const block = () => {
          if (blocked) return;
          this.db.prepare('UPDATE chat_cursors SET synced=0 WHERE chat_id=? AND synced=1').run(chatId);
          blocked = true;
        };
        const answers = this.answerIds(chatId);
        if (answers.size) block();
        // 重连时重读保留期内的群根消息。离线期间，旧消息可能首次成为话题，
        // 也可能被撤回或编辑。在线巡检只重叠近期窗口，避免每分钟全量回放。
        const from = previous.synced === 1 ? Math.max(cutoff, previous.checked_at - 120_000) : cutoff;
        const threads = this.db.prepare(`SELECT DISTINCT thread_id FROM chat_messages
          WHERE chat_id=? AND thread_id IS NOT NULL AND created_at>=?`)
          .all(chatId, from).map(row => String(row.thread_id));
        for await (const item of client.history(chatId, from, now, threads)) {
          if (generation !== this.connection) return;
          if (item.chatId !== chatId) throw new Error('历史消息群标识不符');
          if (this.stage(item, (item.createdAt ?? 0) >= previous.enabled_at)) block();
          answers.delete(item.messageId);
        }
        if (generation !== this.connection) return;
        // 列表时间过滤依据创建时间，早期确认即使刚编辑也不会出现在近期页里。
        for (const id of answers) {
          await this.checkAnswer(chatId, id, generation);
          if (generation !== this.connection) return;
        }
        if (blocked) {
          // 补拉期间可能堆积多个批次。完成所有已到排序时点的消息后才恢复设备领取。
          while (this.commitBatch(chatId, now)) {
            await new Promise<void>(resolve => setImmediate(resolve));
            if (generation !== this.connection) return;
          }
        }
        this.db.prepare('UPDATE chat_cursors SET synced=1,checked_at=? WHERE chat_id=? AND synced<>-1').run(now, chatId);
      } catch {
        if (generation !== this.connection) return;
        this.db.prepare('UPDATE chat_cursors SET synced=0 WHERE chat_id=? AND synced<>-1').run(chatId);
        logger.error({ chatId }, '群历史消息补拉不完整，暂停派发，请检查权限和网络');
      } finally {
        if (generation === this.connection) this.checkingChat = undefined;
      }
    }
    if (generation === this.connection) this.flush(now);
  }

  /** 清理正文及历史回复关系。不回退群游标。 */
  purge(now = Date.now()): void {
    const cutoff = now - this.retentionMs;
    atomic(this.db, () => {
      // 数据清理不是用户撤回；安静群聊不可因时间流逝而提前取消任务。
      // 长任务可跨越群缓存保留期。只保留有效答案的身份与摘要，执行前必须再向飞书查证。
      // 摘要不可检索、不能充当新的回答。任务结束或证据作废后随下次清理移除。
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_questions'").get()) {
        const active = `SELECT t.chat_id, q.answer_id FROM task_questions q JOIN tasks t ON t.id=q.task_id
          WHERE q.answer_id IS NOT NULL AND t.status IN ('QUEUED','RUNNING','WAITING_USER','WAITING_EXTERNAL')`;
        const answers = this.db.prepare(`SELECT chat_id,message_id,text,image_digest FROM chat_messages WHERE created_at<?
          AND revoked=0 AND answer_digest IS NULL AND (chat_id,message_id) IN (${active})`).all(cutoff);
        const clear = this.db.prepare(`UPDATE chat_messages SET answer_digest=?, text='',mentions='[]',image_count=0,image_digest=NULL
          WHERE chat_id=? AND message_id=?`);
        for (const m of answers) clear.run(answerDigest(String(m.message_id), String(m.text), m.image_digest as string | null),
          String(m.chat_id), String(m.message_id));
        this.db.prepare(`DELETE FROM chat_messages WHERE created_at<? AND seq IS NOT NULL
          AND (answer_digest IS NULL OR (chat_id,message_id) NOT IN (${active}))`).run(cutoff);
      } else {
        this.db.prepare('DELETE FROM chat_messages WHERE created_at<? AND seq IS NOT NULL').run(cutoff);
      }
      this.db.prepare(`UPDATE chat_messages SET text='',mentions='[]',revoked=1,image_count=0,image_digest=NULL
        WHERE created_at<? AND seq IS NULL AND revoked=0`).run(cutoff);
      this.db.prepare('DELETE FROM chat_recalls WHERE observed_at<?').run(cutoff);
    });
  }
}

function answerDigest(id: string, text: string, image: string | null): string {
  return sha256(JSON.stringify(image ? [id, text, image] : [id, text]));
}
