// 供应商、凭据、外部工单与问题映射均不属于平台协议。
export const TASK_SQL = `
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL, root_message_id TEXT NOT NULL, creator_id TEXT NOT NULL,
  agent_id TEXT NOT NULL, device_id TEXT NOT NULL, conversation_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0,
  start_seq INTEGER NOT NULL, deadline_seq INTEGER NOT NULL,
  trigger TEXT NOT NULL, question_id TEXT, wait_id TEXT,
  run_id TEXT, updated_at TEXT NOT NULL,
  UNIQUE (chat_id, root_message_id)
);
CREATE INDEX tasks_by_window ON tasks(chat_id,status,deadline_seq);
ALTER TABLE runs ADD COLUMN task_id TEXT;
CREATE UNIQUE INDEX one_active_run_per_task ON runs(task_id)
  WHERE task_id IS NOT NULL AND status IN ('queued','running');
CREATE TABLE task_messages (
  task_id TEXT NOT NULL REFERENCES tasks(id), message_id TEXT NOT NULL,
  kind TEXT NOT NULL, seq INTEGER NOT NULL,
  PRIMARY KEY(task_id,message_id)
);
CREATE INDEX task_message_links ON task_messages(message_id);
CREATE TABLE task_questions (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), text TEXT NOT NULL,
  confirmation INTEGER NOT NULL, asked_seq INTEGER NOT NULL, reply_id TEXT,
  answer_id TEXT, closed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX task_question_replies ON task_questions(reply_id);
CREATE UNIQUE INDEX task_one_question ON task_questions(task_id) WHERE closed=0;
CREATE TABLE task_waits (
  task_id TEXT NOT NULL REFERENCES tasks(id), wait_id TEXT NOT NULL,
  PRIMARY KEY(task_id,wait_id)
);
CREATE TABLE task_events (
  id INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
  version INTEGER NOT NULL, event TEXT NOT NULL, created_at TEXT NOT NULL,
  request_id TEXT, fingerprint TEXT, response TEXT,
  UNIQUE(task_id,request_id)
);
CREATE INDEX task_history ON task_events(task_id,id);
CREATE TABLE task_outbox (
  id INTEGER PRIMARY KEY, uuid TEXT NOT NULL UNIQUE, chat_id TEXT NOT NULL,
  parent_id TEXT NOT NULL, task_id TEXT, question_id TEXT,
  text TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL DEFAULT 0, delivered_at INTEGER, message_id TEXT
);
CREATE INDEX task_outbox_due ON task_outbox(due_at) WHERE delivered_at IS NULL;
CREATE INDEX task_outbox_replies ON task_outbox(message_id);
`;
