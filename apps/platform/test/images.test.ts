import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { openTaskImage, TASK_IMAGE_MAX_BYTES, type RunAssignment } from '@staff-agent/shared';
import { setup } from './fixture.js';
import { FeishuClient, type IncomingMessage } from '../src/feishu/client.js';
import { fromHistory, normalizeMessage } from '../src/feishu/messages.js';
import { currentSeq, getMessage } from '../src/feishu/stream.js';
import { getTask } from '../src/domain/tasks.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR4QAAAAASUVORK5CYII=', 'base64');
const key = 'img_v3_test-KEY';
const owner = { mentionedOpenIds: ['owner'] };
const image = { messageType: 'image', imageKeys: [key] };
const pair = generateKeyPairSync('rsa', {
  modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

async function fixture(t: TestContext, enabled = true) {
  const f = await setup(undefined, 'chat', 'chat', enabled ? 'chat' : '');
  const dir = mkdtempSync(join(tmpdir(), 'image-keys-'));
  t.after(async () => { await f.app.close(); f.db.close(); rmSync(dir, { recursive:true }); });
  f.config.DATA_DIR = dir;
  mkdirSync(join(dir, 'task-image-keys'));
  const install = () => writeFileSync(join(dir, 'task-image-keys', f.device.id + '.pem'), pair.publicKey);
  const messages = new Map<string, IncomingMessage>();
  const reads: string[] = [];
  const emit = (sender: string, text: string, fields: Partial<IncomingMessage> = {}) => {
    const m = f.emit(sender,text,fields);
    messages.set(m.messageId,m);
    return m;
  };
  f.client.getHistoryMessage = async (_,id) => messages.get(id) ?? null;
  f.client.getMessageImage = async (id, key) => {
    reads.push(id + '/' + key);
    return png;
  };
  const run = async () => { const r = await f.poll(); assert.ok(r?.task); return r; };
  const accept = async (messageId: string) => {
    const classify = await run();
    assert.equal(classify.task?.trigger,'followup');
    const ctx = await f.action(classify,'context');
    assert.equal(ctx.followups[0].messageId,messageId);
    assert.equal(ctx.followups[0].imageCount,1);
    await f.action(classify,'accept',{messageId});
    const answer = await run();
    assert.equal(answer.task?.trigger,'answer');
    return answer;
  };
  const read = (r: RunAssignment, messageId: string, index=1, status=200, fields={}, token:string=f.token) => {
    const input = { runId:r.runId, leaseId:r.leaseId, version:r.task!.version, messageId, index, nonce:randomUUID(), ...fields };
    return f.post('tasks/'+r.task!.id+'/image',input,status,token).then(result => ({ input, result }));
  };
  return { ...f, emit, install, run, read, reads, messages, accept };
}

test('飞书单图、图文及补拉保留图片顺序，不接受 URL、非法 key 或非图片节点', () => {
  const data = (type: string, body: object) => ({
    sender: { sender_type:'user',sender_id:{open_id:'u'} },
    message:{chat_id:'chat',chat_type:'group',message_id:'m',create_time:'10000',message_type:type,content:JSON.stringify(body)},
  });
  const one = normalizeMessage(data('image',{image_key:key}), null);
  assert.deepEqual(one?.imageKeys,[key]);
  assert.equal(one?.text, '');
  assert.equal(normalizeMessage(data('image',{image_key:'img_../file'}),null)?.imageKeys,undefined);
  const post = {title:'标题',content:[[{tag:'text',text:'说明'},{tag:'img',image_key:key}],
    [{tag:'img',image_key:'img_two'},{tag:'img',image_key:'https://example.invalid/'},{tag:'file',image_key:key}]]};
  const live=normalizeMessage(data('post',post),null)!;
  const past=fromHistory({chat_id:'chat',message_id:'m',create_time:'10000',msg_type:'post',
    sender:{sender_type:'user',id_type:'open_id',id:'u'},body:{content:JSON.stringify({zh_cn:post})}},'bot')!;
  assert.equal(live.text,'标题\n说明');
  assert.deepEqual(live.imageKeys,[key,'img_two']);
  assert.deepEqual(past.imageKeys, live.imageKeys);
  assert.equal(past.text,live.text);
});

test('飞书消息资源仅按原消息取图，拒绝伪装文件和超限流', async t => {
  const f=await fixture(t);
  const client = new FeishuClient({...f.config,FEISHU_APP_ID:'mock',FEISHU_APP_SECRET:'mock'}, f.logger);
  let parts:Buffer[] = [png.subarray(0,4),png.subarray(4)];
  let length = 0;
  let calls = 0;
  client['client'].im.v1.messageResource.get = async req => {
    calls++;
    assert.deepEqual(req, {path:{message_id:'m',file_key:key},params:{type:'image'}});
    return {headers:{'content-length':length}, getReadableStream:() => Readable.from(parts), writeFile:async()=>{}};
  };
  assert.deepEqual(await client.getMessageImage('m',key),png);
  await assert.rejects(client.getMessageImage('m','../asset'));
  await assert.rejects(client.getMessageImage('../m',key));
  assert.equal(calls,1);
  parts=[Buffer.from('<svg>not allowed</svg>')];
  await assert.rejects(client.getMessageImage('m',key));
  length=TASK_IMAGE_MAX_BYTES+1;
  parts=[png];
  await assert.rejects(client.getMessageImage('m',key));
  length=0;
  parts=[png,Buffer.alloc(TASK_IMAGE_MAX_BYTES)];
  await assert.rejects(client.getMessageImage('m',key));
});

test('引用原图单 @，按需读取且只回密文，限制设备、任务、图片序号和租约', async t => {
  const f = await fixture(t);
  const pic = f.emit('alice','',image);
  const unrelated = f.emit('bob','',image);
  assert.equal(currentSeq(f.db,'chat'),2);
  assert.equal(f.db.prepare('select count(*) as n from tasks').get()?.n,0);
  f.emit('alice','@_user_1 核对截图中的账号',{...owner,parentId:pic.messageId});
  const a=await f.run();
  assert.equal(a.task?.hasImages,true);
  const ctx=await f.action(a,'context');
  assert.equal(ctx.quoted.imageCount,1);
  assert.equal(ctx.quoted.messageId,pic.messageId);
  assert.equal(f.reads.length,0);
  assert.ok(!JSON.stringify(ctx).includes(key));
  assert.ok(!JSON.stringify(f.db.prepare('select * from chat_messages').all()).includes(key));
  assert.equal((await f.read(a,pic.messageId,1,403)).result.code,'IMAGE_NOT_PAIRED');
  f.install();
  await f.read(a,pic.messageId,0,400);
  await f.read(a,pic.messageId,2,404);
  await f.read(a,pic.messageId,1,400,{file_key:'img_spoof'});
  await f.read(a,pic.messageId,1,401,{},'other');
  await f.read(a,pic.messageId,1,409,{leaseId:'lost'});
  await f.read(a,unrelated.messageId,1,404);
  assert.equal(f.reads.length,0);
  const {input,result}=await f.read(a,pic.messageId);
  assert.deepEqual(f.reads,[pic.messageId+'/'+key]);
  assert.deepEqual(Object.keys(result).sort(),['envelope','ok']);
  assert.ok(!JSON.stringify(result).includes(png.toString('base64')));
  const bytes = await openTaskImage(a.task!.id,input,result.envelope,pair.privateKey);
  assert.deepEqual(Buffer.from(bytes),png);
  await assert.rejects(openTaskImage(a.task!.id,{...input,nonce:randomUUID()},result.envelope,pair.privateKey));
  f.emit('bob','@_user_1 新任务',owner);
  const b=await f.run();
  assert.equal(b.task?.hasImages,undefined);
  await f.read(b,pic.messageId,1,404);
  await f.action(a,'complete',{text:'已核对'});
  await f.read(a,pic.messageId,1,409);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM task_events WHERE response LIKE '%envelope%'").get()?.n,0);
});

test('单 @ 紧邻自己的截图可发起，其他人、过时、间隔、普通 @ 和未启用群均不触发', async t => {
  for(const mode of ['self','other','expired','interrupted','unbound','disabled','quoted']) {
    const f=await fixture(t,mode!=='disabled');
    const pic=f.emit('alice','',image);
    if(mode==='interrupted') f.emit('alice','闲聊');
    f.emit(mode==='other'?'bob':'alice','@_user_1',{
      mentionedOpenIds:[mode==='unbound'?'unbound':'owner'],
      ...(mode==='quoted'&&{parentId:pic.messageId}),
      ...(mode==='expired'&&{createdAt:pic.createdAt!+120_001}),
    });
    f.stream.flush(Date.now()+135_000);
    const ok=mode==='self'||mode==='quoted';
    assert.equal(f.db.prepare('select count(*) as n from tasks').get()?.n,ok?1:0,mode);
    if(ok) assert.equal((await f.action(await f.run(),'context')).quoted.messageId,pic.messageId);
  }
});

test('双 @ 图文中多张图片只取指定一张，换图或撤回后旧运行失效', async t => {
  const f=await fixture(t);
  f.install();
  const root=f.emit('alice','@_user_1 @_user_2 核对图二',{...owner,mentionedBot:true,messageType:'post',imageKeys:[key,'img_second']});
  const run=await f.run();
  assert.equal((await f.action(run,'context')).messages[0].imageCount,2);
  await f.read(run,root.messageId,2);
  assert.deepEqual(f.reads,[root.messageId+'/img_second']);
  f.messages.set(root.messageId,{...root,imageKeys:[key,'img_changed']});
  await f.read(run,root.messageId,2,410);
  assert.equal(f.reads.length,1);
  f.stream.accept({...root,imageKeys:[key,'img_changed'],edited:true});
  assert.equal(getMessage(f.db,'chat',root.messageId),null);
  await f.read(run,root.messageId,2,409);
  f.stream.recall('chat',root.messageId);
  assert.equal(getTask(f.db,run.task!.id)?.status,'CANCELLED');
});

test('不同人的图片不能串单，引用提问后只唤醒自己的任务，图片不充当确认', async t => {
  const f=await fixture(t);
  f.install();
  const a=f.start('alice','第一单'), b=f.start('bob','第二单');
  await f.action(await f.run(),'ask',{text:'提供图片 A'});
  await f.action(await f.run(),'ask',{text:'提供图片 B'});
  await f.outbox.drain();await f.outbox.drain();
  const parentId=f.sent.find(s=>s.text.includes('图片 B'))!.id;
  const unrelated=f.emit('carl','',{...image,parentId});
  assert.equal(await f.poll(),null);
  assert.equal(getTask(f.db,a.id)?.status,'WAITING_USER');
  assert.equal(getTask(f.db,b.id)?.status,'WAITING_USER');
  const answer=f.emit('bob','',{...image,parentId});
  const br=await f.accept(answer.messageId);
  assert.equal(br.task?.id,b.id);
  assert.equal((await f.action(br,'context')).questions[0].answer.imageCount,1);
  await f.read(br,unrelated.messageId,1,404);
  await f.read(br,answer.messageId);
  await f.action(br,'ask',{text:'核对参数 B',confirmation:true});
  await f.outbox.drain();await f.outbox.drain();
  const q=f.sent.find(s=>s.text.includes('核对参数 B'))!.id;
  f.emit('bob','',{...image,parentId:q});
  f.emit('bob','确认',{...image,messageType:'post',parentId:q});
  assert.equal(getTask(f.db,b.id)?.status,'WAITING_USER');
  f.emit('bob','确认',{parentId:q});
  const approved=await f.run();
  assert.equal(approved.task?.id,b.id);
  assert.equal(getTask(f.db,a.id)?.status,'WAITING_USER');
});

test('下载期间撤回原图，丢弃在途结果且撤销引用任务旧租约', async t=>{
  const f=await fixture(t);
  f.install();
  const pic=f.emit('alice','',image);
  f.emit('alice','@_user_1 这张图',owner);
  const r=await f.run();
  f.client.getMessageImage=async ()=>{ f.stream.recall('chat',pic.messageId); return png; };
  await f.read(r,pic.messageId,1,409);
  assert.equal(getTask(f.db,r.task!.id)?.status,'QUEUED');
  assert.equal(f.db.prepare('SELECT image_digest FROM chat_messages WHERE message_id=?').get(pic.messageId)?.image_digest,null);
});

test('内容相同的元数据更新不重复提问，真正编辑和已编辑的确认保持失效',async t=>{
  const f=await fixture(t);
  const m=f.emit('alice','@_user_1 核对 PP',owner);
  const run=await f.run();
  await f.action(run,'ask',{text:'请给图'});
  const updated=(msg:IncomingMessage)=>({...msg,edited:true,updatedAt:msg.createdAt!+142});
  f.stream.accept(updated(m));
  assert.equal(getTask(f.db,run.task!.id)?.status,'WAITING_USER');
  const answer=f.emit('alice','',image);
  const second=await f.accept(answer.messageId);
  await f.action(second,'ask',{text:'核对确认',confirmation:true});
  f.stream.accept(updated(answer));
  assert.equal(getTask(f.db,run.task!.id)?.status,'WAITING_USER');
  const confirm=f.emit('alice',run.task!.id+' 确认');
  await f.action(await f.run(),'suspend',{waitId:'pending'});
  f.stream.accept(updated(confirm));
  assert.equal(getTask(f.db,run.task!.id)?.status,'QUEUED');
  assert.equal(getMessage(f.db,'chat',confirm.messageId),null);
});

test('超过五百条群消息仍能补图，过期清理后不再提供图片或摘要',async t=>{
  const f=await fixture(t);
  f.install();
  const task=f.start('alice','核对权益');
  await f.action(await f.run(),'ask',{text:'请补图'});
  for(let i=0;i<510;i++) f.emit('bob','普通消息');
  const answer=f.emit('alice','',{...image,parentId:task.root_message_id});
  const run=await f.accept(answer.messageId);
  await f.read(run,answer.messageId);
  f.stream.purge(Date.now()+8*86_400_000);
  await f.read(run,answer.messageId,1,404);
  assert.equal(f.db.prepare('select image_digest from chat_messages where message_id=?').get(answer.messageId)?.image_digest,null);
});

test('澄清超时后迟到的图片不能唤醒旧单或附到新任务',async t=>{
  const f=await fixture(t);
  const a=f.start('alice','待补图');
  const request=await f.run();
  await f.action(request,'ask',{text:'请补图'});
  f.tick(request.task!.deadlineAt!+1);
  assert.equal(getTask(f.db,a.id)?.status,'EXPIRED');
  const late=f.emit('alice','',{...image,parentId:a.root_message_id});
  assert.equal(await f.poll(),null);
  f.start('alice','另一个任务');
  const next=await f.run();
  assert.equal(next.task?.hasImages,undefined);
  await f.read(next,late.messageId,1,404);
});

test('图片读取失败不泄露上游错误，仍允许文字澄清，停用时拒读',async t=>{
  const f=await fixture(t);
  f.install();
  const pic=f.emit('alice','',image);
  f.emit('alice','@_user_1 读图',{...owner,parentId:pic.messageId});
  const run=await f.run();
  f.client.getMessageImage=async()=>{throw new Error('upstream-private-data');};
  const res=(await f.read(run,pic.messageId,1,502)).result;
  assert.equal(res.code,'IMAGE_UNAVAILABLE');
  assert.ok(!JSON.stringify(res).includes('upstream-private-data'));
  f.config.TASK_IMAGE_CHAT_IDS=[];
  assert.equal((await f.read(run,pic.messageId,1,403)).result.code,'IMAGE_DISABLED');
  assert.equal((await f.action(run,'ask',{text:'请用文字提供账号'})).status,'WAITING_USER');
});

test('明确引用和本条多图可以一起读取，跨任务重复引用不转移权限',async t=>{
  const f=await fixture(t);
  f.install();
  const prior=f.emit('alice','',image);
  const root=f.emit('alice','@_user_1 对比截图',{...owner,messageType:'post',imageKeys:['img_other'],parentId:prior.messageId});
  const run=await f.run();
  await f.read(run,prior.messageId);
  await f.read(run,root.messageId);
  f.emit('bob','@_user_1 对比图',{...owner,parentId:prior.messageId});
  const other=await f.run();
  assert.equal((await f.action(other,'context')).quoted.imageCount,undefined);
  await f.read(other,prior.messageId,1,404);
  assert.equal(f.reads.length,2);
});
