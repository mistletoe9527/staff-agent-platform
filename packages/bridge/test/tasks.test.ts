import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import type { TaskAction, RunAssignment, RunReportRequest, TaskAssignment } from '@staff-agent/shared';
import { CLARIFICATION_MS, PollRequestSchema, TaskAssignmentSchema } from '@staff-agent/shared';
import { PlatformApi, PlatformError } from '../src/api.js';
import { ConfigHandle, type BridgeConfig } from '../src/config.js';
import { Runner } from '../src/runner.js';
import { openTaskChannel, sendTaskAction, taskInstructions } from '../src/task-channel.js';
import { WakeOutbox } from '../src/task-wakes.js';

const task: TaskAssignment = {
  id: 't-1', chatId: 'a', creatorId: 'bob', startSeq: 13, deadlineSeq: 513,
  rootMessageId: 'm-1', version: 7, trigger: 'request',
};
const run: RunAssignment = {
  runId: 'r-1', leaseId: 'lease-1', conversationId: 'conv1', prompt: '示例',
  task, createdAt: new Date().toISOString(), sessionRef: null, cwd: null, timeoutSec: 10,
};

test('新轮询兼容原协议，澄清截止时间优先于旧的消息数限制', () => {
  const poll = { taskProtocol: 1, state: 'idle', activeRuns: 0 };
  assert.deepEqual(PollRequestSchema.parse(poll), poll);
  assert.equal(PollRequestSchema.parse({ ...poll, taskFollowups: true }).taskFollowups, true);
  assert.equal(CLARIFICATION_MS, 600_000);
  const next = TaskAssignmentSchema.parse({ ...task, trigger: 'followup', deadlineAt: CLARIFICATION_MS });
  const prompt = taskInstructions(next, '任意群消息');
  assert.match(prompt, /1970-01-01T00:10:00.000Z/);
  assert.match(prompt, /sa task accept --message-id/);
  assert.doesNotMatch(prompt, /513|任意群消息|sa task suspend/);
  assert.match(taskInstructions(TaskAssignmentSchema.parse(task), '示例'), /截止序号 513/);
});

test('分类命令通过真实 CLI 发送，进度不结束本轮，选择后不泄露会话或追加动作', async () => {
  for (const action of ['accept', 'busy', 'ignore', 'cancel']) {
    const calls: TaskAction[] = [];
    const next: TaskAssignment = { ...task, trigger: 'followup', questionId: 'q1' };
    const proxy = await openTaskChannel({
      async taskAction(_id, body) {
        calls.push(body);
        return { ok: true };
      },
    }, { ...run, sessionRef: 'original', task: next }, next, new AbortController().signal);
    try {
      const call = (...args: string[]) => promisify(execFile)('sa', ['task', ...args], {
        env: { ...process.env, ...proxy.env, PATH: proxy.env.SA_TASK_BIN + delimiter + process.env.PATH },
        shell: process.platform === 'win32',
      });
      const send = (op: string) => sendTaskAction(proxy.env.SA_TASK_SOCKET, { taskId: task.id, action: op });
      proxy.setSession('irrelevant');
      assert.equal((await send('complete')).code, 'WRONG_TURN');
      assert.equal((await send('cancelled')).code, 'WRONG_TURN');
      if (action === 'accept') {
        await assert.rejects(call('accept'), (e: { stdout: string }) => JSON.parse(e.stdout).code === 'INVALID_INPUT');
        assert.equal((await send('accept')).code, 'INVALID_INPUT');
      }
      if (action === 'ignore') {
        await call('progress', '--text', '仍在等待');
        assert.equal(calls[0]?.action, 'progress');
      }
      assert.equal(proxy.handled, false);
      await call(action, '--request-id', 'choose', ...(action === 'accept' ? ['--message-id', 'om_1'] : []));
      assert.equal(proxy.finished, true);
      assert.deepEqual(calls.at(-1), {
        action, version: task.version, runId: run.runId, leaseId: run.leaseId, requestId: 'choose',
        sessionRef: null, ...(action === 'accept' ? { messageId: 'om_1' } : {}),
      });
      assert.equal((await send('ignore')).code, 'RUN_CLOSED');
    } finally {
      proxy.close();
    }
  }
});

