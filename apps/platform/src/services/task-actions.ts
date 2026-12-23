import type { TaskAction, TaskImageRequest, RunReportRequest } from '@staff-agent/shared';
import type { Db } from '../db/client.js';
import type { Device } from '../domain/devices.js';
import { finishRun, type RunRow } from '../domain/runs.js';
import { updateConversationSession } from '../domain/conversations.js';
import {
  acceptAnswer, ask, assignment, atomic, closeQuestion, expiredText, finishTask, getTask, isFinal, queueTurn,
  stopTask, transition,
  type Question, type TaskRow,
} from '../domain/tasks.js';
import { currentSeq, getMessage, isSynced, readMessages, type StoredMessage } from '../feishu/stream.js';
import { sha256 } from '../util/hash.js';
import { nowIso } from '../util/ids.js';
import type { Inbox } from './inbox.js';
import { enqueueReply } from './task-outbox.js';

type Reply = Record<string, unknown>;
type Read = Extract<TaskAction, { action: 'context' | 'messages' | 'search' }>;
type Write = Exclude<TaskAction, Read | { action: 'waiting' }>;
type Leased = Exclude<TaskAction, {action: 'wake' | 'waiting'}>;
type Decision = Extract<Write, {action: 'accept' | 'ignore' | 'busy' | 'cancel'}>;

function classifyingWait(t: TaskRow, waitId: string) {
  return t.wait_id === waitId && t.trigger === 'followup' && t.followup_from === 'WAITING_EXTERNAL' &&
    (t.status === 'QUEUED' || t.status === 'RUNNING');
}

export class TaskError extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus = 409) { super(message); }
}

function view(m: StoredMessage | null) {
  if (!m) return undefined;
  const { messageId, seq, text, parentId, rootId, threadId, messageType, createdAt, senderOpenId } = m;
  return { messageId, seq, text, parentId, rootId, threadId, messageType, createdAt, senderId: senderOpenId,
    ...(m.imageCount && { imageCount: m.imageCount }) };
}

export class TaskActions {
  constructor(private db: Db, private inbox: Inbox) {}

  handle(device: Device, id: string, action: TaskAction): Reply {
    return atomic(this.db, () => {
      const t = this.owned(device, id);
      if (action.action === 'waiting') {
        const waiting = t.status === 'WAITING_EXTERNAL' && t.wait_id === action.waitId && isSynced(this.db,t.chat_id);
        return { ok: true, waiting, status: t.status,
          ...(classifyingWait(t, action.waitId) && { followup:true }) };
      }
      if (!('requestId' in action)) {
        this.checkLease(t, action);
        return this.context(t, action);
      }

      const fingerprint = sha256(JSON.stringify(action));
      const previous = this.db.prepare('SELECT fingerprint,response FROM task_events WHERE task_id=? AND request_id=?')
        .get(t.id, action.requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new TaskError('ID_CONFLICT', '请求标识已用于其他内容');
        return JSON.parse(String(previous.response)) as Reply;
      }
      const result = this.apply(t, action);
      this.db.prepare(`INSERT INTO task_events(task_id,version,event,created_at,request_id,fingerprint,response)
        VALUES(?,?,?,?,?,?,?)`).run(id, t.version, 'receipt', nowIso(), action.requestId, fingerprint, JSON.stringify(result));
      return result;
    });
  }

  private owned(device: Device, id: string): TaskRow {
    const t = getTask(this.db, id);
    if (!t || device.agentId !== t.agent_id || device.id !== t.device_id ||
      !this.db.prepare("SELECT 1 FROM agents WHERE id=? AND status!='disabled'").get(t.agent_id)) {
      throw new TaskError('NOT_ASSIGNED', '任务不可用', 404);
    }
    return t;
  }

  private checkLease(t: TaskRow, a: Leased | TaskImageRequest): void {
    if (t.run_id !== a.runId || t.version !== a.version || t.status !== 'RUNNING' ||
      !this.db.prepare(`SELECT 1 FROM runs WHERE id=? AND task_id=? AND lease_id=? AND device_id=?
         AND status='running' AND lease_expires_at>=?`).get(a.runId,t.id,a.leaseId,t.device_id,nowIso())) {
      throw new TaskError('LEASE_LOST', '当前任务版本或租约已失效');
    }
    if (!isSynced(this.db,t.chat_id)) throw new TaskError('SYNC_PENDING', '群消息尚未同步，暂停处理', 503);
  }

