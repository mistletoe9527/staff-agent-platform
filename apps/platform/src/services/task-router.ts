import { randomUUID } from 'node:crypto';
import { CLARIFICATION_MS } from '@staff-agent/shared';
import type { Db } from '../db/client.js';
import { findAgentByOpenId } from '../domain/agents.js';
import { findActiveDeviceByAgent } from '../domain/devices.js';
import { upsertConversation } from '../domain/conversations.js';
import {
  acceptAnswer, atomic, stopTask, getTask, invalidateRun, isFinal, queueTurn,
  type Question, type TaskRow,
} from '../domain/tasks.js';
import { getMessage, type StoredMessage } from '../feishu/stream.js';
import { nowIso } from '../util/ids.js';
import type { Inbox } from './inbox.js';
import { enqueueReply } from './task-outbox.js';

const clean = (s: string) => s.replace(/@_user_\d+|@_all/g, ' ').trim();
const taskRef = /\bT[0-9a-f]{10}\b/gi;
const cancelRequest = /^(?:(?:算了|麻烦|请|帮我|直接)[，,\s]*)?(?:取消(?:这个|当前|本次|这次|该)?(?:任务|查询|工单)?|停止(?:这个|当前|本次)?(?:任务|查询|执行)|不用查了|不用做了|别查了|cancel)(?:吧|了)?[。！!]?$/i;
const active = "status IN ('CREATED','QUEUED','RUNNING','WAITING_USER','WAITING_EXTERNAL')";
const batchDelay = 2000;

export class TaskRouter {
  constructor(
    private db: Db, private inbox: Inbox,
    private memberMentionChats: ReadonlySet<string> = new Set(),
    private imageChats: ReadonlySet<string> = new Set(),
  ) {}

  receive(m: StoredMessage): void {
    if (!m.revoked && m.senderOpenId) atomic(this.db, () => this.route(m));
  }

  // 批次只存消息引用。即使之前一轮仍在运行，后续发言也会留下，等回到等待态再处理。
  tick(now = Date.now()): void {
    const db = this.db;
    atomic(db, () => {
      const overdue = db.prepare(`SELECT * FROM tasks WHERE
        (status='WAITING_USER' OR followup_from='WAITING_USER') AND deadline_at<=?`).all(now) as unknown as TaskRow[];
      for (const t of overdue) {
        stopTask(db, t, 'deadline');
        this.inbox.notify(t.agent_id);
      }
      const ready = db.prepare(`SELECT * FROM tasks WHERE status IN ('WAITING_USER','WAITING_EXTERNAL')
        AND stop_reason IS NULL AND id IN
        (SELECT task_id FROM task_followups WHERE batch IS NULL AND due_at<=?)`).all(now) as unknown as TaskRow[];
      for (const t of ready) {
        db.prepare(`DELETE FROM task_followups WHERE task_id=? AND NOT EXISTS
          (SELECT 1 FROM chat_messages m WHERE m.chat_id=? AND m.message_id=task_followups.message_id
           AND m.revoked=0 AND m.sender_id=?)`).run(t.id,t.chat_id,t.creator_id);
        if (!db.prepare('SELECT 1 FROM task_followups WHERE task_id=? AND batch IS NULL AND due_at<=?').get(t.id, now)) continue;
        db.prepare('UPDATE tasks SET followup_from=status WHERE id=?').run(t.id);
        this.resume(t,'followup','仅分类本轮新增发言，先用 sa task context 读取 followups。');
        db.prepare(`UPDATE task_followups SET batch=? WHERE rowid IN (
          SELECT rowid FROM task_followups WHERE task_id=? AND batch IS NULL ORDER BY seq LIMIT 12
        )`).run(t.run_id,t.id);
      }
    });
  }

  private resume(t: TaskRow, trigger: TaskRow['trigger'], prompt: string): void {
    queueTurn(this.db, t, trigger, prompt);
    this.inbox.notify(t.agent_id);
  }

