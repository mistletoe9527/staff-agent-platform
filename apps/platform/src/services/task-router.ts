import { randomUUID } from 'node:crypto';
import { TASK_WINDOW } from '@staff-agent/shared';
import type { Db } from '../db/client.js';
import { findAgentByOpenId } from '../domain/agents.js';
import { findActiveDeviceByAgent } from '../domain/devices.js';
import { upsertConversation } from '../domain/conversations.js';
import {
  atomic, closeQuestion, finishTask, getTask, invalidateRun, isFinal, queueTurn,
  type Question, type TaskRow,
} from '../domain/tasks.js';
import { getMessage, type StoredMessage } from '../feishu/stream.js';
import { nowIso } from '../util/ids.js';
import type { Inbox } from './inbox.js';
import { enqueueReply } from './task-outbox.js';

const clean = (s: string) => s.replace(/@_user_\d+|@_all/g, ' ').trim();
const taskRef = /\bT[0-9a-f]{10}\b/gi;
const cancelRequest = /^(取消任务|取消|停止任务|cancel)$/i;
// 非引用消息只接受容易识别的候选字段，其他发言留作背景，不消耗模型轮次。
const possibleField = /@|https?:|\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b|\d|[一二两三四五六七八九十百]+[天周年月日]|^(?:账号|邮箱|目标|地址|时间|环境|名称|需要|改成|补充|是|用|选|测试|生产|正式|今天|明天|昨天|本周|上周|下周|本月|上月|下月)/i;
const yes = /^(确认|执行|好的?|同意|可以|加吧|是的?|yes|ok)[。！!]?$/i;

export class TaskRouter {
  constructor(
    private db: Db, private inbox: Inbox,
    private memberMentionChats: ReadonlySet<string> = new Set(),
    private imageChats: ReadonlySet<string> = new Set(),
  ) {}

