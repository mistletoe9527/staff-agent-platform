import type { TaskAssignment, TaskStatus } from '@staff-agent/shared';
import type { Db } from '../db/client.js';
import { newId, nowIso } from '../util/ids.js';
import { createRun } from './runs.js';
import { updateConversationSession } from './conversations.js';
import { enqueueReply } from '../services/task-outbox.js';

export interface TaskRow {
  id: string;
  status: TaskStatus;
  version: number;
  agent_id: string;
  device_id: string;
  conversation_id: string;
  chat_id: string;
  creator_id: string;
  root_message_id: string;
  question_id: string | null;
  wait_id: string | null;
  trigger: TaskAssignment['trigger'];
  start_seq: number;
  deadline_seq: number;
  deadline_at: number;
  stop_reason: 'cancel' | 'deadline' | null;
  followup_from: 'WAITING_USER' | 'WAITING_EXTERNAL' | null;
  invalidated_message_id: string | null;
  run_id: string;
}

export interface Question {
  id: string;
  task_id: string;
  text: string;
  confirmation: number;
  reply_id: string | null;
  answer_id: string | null;
  previous_answer_id: string | null;
  closed: number;
}

export function getTask(db: Db, id: string): TaskRow | undefined {
  return db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as unknown as TaskRow | undefined;
}

export function assignment(t: TaskRow): TaskAssignment {
  return {
    id: t.id, version: t.version, trigger: t.trigger, chatId: t.chat_id, creatorId: t.creator_id,
    startSeq: t.start_seq, deadlineSeq: t.deadline_seq, rootMessageId: t.root_message_id,
    deadlineAt: t.deadline_at, invalidatedMessageId: t.invalidated_message_id ?? undefined,
    questionId: t.question_id ?? undefined, waitId: t.wait_id ?? undefined,
  };
}

export function atomic<T>(db: Db, fn: () => T): T {
  // 入站群消息可能已经在历史补拉的事务内。
  db.exec('SAVEPOINT task_op');
  try {
    const result = fn();
    db.exec('RELEASE task_op');
    return result;
  } catch (error) {
    db.exec('ROLLBACK TO task_op; RELEASE task_op');
    throw error;
  }
}

export const isFinal = (t: TaskRow) => ['REJECTED','EXPIRED','COMPLETED','FAILED','CANCELLED'].includes(t.status);

export function transition(db: Db, t: TaskRow, status: TaskStatus, event: string): void {
  const now = nowIso();
  const result = db.prepare(`UPDATE tasks SET status=?,version=version+1,updated_at=?
    WHERE id=? AND version=?`).run(status, now, t.id, t.version);
  if (!result.changes) throw new Error('任务版本冲突');
  t.status = status;
  t.version++;
  db.prepare('INSERT INTO task_events(task_id,version,event,created_at) VALUES(?,?,?,?)')
    .run(t.id, t.version, event, now);
}

export function closeQuestion(db: Db, taskId: string): void {
  db.prepare('UPDATE task_questions SET closed=1 WHERE task_id=? AND closed=0').run(taskId);
}

export function invalidateRun(db: Db, t: TaskRow): void {
  db.prepare(`UPDATE runs SET status='canceled',ended_at=?,lease_id=NULL,lease_expires_at=NULL
    WHERE id=? AND status IN ('queued','running')`).run(nowIso(), t.run_id);
  updateConversationSession(db, t.conversation_id, null);
}

export function queueTurn(db: Db, t: TaskRow, trigger: TaskAssignment['trigger'], prompt: string): void {
  const conversation = db.prepare('SELECT session_ref FROM conversations WHERE id=?')
    .get(t.conversation_id) as { session_ref: string | null };
  const run = createRun(db, {
    agentId: t.agent_id, deviceId: t.device_id, conversationId: t.conversation_id,
    taskId: t.id, sessionRef: trigger === 'followup' ? null : conversation.session_ref, feishuChatId: t.chat_id,
    createdByOpenId: t.creator_id, feishuMessageId: t.root_message_id, prompt,
  });
  db.prepare('UPDATE tasks SET run_id=?,trigger=? WHERE id=?').run(run.id, trigger, t.id);
  t.run_id = run.id;
  t.trigger = trigger;
  transition(db, t, 'QUEUED', trigger);
}

