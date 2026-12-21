import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from '../../../apps/platform/test/fixture.js';
import { PlatformApi } from '../src/api.js';
import { ConfigHandle, type BridgeConfig } from '../src/config.js';
import { Runner } from '../src/runner.js';

// 只有模型和飞书由测试替身模拟。运行进程、sa 子命令、本地 IPC、HTTP 及任务存储使用真实实现。
test('群内提问后释放运行，回复同一问题唤醒原会话，最终仅发一次结果', { skip: process.platform === 'win32' }, async t => {
  const { app, db, token, agent, start, emit, outbox, sent } = await setup();
  const home = mkdtempSync(join(tmpdir(), 'sa-roundtrip-'));
  const fake = join(home, 'fake-model.cjs');
  const vars = ['STAFF_AGENT_HOME', 'STAFF_AGENT_CODEX_BIN', 'STAFF_AGENT_CODEX_ARGS', 'STAFF_AGENT_TASK_CWD'];
  const saved = vars.map(k => process.env[k]);
  t.after(async () => {
    vars.forEach((key, i) => { if (saved[i] == null) delete process.env[key]; else process.env[key] = saved[i]; });
    await app.close();
    db.close();
    rmSync(home, { recursive: true });
  });
  process.env.STAFF_AGENT_HOME = home;
  delete process.env.STAFF_AGENT_TASK_CWD;
  process.env.STAFF_AGENT_CODEX_BIN = fake;
  process.env.STAFF_AGENT_CODEX_ARGS = '';
  writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const env = process.env;
assert.equal(fs.realpathSync(process.cwd()), fs.realpathSync(env.STAFF_AGENT_HOME));
const send = event => console.log(JSON.stringify(event));
const call = (...args) => {
  assert.ok(env.PATH.startsWith(env.SA_TASK_BIN + ':'));
  const result = JSON.parse(execFileSync('sa', ['task', ...args], {encoding:'utf8'}));
  assert.equal(result.ok, true);
  return result;
};
assert.ok(fs.readFileSync(0, 'utf8').includes(env.SA_TASK_ID));
send({type:'thread.started',thread_id:'session-1'});
const state = call('context');
assert.equal(state.task.id, env.SA_TASK_ID);
if (env.SA_TASK_TRIGGER === 'request') {
  assert.equal(call('search', '--keyword', '整理').messages.length, 1);
  assert.equal(call('ask', '--text', '需要哪段文字？').status, 'WAITING_USER');
} else {
  assert.equal(env.SA_TASK_TRIGGER, 'answer');
  assert.ok(process.argv.includes('session-1'));
  const q = state.questions.at(-1);
  assert.equal(q.id, env.SA_TASK_QUESTION_ID);
  assert.equal(q.answer.text, '今天开会');
  assert.equal(call('complete', '--text', '整理完成').status, 'COMPLETED');
}
send({type:'item.completed', item:{type:'agent_message',text:'不应发出的第二条结果'}});
send({type:'turn.completed'});
`, { mode: 0o700 });

  const platformUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PlatformApi(platformUrl, token);
  const config: BridgeConfig = {
    platformUrl, deviceToken: token, agentId: agent.id, agentName: 'test',
    runtime: 'codex', cwd: join(home, 'private'), taskCwd: home, workspaces: [], machineName: 'test', createdAt: '',
  };
  const runner = new Runner(api, new ConfigHandle(config));
  const request = start('bob', '整理一段文字');
  const turn = async () => {
    const res = await api.poll(
      { state: 'idle', activeRuns: 0, taskProtocol: 1, taskCapacity: 2 },
      AbortSignal.timeout(3_000),
    );
    assert.ok(res.run);
    assert.equal(res.run.task?.id, request.id);
    await runner.execute(res.run);
    await outbox.drain();
    await outbox.drain();
  };
  await outbox.drain();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.parent, request.root_message_id);
  await turn();
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.text, /需要哪段文字/);
  assert.equal(sent[1]!.parent, request.root_message_id);
  emit('bob', '今天开会', { parentId: sent[1]!.id });
  await turn();
  assert.equal(sent.length, 3);
  assert.equal(sent[2]!.parent, request.root_message_id);
  assert.equal(sent[2]!.text, '［' + request.id + '］整理完成');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(request.id)?.status, 'COMPLETED');
});