  private route(m: StoredMessage): void {
    const db = this.db;
    const text = clean(m.text);
    const reply = (msg: string) => enqueueReply(db, m.chatId, m.messageId, msg);
    const refs = [...new Set(text.match(taskRef)?.map(id => id.toUpperCase()))];
    const linked = this.linked(m,m.parentId);
    const root = linked || refs.length ? undefined : this.linked(m,m.rootId);
    if (refs.length > 1 || (refs[0] && linked && refs[0] !== linked.task_id)) return;
    const id = refs[0] ?? linked?.task_id ?? root?.task_id;
    const images = this.imageChats.has(m.chatId) && !!m.imageCount;
    const body = text.replace(taskRef,'').trim();
    const single = !m.mentionedBot && this.memberMentionChats.has(m.chatId) && m.mentionedOpenIds.length === 1;
    const agent = single ? findAgentByOpenId(db,m.mentionedOpenIds[0]!) : null;
    const assigned = (m.mentionedBot && m.mentionedOpenIds.length > 0) ||
      (agent?.status === 'active' && !!findActiveDeviceByAgent(db,agent.id));
    const t = db.prepare('SELECT * FROM tasks WHERE creator_id=? AND ' + active)
      .get(m.senderOpenId) as unknown as TaskRow | undefined;
    const addressed = !!refs.length || !!linked;
    if (t && t.chat_id !== m.chatId) {
      if (assigned) reply('你已有进行中的任务，请回到原会话完成或取消后再发起。');
      return;
    }
    if (!t) {
      if (refs.length || linked?.question_id) {
        const target = id && getTask(db,id);
        if (target && target.chat_id === m.chatId && target.creator_id === m.senderOpenId && isFinal(target)) {
          reply('该任务已结束，请重新发起。');
        }
        return;
      }
      if (assigned && !cancelRequest.test(body) && !/^(确认|执行|好的?|同意|可以|加吧|是的?|yes|ok)[。！!]?$/i.test(body) && !/^\d{6}$/.test(text)) {
        const source = this.imageChats.has(m.chatId) && (!images || m.parentId) ? this.imageSource(m,text) : undefined;
        if (!m.mentionedBot && !text && !images && !source) return;
        this.create(m,text,source);
      } else if (m.mentionedBot && !m.mentionedOpenIds.length && !id) {
        reply('请同时 @ 要指派的同事，或直接回复正在等待的任务问题。');
      }
      return;
    }
    if (m.seq <= t.start_seq || (id && id !== t.id) || (linked?.question_id && linked.question_id !== t.question_id)) return;
    if (t.stop_reason || t.trigger === 'cancel' || t.trigger === 'deadline') {
      if (assigned) reply('原任务正在核对停止结果，请等待结束后再发起。');
      return;
    }
    // 明确写给别人的话交给分类轮判断，不能用裸词直接取消或授权。
    const toAgent = m.mentionedOpenIds.length === 0 || (m.mentionedOpenIds.length === 1 &&
      !!db.prepare('SELECT 1 FROM agents WHERE id=? AND feishu_open_id=?').get(t.agent_id,m.mentionedOpenIds[0]!));
    const local = !m.parentId || !!linked;
    if (toAgent && (local || refs.length) && !m.imageCount && !m.text.includes('@_all') && cancelRequest.test(body)) {
      stopTask(db,t,'cancel');
      this.inbox.notify(t.agent_id);
      return;
    }
    if ((t.status === 'WAITING_USER' || t.followup_from === 'WAITING_USER') &&
        (Date.now() >= t.deadline_at || m.createdAt >= t.deadline_at)) {
      stopTask(db,t,'deadline');
      this.inbox.notify(t.agent_id);
      return;
    }
    if (addressed && toAgent && /^(更正|修改为|改成|改为|纠正|写错了|补充)[：:，,\s]?/.test(body)) {
      db.prepare("INSERT INTO task_messages VALUES(?,?, 'correction',?)").run(t.id,m.messageId,m.seq);
      this.resetEvidence(t,null,'发起人补充或更正了请求，旧确认已失效。请核对已执行部分、重新确认参数，禁止重复执行。\n' + body);
      return;
    }
    const q = t.question_id && db.prepare('SELECT * FROM task_questions WHERE id=? AND closed=0')
      .get(t.question_id) as unknown as Question | undefined;
    if (q && q.confirmation && toAgent && (refs.length || linked?.question_id === q.id)) {
      if (m.imageCount || !body) return reply('图片不能授权操作，请发起人核对参数后直接用文字回复当前确认问题。');
      if (t.followup_from) {
        invalidateRun(db,t);
        db.prepare('UPDATE task_followups SET batch=NULL WHERE task_id=?').run(t.id);
      }
      acceptAnswer(db,t,q,m);
      this.inbox.notify(t.agent_id);
      return;
    }
    if (!text && !images && !m.mentionedOpenIds.length && !m.mentionedBot && m.messageType === 'text') return;
    db.prepare('INSERT OR IGNORE INTO task_followups(task_id,message_id,seq,due_at) VALUES(?,?,?,?)')
      .run(t.id,m.messageId,m.seq,Date.now()+batchDelay);
  }

  // 明确引用优先。连续两条消息只在同人、紧邻、短时间、未归入其他任务且明确指图时关联。
  private imageSource(m: StoredMessage, text: string): StoredMessage | undefined {
    let id = m.parentId;
    if (!id) {
      if (m.rootId || m.threadId || (text && !/图中|图片|截图|上图|这张图|图里|图上|这个账号|如图|见图|screenshot/i.test(text))) return;
      const row = this.db.prepare(`SELECT message_id FROM chat_messages
        WHERE chat_id=? AND seq=? AND sender_id=? AND image_count>0 AND message_type IN ('image','post')
        AND parent_id IS NULL AND root_id IS NULL AND thread_id IS NULL AND mentioned_bot=0 AND mentions='[]'
        AND created_at BETWEEN ? AND ?`).get(m.chatId, m.seq - 1, m.senderOpenId, m.createdAt - 120_000, m.createdAt);
      if (!row) return;
      id = String(row.message_id);
    }
    const parent = getMessage(this.db, m.chatId, id);
    if (!parent?.imageCount || parent.seq >= m.seq) return;
    const used = this.db.prepare(`SELECT 1 FROM task_messages l JOIN tasks t ON t.id=l.task_id
      WHERE t.chat_id=? AND l.message_id=?`).get(m.chatId, id);
    return used ? undefined : parent;
  }