  /** 检索到同群图片不代表能读取，只允许本任务的请求、关联图片、更正及仍有效的答复。 */
  imageSource(device: Device, id: string, a: TaskImageRequest): StoredMessage {
    const t = this.owned(device, id);
    this.checkLease(t, a);
    if (t.trigger === 'followup') throw new TaskError('WRONG_TURN', '分类时不可读取图片');
    const m = getMessage(this.db, t.chat_id, a.messageId);
    const ref = this.db.prepare(`SELECT kind FROM task_messages m WHERE task_id=? AND message_id=?
      AND kind IN ('request','attachment','correction','answer') AND (kind<>'answer' OR EXISTS
      (SELECT 1 FROM task_questions q WHERE q.task_id=m.task_id AND q.answer_id=m.message_id AND q.confirmation=0))`)
      .get(t.id, a.messageId);
    if (!ref || !m?.imageCount || !m.imageDigest || a.index > m.imageCount ||
        m.seq > t.deadline_seq || (m.seq < t.start_seq && ref.kind !== 'attachment')) {
      throw new TaskError('IMAGE_NOT_FOUND', '该图片不属于当前任务、已过期或图片序号有误', 404);
    }
    return m;
  }

  /** 使用冻结批次，不把分类期间到达的新消息或已撤回的旧消息当作本轮依据。 */
  private candidates(t: TaskRow): StoredMessage[] {
    return this.db.prepare(`SELECT message_id FROM task_followups WHERE task_id=? AND batch=? ORDER BY seq`)
      .all(t.id, t.run_id)
      .map(row => getMessage(this.db, t.chat_id, String(row.message_id)))
      .filter((m): m is StoredMessage => !!m && m.senderOpenId === t.creator_id && m.seq > t.start_seq);
  }

  private context(t: TaskRow, a: Read): Reply {
    if (t.trigger === 'followup' && a.action !== 'context') {
      throw new TaskError('WRONG_TURN','分类时只能读取本任务上下文');
    }
    if (a.action === 'search' && !a.keyword) throw new TaskError('INVALID_SEARCH', '请提供检索关键词', 400);
    const db = this.db;
    const lookup = (id: string) => getMessage(db, t.chat_id, id);
    const task = { ...assignment(t), currentSeq: currentSeq(db,t.chat_id), status: t.status };
    if (a.action !== 'context') {
      const before = Math.min(a.before ?? Infinity, t.deadline_seq + 1);
      const messages = readMessages(db, t.chat_id, { before, after: a.after, keyword: a.keyword,
        senderId: a.senderId, limit: a.limit ?? 50 }).map(view);
      return { ok: true, task, messages };
    }
    const questions = (db.prepare('SELECT * FROM task_questions WHERE task_id=? ORDER BY rowid').all(t.id) as unknown as Question[])
      .map(q => {
        const answer = q.answer_id ? view(lookup(q.answer_id)) : undefined;
        if (answer) answer.text = answer.text.replace(/@_user_\d+|@_all/g,' ').replace(t.id,'').trim();
        return { id: q.id, text: q.text, confirmation: Boolean(q.confirmation), closed: Boolean(q.closed),
          previousAnswerId: q.previous_answer_id ?? undefined, answer };
      });
    // 更正前的答案不再作为本任务证据。授权只看当前问题下发起人的有效答复。
    const messages = db.prepare(`SELECT m.message_id FROM task_messages m WHERE m.task_id=? AND m.kind<>'attachment'
      AND (m.kind!='answer' OR EXISTS (SELECT 1 FROM task_questions q
        WHERE q.task_id=m.task_id AND q.answer_id=m.message_id)) ORDER BY m.seq`)
      .all(t.id).map(row => view(lookup(String(row.message_id)))).filter(Boolean);
    const request = lookup(t.root_message_id);
    const attachment = db.prepare("SELECT message_id FROM task_messages WHERE task_id=? AND kind='attachment'").get(t.id);
    const parent = attachment ? lookup(String(attachment.message_id)) : request?.parentId ? lookup(request.parentId) : null;
    const quoted = parent && parent.seq < t.start_seq ? view(parent) : undefined;
    // 仅引用了另一个任务的消息时，可以参考原文字，不暴露跨任务的取图入口。
    if (quoted && !attachment) delete quoted.imageCount;
    const target = t.trigger === 'followup'
      ? db.prepare('SELECT feishu_open_id FROM agents WHERE id=?').get(t.agent_id)?.feishu_open_id : undefined;
    const followups = t.trigger === 'followup' ? this.candidates(t).map(m => ({
      ...view(m), mentionedBot: m.mentionedBot, mentions: m.mentionedOpenIds,
      mentionsAssignee: !!target && m.mentionedOpenIds.includes(String(target)),
      repliesToQuestion: !!m.parentId && !!db.prepare('SELECT 1 FROM task_questions WHERE id=? AND reply_id=?')
        .get(t.question_id, m.parentId),
    })) : undefined;
    return { ok: true, task, messages, questions, quoted, followups, followupFrom: t.followup_from ?? undefined };
  }

