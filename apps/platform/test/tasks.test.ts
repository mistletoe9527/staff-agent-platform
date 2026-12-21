import test, { type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { setup } from './fixture.js';
import { getTask } from '../src/domain/tasks.js';
import { currentSeq } from '../src/feishu/stream.js';
import { DispatchService } from '../src/services/dispatch-service.js';
import { TaskOutbox } from '../src/services/task-outbox.js';
import { ReplyUnavailableError } from '../src/feishu/client.js';

async function fixture(t: TestContext) {
  const f = await setup();
  t.after(async () => { await f.app.close(); f.db.close(); });
  const state = (id:string) => getTask(f.db,id)!.status;
  const next = async () => {
    const run = await f.poll();
    assert.ok(run?.task);
    return run;
  };
  return { ...f, state, next };
}

test('多人并行、同文不同单、旧设备不能领取新版任务，答复引用原消息', async t => {
  const { db,emit,start,action,next,poll,sent,state,outbox,post } = await fixture(t);
  const a = start('A','续期'), b = start('B','续期');
  emit('A','续期',{messageId:a.root_message_id,mentionedBot:true,mentionedOpenIds:['owner']});
  assert.equal(currentSeq(db,'chat'),2);
  assert.equal(await poll(false),null);
  const ra = await next(), rb = await next();
  assert.notEqual(ra.conversationId,rb.conversationId);
  assert.equal(ra.task?.id,a.id);
  assert.equal(rb.task?.id,b.id);
  const ask = {text:'请提供账号',requestId:'repeat',sessionRef:'session-A'};
  const receipt = await action(ra,'ask',ask);
  assert.deepEqual(await action(ra,'ask',ask),receipt);
  assert.equal((await action(ra,'ask',{...ask,text:'改了'},409)).code,'ID_CONFLICT');
  await action(ra,'complete',{text:'不应完成'},409);
  await post('runs/'+ra.runId+'/report',{leaseId:ra.leaseId,status:'succeeded',result:'误报'},409);
  await action(rb,'complete',{text:'B 完成'});
  assert.equal(state(a.id),'WAITING_USER');
  assert.equal(state(b.id),'COMPLETED');
  await outbox.drain(); await outbox.drain();
  assert.deepEqual(sent.map(s=>s.parent),['m1','m2','m1','m2']);
  emit('B','b@test.example');
  assert.equal(await poll(),null);
  emit('A','a@test.example');
  const answer = await next();
  assert.equal(answer.sessionRef,'session-A');
  assert.equal(answer.task?.trigger,'answer');
  const ctx = await action(answer,'context');
  assert.equal(ctx.questions[0].answer.text,'a@test.example');
  assert.equal(ctx.messages.length,2);
  await action(answer,'complete',{text:'A 完成'});
  await outbox.drain();
  assert.match(sent.at(-1)!.text,/A 完成/);
  assert.equal(sent.at(-1)!.parent,'m1');
});

test('同人同群多单不猜确认，拒绝代答、冲突编号、失效问题与跨群引用', async t => {
  const { start,next,action,emit,state,outbox,sent,poll } = await fixture(t);
  const a=start('A','第一单'), b=start('A','第二单');
  await action(await next(),'ask',{text:'确认第一单',confirmation:true});
  await action(await next(),'ask',{text:'确认第二单',confirmation:true});
  await outbox.drain(); await outbox.drain();
  const parentId = sent.find(m=>m.text.includes('确认第一单'))!.id;
  emit('A','确认');
  emit('B','确认',{parentId});
  emit('A','确认',{parentId,chatId:'foreign'});
  emit('A',b.id+' 确认',{parentId});
  assert.equal(await poll(),null);
  assert.equal(state(b.id),'WAITING_USER');
  emit('A','确认',{parentId});
  const turn = await next();
  assert.equal(turn.task?.id,a.id);
  await action(turn,'ask',{text:'还需要确认',confirmation:true});
  emit('A','确认',{parentId});
  assert.equal(await poll(),null);
  emit('A',a.id+' 确认');
  assert.equal((await action(await next(),'context')).questions[1].answer.text,'确认');
});

for (const position of [500,501]) {
  test('窗口边界，第 '+position+' 条到达后延迟调度，编辑和重复不计数', async t => {
    const { db,start,next,action,emit,state,poll } = await fixture(t);
    const root = start('A','续期');
    await action(await next(),'ask',{text:'哪个账号？'});
    for (let n=1;n<position;n++) emit('B','无关',{messageType:n===3?'image':'text'});
    const last = emit('A','final@example.com',{parentId:root.root_message_id});
    emit('A','final@example.com',{messageId:last.messageId});
    emit('B','窗口外');
    const turn = await next();
    assert.equal(currentSeq(db,'chat'),root.start_seq+position+1);
    const messages = (await action(turn,'messages')).messages;
    assert.equal(messages[0].seq,root.deadline_seq);
    const search = await action(turn,'search',{keyword:'final'});
    if (position === 500) {
      assert.equal(turn.task?.trigger,'answer');
      assert.equal(search.messages.length,1);
      await action(turn,'complete',{text:'已完成'});
      assert.equal(state(root.id),'COMPLETED');
    } else {
      assert.equal(turn.task?.trigger,'deadline');
      assert.equal(search.messages.length,0);
      await action(turn,'ask',{text:'信息不足'});
      assert.equal(state(root.id),'EXPIRED');
      emit('A',root.id+' 补充');
      assert.equal(await poll(),null);
      assert.notEqual(start('A','重新发起').id,root.id);
    }
  });
}

test('等待外部不占用运行，早到、重放、旧轮次唤醒及原问题答复', async t => {
  const {start,next,post,action,emit,state,poll} = await fixture(t);
  const task=start('A','外部处理');
  const url='tasks/'+task.id+'/action';
  const wake={action:'wake',requestId:'event',waitId:'w1'};
  assert.equal((await post(url,wake,409)).code,'WAIT_NOT_REGISTERED');
  await action(await next(),'suspend',{waitId:'w1'});
  assert.equal((await post(url,{action:'waiting',waitId:'w1'})).waiting,true);
  const first=await post(url,wake);
  assert.deepEqual(await post(url,wake),first);
  assert.equal((await post(url,{...wake,requestId:'another'},410)).code,'STALE_WAIT');
  const received=await next();
  assert.equal(received.task?.trigger,'external');
  await action(received,'ask',{text:'补充域名'});
  emit('A','example.com',{parentId:task.root_message_id});
  const answer=await next();
  assert.equal((await action(answer,'context')).questions[0].answer.text,'example.com');
  assert.equal((await action(answer,'suspend',{waitId:'w1'},409)).code,'WAIT_REUSED');
  await action(answer,'suspend',{waitId:'w2'});
  await post(url,{...wake,requestId:'another1'},410);
  assert.equal(state(task.id),'WAITING_EXTERNAL');
  for(let i=0;i<501;i++) emit('B','无关');
  assert.equal(await poll(),null);
  await post(url,{action:'wake',requestId:'event2',waitId:'w2'});
  const final = await next();
  assert.equal((await action(final,'ask',{text:'新问题'},409)).code,'RECONCILE');
  await action(final,'expire',{text:'核验完毕，已停止剩余操作'});
  assert.equal(state(task.id),'EXPIRED');
  await post(url,{...wake,requestId:'closing'},410);
});

test('版本、租约和设备校验，拒收专属回调；撤回答复后旧运行失效',async t=>{
  const {start,next,post,action,emit,stream,db}=await fixture(t);
  const task=start('A','更正请求'),r=await next();
  await action(r,'context',{version:0},409);
  await action(r,'messages',{leaseId:'stale'},409);
  await action(r,'search',{keyword:'account',chatId:'other'},400);
  await post('tasks/'+task.id+'/action',{action:'wake',waitId:'w',requestId:'evt',raw:{secret:'fake'}},400);
  await post('tasks/'+task.id+'/action',{action:'waiting',waitId:'w'},401,'unrelated');
  await action(r,'progress',{text:'正在核对'});
  await action(r,'ask',{text:'提供账号'});
  const m=emit('A','incorrect',{parentId:task.root_message_id});
  const reply=await next();
  stream.recall('chat',m.messageId);
  await action(reply,'complete',{text:'过时分析'},409);
  const corrected=await next();
  const context=await action(corrected,'context');
  assert.equal(context.questions[0].answer,undefined);
  assert.ok(!JSON.stringify(context).includes('incorrect'));
  db.prepare("UPDATE runs SET lease_expires_at='2000' WHERE id=?").run(corrected.runId);
  await action(corrected,'complete',{text:'超时上报'},409);
});

test('无外部依赖。直接运行、私聊旧协议及普通群发言互不干扰', async t=>{
  const {start,next,emit,db,action,post,config,logger,client,inbox,poll,state}=await fixture(t);
  const d = new DispatchService(db,config,client,inbox,logger);
  const message=emit('other','',{messageType:'image'});
  await d.handle(message);
  assert.equal(await poll(),null);
  const direct=start('A','总结');
  const r=await next();
  await post('runs/'+r.runId+'/report',{leaseId:r.leaseId,status:'succeeded',result:'摘要'});
  assert.equal(state(direct.id),'COMPLETED');
  await d.handle({...message,chatId:'private',chatType:'p2p',senderOpenId:'owner',text:'旧任务',messageType:'text'});
  const legacy=await poll(false);
  assert.ok(legacy && !legacy.task);
  await post('runs/'+legacy.runId+'/report',{leaseId:legacy.leaseId,status:'succeeded',result:'ok'});
  const rejected=start('A','范围外');
  await action(await next(),'reject',{text:'原有话术'});
  assert.equal(state(rejected.id),'REJECTED');
});

test('通知失败只重试通知，原消息不可用时只发脱敏提示', async t=>{
  const {start,next,action,outbox,db,client,logger}=await fixture(t);
  const task=start('A','任务');
  await action(await next(),'complete',{text:'私密结果'});
  const attempts:string[]=[];
  client.replyTracked=async (parent,text,uuid)=>{ attempts.push(uuid);throw new Error('retry'); };
  await outbox.drain();
  const recovered=new TaskOutbox(db,client,logger);
  db.exec('UPDATE task_outbox SET due_at=0');
  const fallback:string[]=[];
  Object.assign(client,{
    replyTracked:async (_p:string,_t:string,uuid:string)=>{attempts.push(uuid);throw new ReplyUnavailableError();},
    sendTracked:async (chat:string,text:string)=>{assert.equal(chat,'chat');fallback.push(text);return 'notice';},
  });
  await recovered.drain(); await recovered.drain();
  assert.equal(attempts[0],attempts[1]);
  assert.ok(fallback.every(text=>text.includes(task.id) && !text.includes('私密结果')));
  assert.equal(fallback.length,2);
  assert.equal(db.prepare('SELECT count(*) n FROM runs').get()!.n,1);
});

test('更正后旧租约、会话和授权同时失效，过期确认不再成为任务证据',async t=>{
  const {start,emit,next,action,state,poll,outbox,sent}=await fixture(t);
  const task=start('A','请续期');
  await action(await next(),'ask',{text:'请确认已选账号',confirmation:true,sessionRef:'old'});
  await outbox.drain(); await outbox.drain();
  const question=sent[1]!.id;
  const old=emit('A','确认',{parentId:question});
  const first=await next();
  assert.equal(first.sessionRef,'old');
  emit('B',task.id+' 更正 其他账号');
  assert.equal((await action(first,'context')).questions[0].answer.text,'确认');
  emit('A',task.id+' 更正 新账号');
  await action(first,'complete',{text:'过时操作'},409);
  const revised=await next();
  assert.ok(!revised.sessionRef);
  const context=await action(revised,'context');
  assert.equal(context.questions[0].answer,undefined);
  assert.ok(!context.messages.some((m:any)=>m.messageId===old.messageId));
  assert.match(context.messages.at(-1).text,/新账号/);
  await action(revised,'ask',{text:'重新确认',confirmation:true});
  emit('A','确认',{parentId:question});
  assert.equal(await poll(),null);
  assert.equal(state(task.id),'WAITING_USER');
});

test('取消严格匹配发起人，外部操作需确认停止，过期唤醒和迟到回答不能重开', async t=>{
  const {start,emit,next,action,state,poll,post}=await fixture(t);
  const queued=start('A','尚未执行');
  emit('B',queued.id+' 取消');
  assert.equal(state(queued.id),'QUEUED');
  emit('A',queued.id+' 取消');
  assert.equal(state(queued.id),'CANCELLED');
  const active=start('B','长任务');
  await action(await next(),'suspend',{waitId:'waiting-1'});
  emit('B','取消',{parentId:active.root_message_id});
  const cancel=await next();
  assert.equal(cancel.task?.trigger,'cancel');
  const url='tasks/'+active.id+'/action';
  assert.equal((await post(url,{action:'waiting',waitId:'waiting-1'})).waiting,false);
  await post(url,{action:'wake',waitId:'waiting-1',requestId:'late'},410);
  await action(cancel,'ask',{text:'不应追问'},409);
  await action(cancel,'cancelled',{text:'已确认停止'});
  emit('B',active.id+' 更正 另一个账号');
  assert.equal(state(active.id),'CANCELLED');
  assert.equal(await poll(),null);
});

test('闲聊不唤醒，等待期间仍能用引用补充普通文本，设备并发及停用受限',async t=>{
  const {start,next,action,emit,poll,post,db,agent,state}=await fixture(t);
  const a=start('A','主题');
  const full=await post('poll',{state:'busy',activeRuns:1,taskProtocol:1,taskCapacity:1});
  assert.equal(full.run,null);
  await action(await next(),'ask',{text:'会议的标题是什么？'});
  emit('A','大家吃饭了吗');
  assert.equal(await poll(),null);
  emit('A','工程讨论',{parentId:a.root_message_id});
  const run=await next();
  assert.equal((await action(run,'context')).questions[0].answer.text,'工程讨论');
  db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(agent.id);
  await action(run,'context',{},404);
  assert.equal(state(a.id),'RUNNING');
});

test('监听器检查期间更正或飞书校验失败，均不允许继续旧操作', async t => {
  let verify = () => false;
  const f = await setup(async () => verify());
  t.after(async () => { await f.app.close(); f.db.close(); });
  const task = f.start('A','异步操作');
  await f.action((await f.poll())!,'suspend',{waitId:'w'});
  const check = () => f.post('tasks/'+task.id+'/action',{action:'waiting',waitId:'w'});
  assert.equal((await check()).waiting,false);
  verify = () => {
    f.emit('A',task.id+' 更正 需要核对目标');
    return true;
  };
  assert.equal((await check()).waiting,false);
  assert.equal((await f.poll())!.task?.trigger,'answer');
});

test('单独 @ 已绑定成员只在明确启用的群受理，其他成员、闲聊和多目标不触发', async t => {
  for (const grants of ['', 'different', 'different, chat']) {
    const f = await setup(undefined, grants);
    t.after(async () => { await f.app.close(); f.db.close(); });
    f.emit('user', '普通聊天');
    f.emit('user', '@_user_1 无关消息', {mentionedOpenIds:['unbound']});
    f.emit('user', '@_user_1 @_user_2 两个目标', {mentionedOpenIds:['owner','unbound']});
    f.emit('user', '@_user_1 确认', {mentionedOpenIds:['owner']});
    assert.equal(await f.poll(), null);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM task_outbox').get()?.n, 0);
    f.emit('new-member','@_user_1 整理周报',{mentionedOpenIds:['owner']});
    const run = await f.poll();
    if (grants.includes('chat')) {
      assert.equal(run?.task?.creatorId,'new-member');
      assert.equal(run?.prompt,'整理周报');
      assert.equal(run?.task?.trigger,'request');
    } else assert.equal(run, null);
    const dual = f.start('second-member','双 @');
    assert.equal((await f.poll())?.task?.id,dual.id);
  }
});

test('按群派单保留发起人。同群另一人可以新开任务，不得代答或跨单确认', async t => {
  const f=await setup(undefined,'chat');
  t.after(async()=>{ await f.app.close(); f.db.close(); });
  const mention = { mentionedOpenIds:['owner'] };
  f.emit('alice','@_user_1 请处理',mention);
  const first=(await f.poll())!;
  await f.action(first,'ask',{text:'确认这项操作？',confirmation:true});
  await f.outbox.drain(); await f.outbox.drain();
  const parentId=f.sent.at(-1)!.id;
  f.emit('bob','@_user_1 确认',{...mention,parentId});
  assert.equal(await f.poll(),null);
  f.emit('bob','@_user_1 请处理',mention);
  const second=(await f.poll())!;
  assert.notEqual(first.task!.id,second.task!.id);
  assert.equal(second.task!.creatorId,'bob');
  f.emit('alice','@_user_1 确认',{...mention,parentId});
  const answer=(await f.poll())!;
  assert.equal(answer.task?.id,first.task!.id);
  assert.equal(answer.task?.trigger,'answer');
  assert.equal((await f.action(answer,'context')).questions[0].answer.senderId,'alice');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM tasks').get()?.n,2);
});