test('本机 CLI 使用当前轮次，查询、进度和提问共用本轮租约，不能串单', async t => {
  const calls: TaskAction[] = [];
  const proxy = await openTaskChannel({
    async taskAction(id, action) {
      assert.equal(id, task.id);
      calls.push(action);
      return { ok: true, action: action.action };
    },
  }, run, task, new AbortController().signal);
  t.after(() => proxy.close());
  proxy.setSession('session-here');
  const call = async (...args: string[]) => {
    const result = await promisify(execFile)('sa', ['task', ...args], {
      env: { ...process.env, ...proxy.env, PATH: proxy.env.SA_TASK_BIN + delimiter + process.env.PATH },
      shell: process.platform === 'win32',
    });
    return JSON.parse(result.stdout);
  };
  await assert.rejects(() => call('search'), (error: { stdout: string }) => JSON.parse(error.stdout).code === 'INVALID_INPUT');
  assert.equal((await call('messages', '--limit', '50', '--before', '13')).action, 'messages');
  assert.equal((await call('search', '--keyword', '会员', '--sender-id', 'bob')).action, 'search');
  assert.equal((await call('context')).action, 'context');
  assert.equal((await sendTaskAction(proxy.env.SA_TASK_SOCKET, { taskId: task.id, action: 'cancel' })).code, 'WRONG_TURN');
  assert.equal((await call('progress', '--text', '已收到')).action, 'progress');
  assert.equal((await sendTaskAction(proxy.env.SA_TASK_SOCKET, { taskId: 'other', action: 'context' })).code, 'TASK_MISMATCH');
  assert.equal(proxy.handled, false);
  assert.equal((await call('ask', '--text', '确定吗？', '--confirmation', '--request-id', 'rq1')).action, 'ask');
  assert.equal(proxy.handled, true);
  assert.deepEqual(calls.at(-1), {
    action: 'ask', text: '确定吗？', confirmation: true, requestId: 'rq1', version: 7,
    runId: run.runId, leaseId: run.leaseId, sessionRef: 'session-here',
  });
  assert.equal((await sendTaskAction(proxy.env.SA_TASK_SOCKET, { taskId: task.id, action: 'messages' })).code, 'RUN_CLOSED');
  assert.equal(calls.length, 5);
});

test('网络中断或外部事件先于等待登记时可重放，其他平台读不到该事件，失效轮次不再重试', async t => {
  const home = mkdtempSync(join(tmpdir(), 'sa-test-'));
  const old = process.env.STAFF_AGENT_HOME;
  process.env.STAFF_AGENT_HOME = home;
  t.after(() => {
    if (old === undefined) delete process.env.STAFF_AGENT_HOME;
    else process.env.STAFF_AGENT_HOME = old;
    rmSync(home, { recursive: true });
  });
  const account = { agentId: 'agent-1', platformUrl: 'https://example.test' };
  const calls: TaskAction[] = [];
  const api = {
    async taskAction(_taskId: string, body: TaskAction) {
      calls.push(body);
      if (calls.length === 1) throw new Error('network');
      if (calls.length === 2) throw new PlatformError('early', 409, 'WAIT_NOT_REGISTERED');
      if (calls.length === 4) throw new PlatformError('old', 410, 'STALE_WAIT');
      return { ok: true };
    },
  };
  const queue = new WakeOutbox(api, account);
  assert.deepEqual(await queue.submit(task.id, 'wait1', 'event1'), { ok: true, queued: true });
  const path = join(home, 'wake');
  const subdir = join(path, readdirSync(path)[0]!);
  assert.deepEqual(JSON.parse(readFileSync(join(subdir, readdirSync(subdir)[0]!), 'utf8')), {
    taskId: task.id, body: { action: 'wake', waitId: 'wait1', requestId: 'event1' },
  });
  await new WakeOutbox(api, { ...account, platformUrl: 'https://another.test' }).drain();
  assert.equal(calls.length, 1);
  const restarted = new WakeOutbox(api, account);
  await restarted.drain();
  assert.equal(readdirSync(subdir).length, 1);
  await restarted.drain();
  assert.equal(readdirSync(subdir).length, 0);
  assert.deepEqual(calls[1], calls[2]);
  await assert.rejects(() => restarted.submit(task.id, 'wait1', 'event2'), { code: 'STALE_WAIT' });
  await restarted.drain();
  assert.equal(calls.length, 4);
});

