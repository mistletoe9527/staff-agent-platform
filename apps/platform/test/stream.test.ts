import test from 'node:test';
import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { setup as platform } from './fixture.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/util/logger.js';
import {
  FeishuClient, NoopFeishuClient, ReplyUnavailableError, type FeishuPort, type IncomingMessage,
} from '../src/feishu/client.js';
import { listHistory, normalizeMessage } from '../src/feishu/messages.js';
import {
  CHAT_STREAM_SQL, ChatStream, currentSeq, getMessage, isSynced, readMessages, type StoredMessage,
} from '../src/feishu/stream.js';

const logger = { ...createLogger('error'), error() {} };
const sample = (messageId: string, createdAt: number, values: Partial<IncomingMessage> = {}): IncomingMessage => ({
  messageId, chatId: 'c', chatType: 'group', threadId: null, senderOpenId: 'u1', messageType: 'text',
  text: messageId, mentionedBot: false, mentionedOpenIds: [], createdAt, ...values,
});

function setup(history: FeishuPort['history'] = async function* () {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(CHAT_STREAM_SQL);
  const client: FeishuPort = Object.assign(new NoopFeishuClient(logger), { history });
  const messages: StoredMessage[] = [];
  const invalidated: StoredMessage[] = [];
  const opts = { db, logger, client, chatIds: ['c'],
    onMessage: (m: StoredMessage) => messages.push(m), onInvalidate: (m: StoredMessage) => invalidated.push(m) };
  const stream = new ChatStream(opts);
  return { db, stream, messages, invalidated, opts };
}

test('白名单、排序、去重、首次只导入历史上下文，最新优先检索且不串群', async () => {
  const { db, stream, messages } = setup(async function* () {
    yield sample('prev', at - 30_000, { mentionedBot: true });
  });
  const at = Date.now();
  stream.accept(sample('ignored', at, { chatId: 'foreign' }));
  stream.accept(sample('c', at + 2, { messageType: 'image', text: '' }));
  stream.accept(sample('b', at, { senderOpenId: 'u2', text: 'AA_100%' }));
  stream.accept(sample('a', at));
  stream.accept(sample('a', at));
  assert.equal(isSynced(db, 'c'), false);
  stream.flush(at + 5_000);
  assert.equal(currentSeq(db, 'c'), 0);
  await stream.sync();
  assert.equal(isSynced(db, 'c'), true);
  assert.equal(currentSeq(db, 'c'), 1);
  stream.flush(at + 5_000);
  stream.accept(sample('b', at));
  stream.flush(at + 6_000);
  assert.deepEqual(messages.map(m => [m.messageId, m.seq]), [['a', 2], ['b', 3], ['c', 4]]);
  assert.equal(getMessage(db, 'foreign', 'a'), null);
  assert.equal(getMessage(db, 'c', 'prev')?.text, 'prev');
  assert.equal(currentSeq(db, 'foreign'), 0);
  assert.deepEqual(readMessages(db, 'c', { limit: 50, after: 1, before: 4 }).map(m => m.messageId), ['b', 'a']);
  assert.deepEqual(readMessages(db, 'c', { limit: 1, senderId: 'u2', keyword: 'a_100%' }).map(m => m.messageId), ['b']);
  assert.deepEqual(readMessages(db, 'foreign', { limit: 1 }), []);
  db.close();
});

test('断线补拉缺页时不推进计数，恢复后与在线事件合并，跨重启不丢失', async () => {
  const { db, opts, stream, messages } = setup();
  const now = Date.now();
  await stream.sync(now);
  stream.accept(sample('a', now));
  stream.flush(now + 2_000);
  stream.stop();
  let fail = true;
  opts.client.history = async function* () {
    yield sample('c', now + 200);
    if (fail) throw new Error('无权或网络失败');
    yield sample('b', now + 100);
    yield sample('a', now);
  };
  const reconnected = new ChatStream(opts);
  reconnected.accept(sample('d', now + 300));
  await reconnected.sync(now + 3_000);
  assert.equal(isSynced(db, 'c'), false);
  assert.equal(currentSeq(db, 'c'), 1);
  fail = false;
  const restarted = new ChatStream(opts);
  await restarted.sync(now + 4_000);
  assert.equal(isSynced(db, 'c'), true);
  assert.deepEqual(messages.map(m => m.messageId), ['a', 'b', 'c', 'd']);
  assert.equal(currentSeq(db, 'c'), 4);
  restarted.accept(sample('unexpected', now + 50));
  restarted.flush(now + 5_000);
  assert.equal(isSynced(db, 'c'), false);
  await restarted.sync(now + 6_000);
  assert.equal(isSynced(db, 'c'), false);
  assert.equal(currentSeq(db, 'c'), 4);
  db.close();
});

test('在线倒序补拉期间定时 flush 不偷跑，后续缺页不派单，重试成功统一排序', async () => {
  const { db, opts, stream, messages } = setup();
  const now = Date.now();
  await stream.sync(now);
  stream.accept(sample('a', now));
  stream.flush(now + 3000);
  let fail = true;
  let wasSynced = true;
  opts.client.history = async function* () {
    yield sample('c', now + 200, { mentionedBot: true });
    wasSynced = isSynced(db, 'c');
    stream.accept(sample('d', now + 300));
    stream.flush(now + 61_000);
    if (fail) throw new Error('第二页读取失败');
    yield sample('b', now + 100);
  };
  await stream.sync(now + 61_000);
  assert.equal(wasSynced, false);
  assert.equal(isSynced(db, 'c'), false);
  assert.deepEqual(messages.map(m => m.messageId), ['a']);
  fail = false;
  await stream.sync(now + 62_000);
  assert.equal(isSynced(db, 'c'), true);
  assert.deepEqual(messages.map(m => m.messageId), ['a', 'b', 'c', 'd']);
  db.close();
});

test('根消息先编辑后撤回，旧运行失效，真正撤回只取消一次', async t => {
  const f = await platform();
  t.after(async () => { await f.app.close(); f.db.close(); });
  const task = f.start('A', '原始请求');
  const original = getMessage(f.db, 'chat', task.root_message_id)!;
  f.stream.accept({ ...original, text: '新请求', edited: true });
  assert.equal(getMessage(f.db, 'chat', task.root_message_id), null);
  const state = () => f.db.prepare('SELECT status,trigger,version FROM tasks WHERE id=?').get(task.id)!;
  assert.equal(state().trigger, 'answer');
  f.stream.recall('chat', task.root_message_id);
  const closed = state();
  assert.equal(closed.status, 'CANCELLED');
  f.stream.recall('chat', task.root_message_id);
  assert.deepEqual(state(), closed);
  assert.equal(await f.poll(), null);
});

test('在线巡检只按 ID 补核仍被引用且未出现在本轮列表中的回答，编辑后废弃旧批准', async t => {
  const f = await platform();
  t.after(async () => { await f.app.close(); f.db.close(); });
  const client: FeishuPort = f.client;
  const calls: string[] = [];
  const task = f.start('A', '授权');
  await f.action((await f.poll())!, 'ask', { text: '请确认', confirmation: true });
  const answer = f.emit('A', task.id + ' 确认');
  await f.action((await f.poll())!, 'suspend', { waitId: 'active' });
  const other = f.start('B', '已完成');
  await f.action((await f.poll())!, 'ask', { text: '请确认', confirmation: true });
  f.emit('B', other.id + ' 确认');
  await f.action((await f.poll())!, 'complete', { text: '已完成' });
  const now = Date.now();
  client.history = async function* () { yield answer; };
  client.getHistoryMessage = async (_chat, id) => {
    calls.push(id);
    return { ...answer, edited: true, text: '不同意' };
  };
  await f.stream.sync(now + 180_000);
  assert.equal(isSynced(f.db, 'chat'), true);
  assert.deepEqual(calls, []);
  let from = 0;
  client.history = async function* (_chat, since) { from = since; };
  await f.stream.sync(now + 240_000);
  assert.ok(from > answer.createdAt!);
  assert.deepEqual(calls, [answer.messageId]);
  assert.equal(isSynced(f.db, 'chat'), true);
  assert.equal(getMessage(f.db, 'chat', answer.messageId), null);
  assert.equal((await f.poll())!.task?.trigger, 'answer');
});

test('执行前按任务校验当前批准，网络失败不误撤回，真实撤回后旧等待不再有效', async t => {
  let stream: ChatStream;
  const f = await platform(id => stream.verifyTask(id));
  stream = f.stream;
  t.after(async () => { await f.app.close(); f.db.close(); });
  const client: FeishuPort = f.client;
  const task = f.start('A', '等待异步操作');
  await f.action((await f.poll())!, 'ask', { text: '目标？' });
  const message=f.emit('A', task.id + ' 目标一');
  const classify=(await f.poll())!;
  assert.equal(classify.task?.trigger,'followup');
  await f.action(classify,'accept',{messageId:message.messageId});
  await f.action((await f.poll())!, 'ask', { text: '请确认', confirmation: true });
  const answer = f.emit('A', task.id + ' 确认');
  await f.action((await f.poll())!, 'suspend', { waitId: 'w' });
  const check = async () => (await f.post('tasks/' + task.id + '/action', { action: 'waiting', waitId: 'w' })).waiting;
  client.getHistoryMessage = async () => { throw new Error('服务不可用'); };
  assert.equal(await check(), false);
  assert.ok(getMessage(f.db, 'chat', answer.messageId));
  const checked: string[] = [];
  client.getHistoryMessage = async (_chat, id) => { checked.push(id); return answer; };
  assert.equal(await check(), true);
  assert.deepEqual(checked, [answer.messageId]);
  client.getHistoryMessage = async () => null;
  assert.equal(await check(), false);
  assert.equal(getMessage(f.db, 'chat', answer.messageId), null);
  assert.equal((await f.poll())!.task?.trigger, 'answer');
});

test('只读选项 A 不按授权复核，历史仅标记更新时继续原单，真实改动使旧答复失效', async t => {
  const f = await platform();
  t.after(async () => { await f.app.close(); f.db.close(); });
  const task = f.start('A','查询登录记录');
  await f.action((await f.poll())!,'ask',{text:'统计哪个时间范围？A. 今天 B. 昨天'});
  const answer = f.emit('A','A');
  const classify = (await f.poll())!;
  assert.equal(classify.task?.trigger,'followup');
  await f.action(classify,'accept',{messageId:answer.messageId});
  const turn = (await f.poll())!;
  assert.equal(turn.task?.trigger,'answer');
  await f.action(turn,'suspend',{waitId:'query'});
  const check=async()=> (await f.post('tasks/'+task.id+'/action',{action:'waiting',waitId:'query'})).waiting;
  const updated = {...answer, edited:true, updatedAt:answer.createdAt! + 200};
  let reads=0;
  f.client.getHistoryMessage=async()=>{ reads++; return updated; };
  assert.equal(await check(),true);
  assert.equal(reads,0);
  f.stream.accept(updated);
  assert.equal(await check(),true);
  assert.equal(await f.poll(),null);
  f.stream.accept({...updated,text:'B'});
  assert.equal(await check(),false);
  const invalidated=(await f.poll())!;
  assert.equal(invalidated.task?.trigger,'answer');
  const ctx=await f.action(invalidated,'context');
  assert.equal(ctx.task.invalidatedMessageId,answer.messageId);
  assert.equal(ctx.questions[0].answer,undefined);
});

test('撤回先到、重复撤回、编辑和绑定码只占原序号，正文不再可读，保留清理不等于撤回', async () => {
  const { db, stream, invalidated } = setup();
  const now = Date.now();
  await stream.sync();
  stream.recall('c', 'x1');
  stream.accept(sample('x1', now));
  stream.accept(sample('x2', now + 1));
  stream.accept(sample('x3', now + 2));
  stream.accept(sample('x4', now + 3, { text: '@_user_1 123456', mentionedBot: true }));
  stream.accept(sample('x5', now + 4));
  stream.flush(now + 5_000);
  stream.recall('c', 'x2');
  stream.recall('c', 'x2');
  stream.accept(sample('x3', now + 2, { updatedAt: now + 10_000, text: '偷偷修改' }));
  stream.accept(sample('x3', now + 2));
  assert.equal(currentSeq(db, 'c'), 5);
  assert.deepEqual(invalidated.map(m => [m.messageId, m.revoked]), [['x2', true], ['x3', false]]);
  assert.deepEqual(readMessages(db, 'c', { limit: 50 }).map(m => m.messageId), ['x5']);
  assert.equal(db.prepare("SELECT count(*) AS n FROM chat_messages WHERE text<>''").get()?.n, 1);
  stream.purge(now + 8 * 86_400_000);
  assert.equal(currentSeq(db, 'c'), 5);
  assert.equal(invalidated.length, 2);
  assert.equal(getMessage(db, 'c', 'x5'), null);
  db.close();
});

test('业务回调异常回滚派单和群序号，可继续重试', async () => {
  const { db, opts } = setup();
  const now = Date.now();
  let fail = true;
  db.exec('CREATE TABLE seen(id TEXT PRIMARY KEY)');
  const stream = new ChatStream({ ...opts, onMessage: m => {
    db.prepare('INSERT INTO seen VALUES (?)').run(m.messageId);
    if (fail) throw new Error('handler failed');
  } });
  await stream.sync();
  stream.accept(sample('x', now));
  assert.throws(() => stream.flush(now + 3000), /handler failed/);
  assert.equal(currentSeq(db, 'c'), 0);
  assert.equal(db.prepare('SELECT id FROM seen').get(), undefined);
  fail = false;
  stream.flush(now + 3000);
  assert.equal(currentSeq(db, 'c'), 1);
  assert.equal(db.prepare('SELECT id FROM seen').get()?.id, 'x');
  db.close();
});

test('长连接消息解析保留引用，机器人自身及系统不计数', () => {
  const raw = {
    sender: { sender_type: 'user', sender_id: { open_id: 'u1' } },
    message: { message_id: 'msg', message_type: 'text', content: '{"text":"Hi"}',
      mentions: [{ key: '@_user_1', id: { open_id: 'bot' }, name: 'bot' },
        { key: '@_user_2', id: { open_id: 'owner' }, name: 'owner' }],
      chat_type: 'group', chat_id: 'c', thread_id: 'thread', parent_id: 'p', root_id: 'r', create_time: '1000' },
  };
  const msg = normalizeMessage(raw, 'bot');
  assert.equal(msg?.text, 'Hi');
  assert.equal(msg?.parentId, 'p');
  assert.equal(msg?.rootId, 'r');
  assert.equal(msg?.threadId, 'thread');
  assert.equal(msg?.mentionedBot, true);
  assert.deepEqual(msg?.mentionedOpenIds, ['owner']);
  raw.message.message_type = 'system';
  assert.equal(normalizeMessage(raw, 'bot'), null);
  raw.message.message_type = 'post';
  raw.message.content = JSON.stringify({ content: [[{ tag: 'text', text: '富文本' }]] });
  assert.equal(normalizeMessage(raw, 'bot')?.text, '富文本');
  raw.sender.sender_type = 'app';
  assert.equal(normalizeMessage(raw, 'bot'), null);
});

test('翻页补拉群消息和话题回复，包括机器人发布的话题与旧话题，分页损坏时报错', async () => {
  const user = { sender_type: 'user', id: 'u1', id_type: 'open_id' };
  const row = { chat_id: 'c', msg_type: 'text', sender: user, body: { content: '{"text":"payload"}' }, create_time: '6000' };
  const calls: string[] = [];
  const messages: IncomingMessage[] = [];
  for await (const m of listHistory(async payload => {
    const params = payload!.params;
    calls.push(params.container_id);
    if (params.container_id_type === 'thread') {
      assert.equal(params.start_time, undefined);
      assert.equal(params.end_time, undefined);
      return { data: { items: [
        { ...row, message_id: 'reply-' + params.container_id, thread_id: params.container_id },
        { ...row, message_id: 'old', create_time: '4999' },
      ] } };
    }
    assert.equal(params.start_time, '5');
    if (params.page_token) return { data: { items: [{ ...row, message_id: 'm1' }] } };
    return { data: { has_more: true, page_token: 'p2', items: [
      { ...row, message_id: 'bot-message', sender: { ...user, sender_type: 'app' }, thread_id: 'th' },
      { ...row, message_id: 'later', create_time: '7001' },
    ] } };
  }, 'bot', 'c', 5000, 7000, ['prev'])) messages.push(m);
  assert.deepEqual(calls, ['c', 'c', 'prev', 'th']);
  assert.deepEqual(messages.map(m => m.messageId), ['m1', 'reply-prev', 'reply-th']);
  const broken = listHistory(async () => ({ data: { has_more: true } }), 'bot', 'c', 5000, 7000, []);
  await assert.rejects(() => broken.next(), /分页中断/);
});

test('引用回复传递稳定 uuid 和回执 ID，权限与网络错误不能当作已撤回', async () => {
  const client = new FeishuClient(loadConfig({
    ADMIN_PASSWORD: 'test-test', FEISHU_ENABLED: 'false', FEISHU_APP_ID: 'mock', FEISHU_APP_SECRET: 'mock',
  }), logger);
  const sdk = client['client'].im.v1.message;
  sdk.reply = async args => {
    assert.equal(args?.data.uuid, 'uuid');
    return { code: 0, data: { message_id: 'receipt' } };
  };
  assert.equal(await client.replyTracked('orig', 'test', 'uuid'), 'receipt');
  sdk.reply = async () => ({ code: 230027 });
  await assert.rejects(() => client.replyTracked('orig', 'test', 'uuid'), /230027/);
  sdk.reply = async () => { throw { response: { data: { code: 230011 } } }; };
  await assert.rejects(() => client.replyTracked('orig', 'test', 'uuid'), ReplyUnavailableError);
});

test('按 ID 读取授权消息，校验返回群、消息、删除状态与应用权限', async () => {
  const client = new FeishuClient(loadConfig({
    ADMIN_PASSWORD: 'test-test', FEISHU_ENABLED: 'false', FEISHU_APP_ID: 'mock', FEISHU_APP_SECRET: 'mock',
  }), logger);
  client.getBotOpenId = async () => 'bot';
  const sdk = client['client'].im.v1.message;
  const item = { chat_id: 'c', message_id: 'm', msg_type: 'text', create_time: '1000', updated: true,
    sender: { id_type: 'open_id', sender_type: 'user', id: 'creator' }, body: { content: '{"text":"撤销确认"}' } };
  sdk.get = async args => {
    assert.equal(args?.params?.user_id_type, 'open_id');
    assert.equal(args?.path.message_id, 'm');
    return { code: 0, data: { items: [item] } };
  };
  const read = () => client.getHistoryMessage('c', 'm');
  assert.equal((await read())?.edited, true);
  await assert.rejects(client.getHistoryMessage('other', 'm'), /核验/);
  sdk.get = async () => ({ code: 0, data: { items: [{ ...item, message_id: 'n' }] } });
  await assert.rejects(read(), /核验/);
  sdk.get = async () => ({ code: 99991672 });
  await assert.rejects(read(), /核验/);
  sdk.get = async () => { throw { response: { data: { code: 230011 } } }; };
  assert.equal(await read(), null);
});

test('恢复前先处理多批乱序积压，编辑后才补拉的正文和首次启用前的 @ 不能触发任务', async () => {
  const { db, opts, messages } = setup();
  const stream = new ChatStream({ ...opts, onMessage: m => {
    assert.equal(isSynced(db, 'c'), false);
    if (!m.revoked) messages.push(m);
  } });
  const now = Date.now();
  stream.accept(sample('old-mention', now - 10_000, { mentionedBot: true }));
  opts.client.history = async function* () {
    yield sample('edited-before-sync', now + 1002, { edited: true, text: 'edited after window' });
    for (let i = 1001; i >= 1; i--) yield sample('m' + i, now + i);
  };
  await stream.sync(now + 3000);
  assert.equal(isSynced(db, 'c'), true);
  assert.equal(currentSeq(db, 'c'), 1003);
  assert.equal(messages.length, 1001);
  assert.equal(messages[0]?.messageId, 'm1');
  assert.equal(messages[1000]?.messageId, 'm1001');
  assert.equal(getMessage(db, 'c', 'edited-before-sync'), null);
  db.close();
});

test('群停用后再启用，历史 @ 不能重复派发', async () => {
  const { db, stream, opts, messages } = setup();
  await stream.sync();
  stream.accept(sample('pending', Date.now(), { mentionedBot: true }));
  new ChatStream({ ...opts, chatIds: [] });
  assert.equal(isSynced(db, 'c'), false);
  db.prepare('UPDATE chat_cursors SET checked_at=?').run(Date.now() - 10_000);
  const active = new ChatStream(opts);
  await active.sync(Date.now() + 5000);
  assert.deepEqual(messages, []);
  assert.equal(currentSeq(db, 'c'), 1);
  db.close();
});

test('长任务超过群历史保留期，不能检索已清正文，继续委派仍需实时核对原授权', async t => {
  const f = await platform();
  t.after(async () => { await f.app.close(); f.db.close(); });
  const task = f.start('A','长任务');
  await f.action((await f.poll())!,'ask',{text:'确认执行？',confirmation:true});
  const answer = f.emit('A',task.id+' 确认');
  await f.action((await f.poll())!,'suspend',{waitId:'long'});
  const check = async () => (await f.post('tasks/'+task.id+'/action',{action:'waiting',waitId:'long'})).waiting;
  const later = Date.now()+8*86400000;
  f.stream.purge(later);
  assert.equal(getMessage(f.db,'chat',answer.messageId),null);
  assert.equal(readMessages(f.db,'chat',{limit:50}).length,0);
  assert.equal(f.db.prepare('SELECT text FROM chat_messages WHERE message_id=?').get(answer.messageId)?.text,'');
  f.client.getHistoryMessage=async () => answer;
  assert.equal(await check(),true);
  f.client.getHistoryMessage=async () => ({...answer,text:'撤销'});
  assert.equal(await check(),false);
  assert.equal((await f.poll())!.task?.trigger,'answer');
  f.stream.purge(later);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_messages').get()?.n,0);
});