  receive(m: StoredMessage): void {
    atomic(this.db, () => {
      if (!m.revoked && m.senderOpenId) this.route(m);
      // 第 500 条仍然可以成为答案。先关联，再为未决问题安排一次封窗核对。
      const pending = this.db.prepare(`SELECT * FROM tasks WHERE chat_id=? AND status='WAITING_USER'
        AND deadline_seq<=?`).all(m.chatId, m.seq) as unknown as TaskRow[];
      for (const t of pending) {
        closeQuestion(this.db, t.id);
        this.resume(t, 'deadline', '澄清窗口已满。核对窗口内未处理的证据，仍有缺项就结束任务，不再追问。');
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
    const linked = this.linked(m, m.parentId);
    const direct = linked?.task_id;
    const images = this.imageChats.has(m.chatId) && !!m.imageCount;
    const source = this.imageChats.has(m.chatId) && (!images || m.parentId) && m.mentionedOpenIds.length && !refs.length
      ? this.imageSource(m, text) : undefined;
    // 仅在显式开启的群接收单独 @ 成员。普通同事之间的 @ 不应触发回复或成为候选答案。
    const singleMention = !m.mentionedBot && this.memberMentionChats.has(m.chatId) &&
      m.mentionedOpenIds.length > 0;
    if (singleMention) {
      if (m.mentionedOpenIds.length !== 1 || (!text && !images && !source) || /^\d{6}$/.test(text)) return;
      const target = findAgentByOpenId(db, m.mentionedOpenIds[0]!);
      if (target?.status !== 'active' || !findActiveDeviceByAgent(db, target.id)) return;
    }
    // 回复当前问题或带任务号时优先恢复对应任务，不能把一句确认派成新的业务请求。
    const assigned = (m.mentionedBot || singleMention) && m.mentionedOpenIds.length > 0;
    if (assigned && !refs.length && !linked?.question_id &&
        !((direct || singleMention) && (yes.test(text) || cancelRequest.test(text)))) {
      this.create(m, text, source);
      return;
    }
    if (refs.length > 1 || (refs[0] && direct && refs[0] !== direct)) {
      reply('任务号与回复目标不唯一，请直接回复对应问题。');
      return;
    }
    const root = !direct && !refs.length ? this.linked(m, m.rootId) : undefined;
    let id = refs[0] ?? direct ?? root?.task_id;
    const body = text.replace(taskRef, '').trim();
    if (!id) {
      if (m.mentionedBot) {
        reply('请同时 @ 要指派的同事，或直接回复正在等待的任务问题。');
        return;
      }
      if ((!body && !images) || m.parentId) return;
      const waiting = db.prepare(`SELECT * FROM tasks WHERE chat_id=? AND creator_id=?
        AND status='WAITING_USER' AND deadline_seq>=?`).all(m.chatId, m.senderOpenId, m.seq) as unknown as TaskRow[];
      if (!waiting.length) return;
      // 不将裸确认或多任务歧义分配给最近一单。其他成员的讨论只作为可检索背景。
      if (waiting.length > 1 || yes.test(body) || cancelRequest.test(body)) {
        if (images || yes.test(body) || cancelRequest.test(body) || possibleField.test(body)) {
          reply(`请直接回复对应问题或带任务号重新发送。待答任务：${waiting.map(t => t.id).join('、')}`);
        }
        return;
      }
      if (!images && !possibleField.test(body)) return;
      id = waiting[0]!.id;
    }
    const t = getTask(db, id);
    if (!t || t.chat_id !== m.chatId) return;
    if (isFinal(t)) {
      if (refs.length || m.mentionedBot) reply('该任务已结束，请重新发起。');
      return;
    }
    if (linked?.question_id && linked.question_id !== t.question_id) {
      reply('该问题已失效，请回复最新问题。');
      return;
    }
    const explicit = Boolean(refs.length || direct);
    if (assigned && (m.mentionedOpenIds.length !== 1 || !db.prepare(
      'SELECT 1 FROM agents WHERE id=? AND feishu_open_id=?',
    ).get(t.agent_id, m.mentionedOpenIds[0]!))) {
      reply('被指派人与原任务不一致，请核对后重新回复。');
      return;
    }
    if (cancelRequest.test(body) && explicit && t.creator_id === m.senderOpenId) {
      this.cancel(t);
      return;
    }
    if (m.seq > t.deadline_seq || (!body && !images)) return;
    const correcting = explicit && m.senderOpenId === t.creator_id &&
      /^(更正|修改为|改成|改为|纠正|写错了|补充)[：:，,\s]?/.test(body);
    if (t.status !== 'WAITING_USER' || correcting) {
      // 更正消息须有明确关联。旧分析及批准证据同时作废，不能将第二次“确认”当作修订。
      if (correcting && t.trigger !== 'cancel') {
        closeQuestion(db, t.id);
        db.prepare("INSERT INTO task_messages VALUES(?,?, 'correction',?)").run(t.id, m.messageId, m.seq);
        db.prepare('UPDATE task_questions SET answer_id=NULL WHERE task_id=?').run(t.id);
        invalidateRun(db, t);
        this.resume(t,'answer', '发起人补充或更正了请求，旧确认已失效。请核对已执行部分、重新确认参数，禁止重复执行。\n' + body);
      }
      return;
    }
    const q = db.prepare('SELECT * FROM task_questions WHERE id=? AND closed=0')
      .get(t.question_id) as unknown as Question | undefined;
    if (!q) return;
    if (m.imageCount && (q.confirmation || yes.test(body))) {
      if (explicit || m.senderOpenId === t.creator_id) reply('图片不能授权操作，请发起人核对参数后直接用文字回复当前确认问题。');
      return;
    }
    if (q.confirmation || yes.test(body)) {
      if (m.senderOpenId !== t.creator_id || (!refs.length && linked?.question_id !== q.id) ||
          (linked?.question_id && linked.question_id !== q.id)) {
        if (explicit || yes.test(body)) reply('请由任务发起人直接回复当前问题或带上任务号确认。');
        return;
      }
    }
    db.prepare('UPDATE task_questions SET closed=1,answer_id=? WHERE id=?').run(m.messageId, q.id);
    db.prepare("INSERT INTO task_messages VALUES(?,?, 'answer',?)").run(t.id, m.messageId, m.seq);
    const origin = explicit ? '明确回复' : '候选补充，先判断是否相关，不能作为操作授权';
    this.resume(t, 'answer', `${origin}（${m.senderOpenId}）\n问题：${q.text}\n消息：${body}${images ? ' [图片，请查看本次答复]' : ''}`);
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
      status,start_seq,deadline_seq,trigger,updated_at) VALUES(?,?,?,?,?,?,?,'CREATED',?,?,'request',?)`)
      .run(id,m.chatId,m.messageId,m.senderOpenId,agent.id,device.id,conversation.id,m.seq,m.seq + TASK_WINDOW,nowIso());
    db.prepare("INSERT INTO task_messages VALUES(?,?, 'request',?)").run(id, m.messageId, m.seq);
    if (source) db.prepare("INSERT INTO task_messages VALUES(?,?, 'attachment',?)").run(id, source.messageId, source.seq);
    this.resume(getTask(db, id)!, 'request', hasImage
      ? `${text}\n[请求含图片。请用 sa task context 核对关联图片，图片不能作为授权。]`.trim()
      : text);
    enqueueReply(db, m.chatId, m.messageId, `［${id}］已收到，将在这里回复。`, id);
  }

  private cancel(t: TaskRow): void {
    if (t.trigger === 'cancel') return;
    invalidateRun(this.db, t);
    closeQuestion(this.db, t.id);
    if (t.wait_id || t.status === 'RUNNING') {
      this.resume(t, 'cancel', '发起人要求取消。禁止新操作，先核实已执行部分和是否已停止，再报告结果。');
    } else {
      finishTask(this.db, t, 'CANCELLED', '已取消任务。');
    }
  }

  invalidate(m: StoredMessage): void {
    atomic(this.db, () => {
      const rows = this.db.prepare(`SELECT t.* FROM tasks t JOIN task_messages l ON l.task_id=t.id
        WHERE l.message_id=? AND t.chat_id=?`).all(m.messageId, m.chatId) as unknown as TaskRow[];
      for (const t of rows) {
        if (isFinal(t) || t.trigger === 'cancel') continue;
        if (m.messageId === t.root_message_id && m.revoked) {
          this.cancel(t);
          continue;
        }
        // 已有确认不再有效。旧版本的运行不得继续提交结果。
        this.db.prepare('UPDATE task_questions SET answer_id=NULL,closed=1 WHERE task_id=?').run(t.id);
        closeQuestion(this.db, t.id);
        invalidateRun(this.db, t);
        this.resume(t, 'answer', '已有证据更正或失效，旧确认作废。重新核对任务及已执行部分，不得重复执行。');
      }
    });
  }
}
