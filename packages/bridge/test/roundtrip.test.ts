import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { delimiter } from 'node:path';
import { openTaskChannel } from '../src/task-channel.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from '../../../apps/platform/test/fixture.js';
import { PlatformApi } from '../src/api.js';
import { ConfigHandle, type BridgeConfig } from '../src/config.js';
import { Runner } from '../src/runner.js';

// 只有模型和飞书由测试替身模拟。运行进程、sa 子命令、本地 IPC、HTTP 及任务存储使用真实实现。
test('普通澄清忽略闲聊，裸 A 经独立分类轮转回原会话，最终仅发一次结果', { skip: process.platform === 'win32' }, async t => {
  const { app, db, token, agent, start, emit, outbox, sent, tick } = await setup();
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
const classify = env.SA_TASK_TRIGGER === 'followup';
send({type:'thread.started',thread_id:classify?'classification-session':'session-1'});
const state = call('context');
assert.equal(state.task.id, env.SA_TASK_ID);
if (env.SA_TASK_TRIGGER === 'request') {
  assert.equal(call('search', '--keyword', '整理').messages.length, 1);
  assert.equal(call('ask', '--text', '整理哪天的会议？A. 今天 B. 昨天').status, 'WAITING_USER');
} else if (classify) {
  assert.ok(!process.argv.includes('session-1'));
  assert.equal(state.followups.length, 1);
  const item = state.followups[0];
  if (item.text === 'A') call('accept', '--message-id', item.messageId);
  else {
    assert.equal(item.text,'周末去哪玩');
    call('ignore');
  }
} else {
  assert.equal(env.SA_TASK_TRIGGER, 'answer');
  assert.ok(process.argv.includes('session-1'));
  const q = state.questions.at(-1);
  assert.equal(q.id, env.SA_TASK_QUESTION_ID);
  assert.equal(q.answer.text, 'A');
  assert.ok(!JSON.stringify(state).includes('周末去哪玩'));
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
  const request = start('bob', '整理会议记录');
  const turn = async (trigger:string) => {
    tick();
    const res = await api.poll(
      { state: 'idle', activeRuns: 0, taskProtocol: 1, taskFollowups: true, taskCapacity: 2 },
      AbortSignal.timeout(3_000),
    );
    assert.ok(res.run);
    assert.equal(res.run.task?.id, request.id);
    assert.equal(res.run.task?.trigger,trigger);
    await runner.execute(res.run);
    await outbox.drain();
    await outbox.drain();
  };
  await outbox.drain();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.parent, request.root_message_id);
  await turn('request');
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.text, /整理哪天的会议/);
  assert.equal(sent[1]!.parent, request.root_message_id);
  emit('bob','周末去哪玩');
  await turn('followup');
  assert.equal(sent.length, 2);
  emit('bob','A');
  tick();
  const old=await api.poll({state:'idle',activeRuns:0,taskProtocol:1,taskCapacity:2}, AbortSignal.timeout(3_000));
  assert.equal(old.run,null);
  await turn('followup');
  await turn('answer');
  assert.equal(sent.length, 3);
  assert.equal(sent[2]!.parent, request.root_message_id);
  assert.equal(sent[2]!.text, '［' + request.id + '］整理完成');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get(request.id)?.status, 'COMPLETED');
});

test('真实 sa task image 经 HTTP 解密，上下文不含图片 key，临时图随轮次销毁', {skip:process.platform==='win32'}, async t => {
  const f = await setup(undefined,'chat','chat','chat');
  const home = mkdtempSync(join(tmpdir(), 'sa-image-test-'));
  const saved = process.env.STAFF_AGENT_HOME;
  process.env.STAFF_AGENT_HOME = home;
  t.after(async () => {
    if(saved===undefined) delete process.env.STAFF_AGENT_HOME;
    else process.env.STAFF_AGENT_HOME=saved;
    await f.app.close();
    f.db.close();
    rmSync(home, {recursive:true,force:true});
  });
  f.config.DATA_DIR=home;
  const keys = generateKeyPairSync('rsa',{modulusLength:2048,publicKeyEncoding:{type:'spki',format:'pem'},
    privateKeyEncoding:{type:'pkcs8',format:'pem'}});
  mkdirSync(join(home,'task-image-keys'));
  writeFileSync(join(home,'task-image-key.pem'),keys.privateKey,{mode:0o600});
  writeFileSync(join(home,'task-image-keys',f.device.id+'.pem'),keys.publicKey);
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR4QAAAAASUVORK5CYII=','base64');
  const img = f.emit('alice','',{messageType:'image',imageKeys:['img_stays_on_server']});
  f.client.getHistoryMessage=async ()=>img;
  f.client.getMessageImage=async ()=>bytes;
  f.emit('alice','@_user_1 读图',{parentId:img.messageId,mentionedOpenIds:['owner']});
  const run=(await f.poll())!;
  const platformUrl=await f.app.listen({host:'127.0.0.1',port:0});
  const api=new PlatformApi(platformUrl,f.token);
  const channel=await openTaskChannel(api,run,run.task!,new AbortController().signal);
  t.after(()=>channel.close());
  const call=async (...args:string[])=>{
    const {stdout}=await promisify(execFile)('sa',['task',...args],{
      env:{...process.env,...channel.env,PATH:channel.env.SA_TASK_BIN+delimiter+process.env.PATH}
    });
    assert.ok(!stdout.includes('img_stays_on_server') && !stdout.includes('base64') && !stdout.includes('envelope'));
    return JSON.parse(stdout);
  };
  assert.equal((await call('context')).quoted.imageCount,1);
  await assert.rejects(call('image','--message-id','other'));
  assert.equal(channel.actionFailed,false);
  const result=await call('image','--message-id',img.messageId);
  assert.equal(result.ok,true);
  assert.equal(result.index,1);
  assert.equal(result.mimeType,'image/png');
  assert.deepEqual(readFileSync(result.path),bytes);
  assert.equal(statSync(result.path).mode & 0o777,0o600);
  await call('complete','--text','已读取');
  assert.equal(existsSync(result.path),false);
});