export function ask(db: Db, t: TaskRow, text: string, confirmation: boolean, seq: number): string {
  closeQuestion(db, t.id);
  db.prepare('UPDATE tasks SET invalidated_message_id=NULL WHERE id=?').run(t.id);
  const id = newId('q');
  db.prepare('INSERT INTO task_questions(id,task_id,text,confirmation,asked_seq) VALUES(?,?,?,?,?)')
    .run(id, t.id, text, Number(confirmation), seq);
  db.prepare('UPDATE tasks SET question_id=? WHERE id=?').run(id, t.id);
  t.question_id = id;
  transition(db, t, 'WAITING_USER', 'ask');
  enqueueReply(db, t.chat_id, t.root_message_id, `［${t.id}］${text}${confirmation ? '\n请由发起人直接回复本条消息，或带上任务号。' : ''}`, t.id, id);
  return id;
}

export function finishTask(db: Db, t: TaskRow, status: TaskStatus, text: string): void {
  closeQuestion(db, t.id);
  db.prepare('DELETE FROM task_followups WHERE task_id=?').run(t.id);
  db.prepare('UPDATE tasks SET followup_from=NULL WHERE id=?').run(t.id);
  transition(db, t, status, status);
  // 保留工作区原有的业务拒绝话术。其余消息标明任务，便于区分同群并发。
  const content = status === 'REJECTED' ? text : `［${t.id}］${text}`;
  enqueueReply(db, t.chat_id, t.root_message_id, content, t.id);
}

export const expiredText = '任务已关闭。从发起算起 10 分钟内未完成需求澄清，请补齐信息后重新发起。';

// 所有调用者在同一事务中验证状态、处理租约并通知 inbox。
export function stopTask(db: Db, t: TaskRow, reason: 'cancel' | 'deadline'): void {
  if (isFinal(t) || t.stop_reason) return;
  const liveWork = t.status === 'RUNNING' && t.trigger !== 'followup';
  if (t.status === 'RUNNING' || t.status === 'QUEUED') invalidateRun(db, t);
  closeQuestion(db, t.id);
  db.prepare('DELETE FROM task_followups WHERE task_id=?').run(t.id);
  db.prepare('UPDATE tasks SET followup_from=NULL,stop_reason=? WHERE id=?').run(reason,t.id);
  t.stop_reason = reason;
  t.followup_from = null;
  if (t.wait_id || (liveWork && reason === 'cancel')) {
    queueTurn(db, t, reason, (reason === 'cancel' ? '发起人要求取消。' : '已到 10 分钟澄清截止时间。') +
      '禁止新操作。先核对外部操作及已执行部分，停止后报告实际结果。');
  } else if (reason === 'cancel') finishTask(db, t, 'CANCELLED', '已取消任务。');
  else finishTask(db, t, 'EXPIRED', expiredText);
}

export function acceptAnswer(db: Db, t: TaskRow, q: Question, m: import('../feishu/stream.js').StoredMessage): void {
  if (m.chatId !== t.chat_id || m.senderOpenId !== t.creator_id || m.revoked ||
      q.id !== t.question_id || q.task_id !== t.id || q.closed || t.stop_reason || m.createdAt >= t.deadline_at) {
    throw new Error('答复已失效');
  }
  db.prepare('UPDATE task_questions SET closed=1, answer_id=? WHERE id=?').run(m.messageId, q.id);
  db.prepare("INSERT INTO task_messages VALUES(?,?, 'answer',?)").run(t.id, m.messageId, m.seq);
  db.prepare('UPDATE tasks SET followup_from=NULL, invalidated_message_id=NULL WHERE id=?').run(t.id);
  const body = m.text.replace(/@_user_\d+|@_all/g,' ').replace(t.id,'').trim();
  queueTurn(db, t, 'answer', (q.confirmation ? '明确回复' : '已采纳补充，不能作为操作授权') +
    `（${m.senderOpenId}）\n问题：${q.text}\n消息：${body}${m.imageCount ? ' [图片，请查看本次答复]' : ''}`);
}