  private wake(t: TaskRow, waitId: string): void {
    // 外部结果可能在 waiting 通过后、wake 送达前与分类交错。让设备保留同一回执重试。
    if (classifyingWait(t, waitId)) {
      throw new TaskError('WAIT_NOT_REGISTERED', '正在处理群内补充，请稍后重试本轮唤醒');
    }
    if (t.status !== 'WAITING_EXTERNAL' || t.wait_id !== waitId) {
      if (isFinal(t) || this.db.prepare('SELECT 1 FROM task_waits WHERE task_id=? AND wait_id=?').get(t.id,waitId)) {
        throw new TaskError('STALE_WAIT', '该轮等待已结束', 410);
      }
      throw new TaskError('WAIT_NOT_REGISTERED', '尚未登记该轮等待');
    }
    queueTurn(this.db, t, 'external', '本地外部事件已就绪。读取当前任务的本地记录，核实问题或结果，禁止重复提交操作。');
    this.inbox.notify(t.agent_id);
  }

  private restore(t: TaskRow, event: string): void {
    const from = t.followup_from;
    if (from !== 'WAITING_EXTERNAL' && from !== 'WAITING_USER') {
      throw new TaskError('WRONG_TURN', '无法恢复原等待状态');
    }
    t.trigger = from === 'WAITING_EXTERNAL' ? 'external' : 'answer';
    t.followup_from = null;
    this.db.prepare('UPDATE tasks SET followup_from=NULL,trigger=? WHERE id=?').run(t.trigger, t.id);
    transition(this.db, t, from, event);
  }

  private decide(t: TaskRow, a: Decision): void {
    const db = this.db;
    const messages = this.candidates(t);
    const last = messages.at(-1);
    if (!last && a.action !== 'ignore') throw new TaskError('NO_CANDIDATE', '本批次消息已失效');
    if (a.action === 'accept') {
      const m = messages.find(m => m.messageId === a.messageId);
      const q = db.prepare('SELECT * FROM task_questions WHERE task_id=? AND id=? AND closed=0')
        .get(t.id, t.question_id) as unknown as Question | undefined;
      if (t.followup_from !== 'WAITING_USER' || t.stop_reason || !q || q.confirmation || !m || m.createdAt >= t.deadline_at) {
        throw new TaskError('INVALID_ANSWER', '只能采纳本批次发起人在截止前对当前普通问题的补充');
      }
      db.prepare('DELETE FROM task_followups WHERE task_id=? AND batch=? AND message_id=?')
        .run(t.id, t.run_id, m.messageId);
      db.prepare('UPDATE task_followups SET batch=NULL WHERE task_id=? AND batch=?').run(t.id,t.run_id);
      acceptAnswer(db,t,q,m);
      this.inbox.notify(t.agent_id);
      return;
    }
    if (a.action === 'cancel') {
      stopTask(db,t,'cancel');
      this.inbox.notify(t.agent_id);
      return;
    }
    db.prepare('DELETE FROM task_followups WHERE task_id=? AND batch=?').run(t.id,t.run_id);
    this.restore(t, a.action);
    if (a.action === 'busy' && last) {
      enqueueReply(db, t.chat_id, last.messageId, '你还有一个任务未结束，请先完成或取消当前任务，再发起新任务。', t.id);
    }
  }

