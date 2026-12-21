import type { TaskAction, TaskImageRequest, RunReportRequest } from '@staff-agent/shared';
import type { Db } from '../db/client.js';
import type { Device } from '../domain/devices.js';
import { finishRun, type RunRow } from '../domain/runs.js';
import { updateConversationSession } from '../domain/conversations.js';
import {
  ask, assignment, atomic, closeQuestion, expiredText, finishTask, getTask, isFinal, queueTurn, transition,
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
        return { ok: true, waiting, status: t.status };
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

  private context(t: TaskRow, a: Read): Reply {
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
        return { id: q.id, text: q.text, confirmation: Boolean(q.confirmation), closed: Boolean(q.closed), answer };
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
    return { ok: true, task, messages, questions, quoted };
  }

  private wake(t: TaskRow, waitId: string): void {
    if (t.status !== 'WAITING_EXTERNAL' || t.wait_id !== waitId) {
      if (isFinal(t) || this.db.prepare('SELECT 1 FROM task_waits WHERE task_id=? AND wait_id=?').get(t.id,waitId)) {
        throw new TaskError('STALE_WAIT', '该轮等待已结束', 410);
      }
      throw new TaskError('WAIT_NOT_REGISTERED', '尚未登记该轮等待');
    }
    queueTurn(this.db, t, 'external', '本地外部事件已就绪。读取当前任务的本地记录，核实问题或结果，禁止重复提交操作。');
    this.inbox.notify(t.agent_id);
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
    if (a.action === 'progress') {
      enqueueReply(db,t.chat_id,t.root_message_id,`［${t.id}］${a.text}`,t.id);
      return receipt();
    }
    if (a.action === 'expire' && seq < t.deadline_seq) throw new TaskError('IN_WINDOW','尚未到达截止位置');
    if (a.action === 'ask' && seq >= t.deadline_seq && t.wait_id) {
      throw new TaskError('RECONCILE', '窗口已满，先核实外部变更，再报告实际结果');
    }
    if (a.action === 'ask' && t.trigger === 'cancel') throw new TaskError('CANCELLING','取消中的任务不能继续提问');
    const status = a.action === 'fail' ? 'failed' : a.action === 'cancelled' ? 'canceled' : 'succeeded';
    const run = finishRun(db, {runId: a.runId, deviceId: t.device_id, leaseId: a.leaseId,
      status, result: 'text' in a ? a.text : null, sessionRef: a.sessionRef});
    if (!run) throw new TaskError('LEASE_LOST', '本轮运行已结束');
    if (a.sessionRef) updateConversationSession(db, t.conversation_id, a.sessionRef);
    switch (a.action) {
      case 'ask':
        if (seq >= t.deadline_seq) {
          if (t.trigger !== 'deadline') {
            queueTurn(db,t,'deadline','窗口已满。核对全部窗口内证据，缺项请调用 expire 关闭本任务。');
            this.inbox.notify(t.agent_id);
          } else finishTask(db,t,'EXPIRED',expiredText);
        } else ask(db, t, a.text, Boolean(a.confirmation),seq);
        break;
      case 'suspend': {
        const r = db.prepare('INSERT OR IGNORE INTO task_waits VALUES(?,?)').run(t.id, a.waitId);
        if (!r.changes) throw new TaskError('WAIT_REUSED','等待轮次标识不能复用');
        closeQuestion(db,t.id);
        db.prepare('UPDATE tasks SET wait_id=? WHERE id=?').run(a.waitId,t.id);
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
      const run = finishRun(this.db, { ...report, runId, deviceId: device.id });
      if (!run) throw new TaskError('LEASE_LOST','该轮任务已结束');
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
    if (t && t.run_id === run.id && !isFinal(t)) this.interrupted(t);
  }

  private interrupted(t: TaskRow): void {
    finishTask(this.db,t,'FAILED','本轮处理未能确认最终结果。请核对实际执行情况，勿重复发起变更。');
  }
}