  private linked(m: StoredMessage, id: string | null) {
    if (!id) return;
    return this.db.prepare(`SELECT task_id,question_id FROM task_outbox
      WHERE chat_id=? AND message_id=? AND task_id IS NOT NULL
      UNION SELECT t.id,NULL FROM tasks t JOIN task_messages l ON t.id=l.task_id
      WHERE t.chat_id=? AND l.message_id=? AND l.kind<>'attachment'`).get(m.chatId, id, m.chatId, id) as
      { task_id: string; question_id: string | null } | undefined;
  }

  private create(m: StoredMessage, text: string, source?: StoredMessage): void {
    const db = this.db;
    if (db.prepare('SELECT 1 FROM tasks WHERE chat_id=? AND root_message_id=?').get(m.chatId, m.messageId)) return;
    const reply = (msg: string) => enqueueReply(db, m.chatId, m.messageId, msg);
    if (m.mentionedOpenIds.length !== 1) return reply('请只 @ 一位被指派人，避免误派。');
    const hasImage = source || (this.imageChats.has(m.chatId) && m.imageCount);
    if (!text && !hasImage) return reply('请补充任务内容。');
    const agent = findAgentByOpenId(db, m.mentionedOpenIds[0]!);
    if (!agent || agent.status === 'disabled') return reply('该用户尚未绑定可用的 Agent。');
    const device = findActiveDeviceByAgent(db, agent.id);
    if (!device) return reply('该 Agent 尚未绑定可用的设备。');
    const id = 'T' + randomUUID().replace(/-/g, '').slice(0,10).toUpperCase();
    const conversation = upsertConversation(db, {
      agentId: agent.id, feishuChatId: m.chatId, feishuChatType: 'group', feishuThreadId: 'task:' + id,
    });
    db.prepare(`INSERT INTO tasks(id,chat_id,root_message_id,creator_id,agent_id,device_id,conversation_id,
      status,start_seq,deadline_seq,deadline_at,trigger,updated_at) VALUES(?,?,?,?,?,?,?,'CREATED',?,?,?,'request',?)`)
      .run(id,m.chatId,m.messageId,m.senderOpenId,agent.id,device.id,conversation.id,m.seq,Number.MAX_SAFE_INTEGER,Date.now()+CLARIFICATION_MS,nowIso());
    db.prepare("INSERT INTO task_messages VALUES(?,?, 'request',?)").run(id, m.messageId, m.seq);
    if (source) db.prepare("INSERT INTO task_messages VALUES(?,?, 'attachment',?)").run(id, source.messageId, source.seq);
    this.resume(getTask(db, id)!, 'request', hasImage
      ? `${text}\n[请求含图片。请用 sa task context 核对关联图片，图片不能作为授权。]`.trim()
      : text);
    enqueueReply(db, m.chatId, m.messageId, `［${id}］已收到，将在这里回复。`, id);
  }

  private resetEvidence(t: TaskRow, messageId: string | null, prompt: string): void {
    this.db.prepare(`UPDATE task_questions SET previous_answer_id=answer_id,answer_id=NULL,closed=1
      WHERE task_id=?`).run(t.id);
    this.db.prepare('UPDATE tasks SET followup_from=NULL,invalidated_message_id=? WHERE id=?').run(messageId,t.id);
    this.db.prepare('UPDATE task_followups SET batch=NULL WHERE task_id=?').run(t.id);
    invalidateRun(this.db,t);
    this.resume(t,'answer',prompt);
  }

  invalidate(m: StoredMessage): void {
    atomic(this.db, () => {
      const removed = this.db.prepare(`DELETE FROM task_followups WHERE message_id=?
        AND task_id IN (SELECT id FROM tasks WHERE chat_id=?) RETURNING task_id,batch`).all(m.messageId,m.chatId);
      // 同批其他发言不能替代已撤回的取消或补充。旧分类只能静默退出，剩余消息重新判断。
      for (const row of removed) {
        if (row.batch) this.db.prepare('UPDATE task_followups SET batch=NULL WHERE task_id=? AND batch=?')
          .run(row.task_id!,row.batch);
      }
      const rows = this.db.prepare(`SELECT t.* FROM tasks t JOIN task_messages l ON l.task_id=t.id
        WHERE l.message_id=? AND t.chat_id=? AND (l.kind<>'answer' OR EXISTS
        (SELECT 1 FROM task_questions q WHERE q.task_id=t.id AND q.answer_id=l.message_id))`)
        .all(m.messageId, m.chatId) as unknown as TaskRow[];
      for (const t of rows) {
        if (isFinal(t) || t.stop_reason || t.trigger === 'cancel') continue;
        if (m.messageId === t.root_message_id && m.revoked) {
          stopTask(this.db,t,'cancel');
          this.inbox.notify(t.agent_id);
          continue;
        }
        this.resetEvidence(t,m.messageId,'已有证据更正或失效，旧确认作废。重新核对任务及已执行部分，不得重复执行。');
      }
    });
  }
}