  private apply(t: TaskRow, a: Write): Reply {
    const db = this.db;
    const receipt = () => ({ ok: true, status: t.status, version: t.version, questionId: t.question_id ?? undefined });
    if (a.action === 'wake') {
      this.wake(t, a.waitId);
      return receipt();
    }
    this.checkLease(t, a);
    const seq = currentSeq(db, t.chat_id);
    if (t.trigger === 'followup' && t.followup_from === 'WAITING_USER' && Date.now() >= t.deadline_at) {
      stopTask(db, t, 'deadline');
      this.inbox.notify(t.agent_id);
      return receipt();
    }
    if (a.action === 'progress') {
      if (t.trigger === 'followup' && !this.candidates(t).length) throw new TaskError('NO_CANDIDATE', '本批次消息已失效');
      enqueueReply(db,t.chat_id,t.root_message_id,`［${t.id}］${a.text}`,t.id);
      return receipt();
    }
    if (a.action === 'ignore' || a.action === 'accept' || a.action === 'cancel' || a.action === 'busy') {
      if (t.trigger !== 'followup') throw new TaskError('WRONG_TURN','仅分类轮可处理后续消息');
      if (!finishRun(db, {runId: a.runId, deviceId: t.device_id, leaseId: a.leaseId, status: 'succeeded'})) {
        throw new TaskError('LEASE_LOST', '本轮运行已结束');
      }
      this.decide(t,a);
      return receipt();
    }
    if (t.trigger === 'followup') throw new TaskError('WRONG_TURN','分类轮不能直接改变原任务');
    const expired = Date.now() >= t.deadline_at;
    if (a.action === 'expire' && !expired) throw new TaskError('IN_WINDOW','尚未到达澄清截止时间');
    if (a.action === 'ask' && (t.stop_reason || t.trigger === 'cancel' || t.trigger === 'deadline')) {
      throw new TaskError('CANCELLING','取消或到期处理中的任务不能继续提问');
    }
    const status = a.action === 'fail' ? 'failed' : a.action === 'cancelled' ? 'canceled' : 'succeeded';
    const run = finishRun(db, {runId: a.runId, deviceId: t.device_id, leaseId: a.leaseId,
      status, result: 'text' in a ? a.text : null, sessionRef: a.sessionRef});
    if (!run) throw new TaskError('LEASE_LOST', '本轮运行已结束');
    if (a.sessionRef) updateConversationSession(db, t.conversation_id, a.sessionRef);
    switch (a.action) {
      case 'ask':
        if (expired) {
          stopTask(db,t,'deadline');
          this.inbox.notify(t.agent_id);
        } else ask(db, t, a.text, Boolean(a.confirmation),seq);
        break;
      case 'suspend': {
        const r = db.prepare('INSERT OR IGNORE INTO task_waits VALUES(?,?)').run(t.id, a.waitId);
        if (!r.changes) throw new TaskError('WAIT_REUSED','等待轮次标识不能复用');
        closeQuestion(db,t.id);
        db.prepare('UPDATE tasks SET wait_id=?,invalidated_message_id=NULL WHERE id=?').run(a.waitId,t.id);
        transition(db,t,'WAITING_EXTERNAL','suspend');
        break;
      }
      case 'reject': finishTask(db,t,'REJECTED',a.text); break;
      case 'fail': finishTask(db,t,'FAILED',a.text); break;
      case 'complete': finishTask(db,t,'COMPLETED',a.text); break;
      case 'cancelled': finishTask(db,t,'CANCELLED',a.text); break;
      case 'expire': finishTask(db,t,'EXPIRED',expiredText + '\n' + a.text); break;
    }
    return receipt();
  }

  /** 无显式动作的本地文本任务仍支持原有运行时的最终答复。 */
  report(device: Device, id: string, runId: string, report: RunReportRequest): void {
    atomic(this.db, () => {
      const t = this.owned(device,id);
      this.checkLease(t, {action:'context',version:t.version,runId,leaseId:report.leaseId});
      const run = finishRun(this.db, t.trigger === 'followup'
        ? { runId, deviceId: device.id, leaseId: report.leaseId, status: 'failed' }
        : { ...report, runId, deviceId: device.id });
      if (!run) throw new TaskError('LEASE_LOST','该轮任务已结束');
      if (t.trigger === 'followup') return this.interrupted(t);
      if (report.sessionRef) updateConversationSession(this.db,t.conversation_id,report.sessionRef);
      if (report.status === 'succeeded' && report.result?.trim() && !t.wait_id &&
        (t.trigger === 'request' || t.trigger === 'answer')) {
        finishTask(this.db,t,'COMPLETED',report.result.trim().slice(0,3500));
      } else if (report.status === 'succeeded' && t.trigger === 'deadline' && !t.wait_id) {
        finishTask(this.db,t,'EXPIRED',expiredText);
      } else {
        this.interrupted(t);
      }
    });
  }

  lostLease(run: Pick<RunRow, 'id' | 'task_id'>): void {
    if (!run.task_id) return;
    const t = getTask(this.db, run.task_id);
    if (t && t.run_id === run.id && t.status === 'RUNNING') this.interrupted(t);
  }

  private interrupted(t: TaskRow): void {
    if (t.trigger === 'followup') {
      // 分类失败不会改变原任务或外部等待。每条候选最多重试一次，下一批消息独立计数。
      this.db.prepare('DELETE FROM task_followups WHERE task_id=? AND batch=? AND attempts>=1')
        .run(t.id,t.run_id);
      this.db.prepare(`UPDATE task_followups SET batch=NULL,attempts=attempts+1,due_at=?
        WHERE task_id=? AND batch=?`).run(Date.now()+1000,t.id,t.run_id);
      this.restore(t, 'followup_interrupted');
      return;
    }
    finishTask(this.db,t,'FAILED','本轮处理未能确认最终结果。请核对实际执行情况，勿重复发起变更。');
  }
}