test('模拟运行时挂起释放任务，运行中续租，lease 丢失立即中断，日志与上报不含工具原文', { skip: process.platform === 'win32' }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'sa-test-'));
  const bin = join(home, 'fake-runtime');
  const vars = ['STAFF_AGENT_HOME', 'STAFF_AGENT_CODEX_BIN', 'STAFF_AGENT_CODEX_ARGS', 'STAFF_AGENT_TASK_CWD'];
  const saved = vars.map(k => process.env[k]);
  process.env.STAFF_AGENT_HOME = home;
  process.env.STAFF_AGENT_TASK_CWD = home;
  process.env.STAFF_AGENT_CODEX_BIN = bin;
  process.env.STAFF_AGENT_CODEX_ARGS = '';
  t.after(() => {
    vars.forEach((key, i) => { if (saved[i] == null) delete process.env[key]; else process.env[key] = saved[i]; });
    rmSync(home, { recursive: true });
  });
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
const assert = require('node:assert/strict');
const {execFileSync} = require('child_process');
const send = event => console.log(JSON.stringify(event));
const id = process.env.SA_TASK_ID;
assert.ok(process.env.PATH.startsWith(process.env.SA_TASK_BIN + ':'));
const prompt = fs.readFileSync(0, 'utf8');
assert.ok(prompt.includes('群任务协议'));
assert.ok(prompt.includes('513'));
assert.ok(!prompt.includes('INTERNAL_WORKSPACE'));
assert.equal(fs.realpathSync(process.cwd()), fs.realpathSync(process.env.STAFF_AGENT_TASK_CWD));
if (process.env.SA_TASK_TRIGGER === 'followup') {
  assert.ok(!process.argv.includes('original-session'));
  assert.ok(prompt.includes('sa task ignore'));
}
send({type:'thread.started',thread_id:'session-'+id});
send({type:'item.completed',item:{type:'command_execution',command:'PRIVATE_SENTINEL', aggregated_output:'PRIVATE_SENTINEL'}});
setTimeout(() => {
  if (id === 't-1' && process.env.SA_TASK_TRIGGER === 'external') {
    assert.ok(fs.existsSync('previous-exited'));
    fs.writeFileSync('resumed', '');
    try {
      execFileSync('sa', ['task','complete','--text','   ']);
      throw new Error('invalid text should fail');
    } catch (error) {
      assert.equal(JSON.parse(error.stdout).code, 'INVALID_INPUT');
    }
  } else if (id === 't-1') {
    const out = execFileSync('sa', ['task','suspend','--wait-id','wait1'], {encoding:'utf8'});
    assert.equal(JSON.parse(out).ok,true);
    setTimeout(() => fs.writeFileSync('previous-exited', ''), 180);
  }
  send({type:'item.completed',item:{type:'agent_message',text:id==='t-1'?'PRIVATE_SENTINEL':'已完成'}});
  send({type:'turn.completed'});
},250);
`, { mode: 0o700 });
  const config: BridgeConfig = {
    platformUrl: 'https://example.test', deviceToken: 'unused-device-token',
    agentId: 'agent-1', agentName: 'name', runtime: 'codex', cwd: join(home, 'legacy'),
    workspaces: [{ name: 'INTERNAL_WORKSPACE', cwd: home, description: null, createdAt: '' }], machineName: 'test', createdAt: '',
  };
  const api = new PlatformApi(config.platformUrl);
  const acks: string[] = [], steps: unknown[] = [], reports: RunReportRequest[] = [], actions: TaskAction[] = [];
  api.ack = async (id) => {
    if (id === 'lost' && acks.includes(id)) throw new PlatformError('lost', 409);
    acks.push(id);
  };
  api.taskAction = async (id, body) => {
    assert.equal(id, task.id);
    actions.push(body);
    return { ok: true };
  };
  api.steps = async (_id, _lease, batch) => { steps.push(...batch); };
  api.report = async (_id, result) => { reports.push(result); };
  const runner = new Runner(api, new ConfigHandle(config));
  await Promise.all([
    runner.execute({ ...run, prompt: '#列表', leaseMs: 300 }),
    runner.execute({ ...run, runId: 'r-2', leaseId: 'lease-2', task: { ...task, id: 't-2' }, leaseMs: 300 }),
    runner.execute({ ...run, runId: 'r-4', leaseId: 'lease-4', task: { ...task, trigger: 'external', version: 8 } }),
    runner.execute({ ...run, runId: 'lost', leaseId: 'lease-3', task: { ...task, id: 't-3' }, leaseMs: 300 }),
  ]);
  assert.ok(acks.filter(id => id === run.runId).length > 1);
  assert.equal(actions[0]?.action, 'suspend');
  assert.deepEqual(actions, [{ action: 'suspend', runId: run.runId, leaseId: run.leaseId,
    version: task.version, sessionRef: 'session-t-1', requestId: actions[0]?.requestId, waitId: 'wait1' }]);
  assert.equal(reports.length, 2);
  assert.equal(existsSync(join(home, 'resumed')), true);
  assert.equal(existsSync(join(home, 'legacy')), false);
  assert.equal(reports[1]?.sessionRef, 'session-t-1');
  assert.equal(reports[1]?.status, 'failed');
  assert.equal(reports[1]?.result, undefined);
  assert.equal(reports[0]?.sessionRef, 'session-t-2');
  assert.equal(reports[0]?.result, '已完成');
  assert.equal(steps.length, 0);
  // 即使分类运行时忘记调用终结命令，也不能将闲聊或临时会话上报为原任务的结果。
  await runner.execute({ ...run, runId: 'classify', sessionRef: 'original-session',
    task: { ...task, id: 't-4', trigger: 'followup' } });
  assert.equal(reports[2]?.status, 'succeeded');
  assert.equal(reports[2]?.result, undefined);
  assert.equal(reports[2]?.sessionRef, null);
  process.env.STAFF_AGENT_TASK_CWD = 'relative-path';
  await runner.execute({ ...run, runId: 'r-5' });
  process.env.STAFF_AGENT_TASK_CWD = join(home, 'missing');
  await runner.execute({ ...run, runId: 'r-6' });
  assert.equal(reports.length, 5);
  assert.ok(reports.slice(3).every(result => result.status === 'failed' && !result.sessionRef));
  assert.equal(existsSync(join(home, 'missing')), false);
  assert.doesNotMatch(JSON.stringify([steps, reports]), /PRIVATE_SENTINEL|INTERNAL_WORKSPACE/);
});
