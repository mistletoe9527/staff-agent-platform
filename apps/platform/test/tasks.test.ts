import test, { type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { CLARIFICATION_MS } from '@staff-agent/shared';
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
  const accept = async (messageId: string) => {
    const classify = await next();
    assert.equal(classify.task?.trigger, 'followup');
    const context = await f.action(classify,'context');
    assert.ok(context.followups.some((m: { messageId: string }) => m.messageId === messageId));
    await f.action(classify,'accept',{messageId});
    const answer = await next();
    assert.equal(answer.task?.trigger, 'answer');
    assert.equal(answer.task?.id, classify.task?.id);
    return answer;
  };
  return { ...f, state, next, accept };
}

test('多人并行、同文不同单、旧设备不能领取新版任务，答复引用原消息', async t => {
  const { db,emit,start,action,next,accept,poll,sent,state,outbox,post } = await fixture(t);
  const a = start('A','续期'), b = start('B','续期');
  assert.throws(() => db.prepare("UPDATE tasks SET chat_id='other',creator_id='A' WHERE id=?").run(b.id),
    /UNIQUE constraint failed: tasks.creator_id/);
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
  const answer = await accept(emit('A','a@test.example').messageId);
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

test('同一人不能新开第二单，关闭后可再申请，分类期间不能把新任务当作旧任务执行', async t => {
  const { db, start, next, action, emit, state, sent, outbox, poll } = await fixture(t);
  const first = start('A','第一单');
  await action(await next(),'ask',{text:'请提供邮箱'});
  const other = emit('A','第二单',{mentionedBot:true,mentionedOpenIds:['owner']});
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get()?.n,1);
  const turn = await next();
  assert.equal(turn.task?.id, first.id);
  assert.equal(turn.task?.trigger, 'followup');
  const ctx = await action(turn,'context');
  assert.equal(ctx.followups[0].messageId,other.messageId);
  await action(turn,'complete',{text:'绕过判断'},409);
  await action(turn,'accept',{messageId:first.root_message_id},409);
  await action(turn,'busy');
  await outbox.drain(); await outbox.drain(); await outbox.drain();
  assert.match(sent.at(-1)!.text,/完成|结束|取消/);
  assert.equal(state(first.id),'WAITING_USER');
  assert.equal(await poll(), null);
  emit('A','取消');
  assert.equal(state(first.id),'CANCELLED');
  const second = start('A','第二单');
  assert.notEqual(second.id, first.id);
  assert.equal((await next()).task?.id, second.id);
});

test('确认拒绝代答、冲突编号、失效问题与跨群引用，普通分类不能授权', async t => {
  const { start,next,action,emit,state,outbox,sent,poll } = await fixture(t);
  const a=start('A','第一单'), b=start('B','第二单');
  await action(await next(),'ask',{text:'确认第一单',confirmation:true});
  await action(await next(),'ask',{text:'确认第二单',confirmation:true});
  await outbox.drain(); await outbox.drain();
  const parentId = sent.find(m=>m.text.includes('确认第一单'))!.id;
  emit('B','确认',{parentId});
  emit('A','确认',{parentId,chatId:'foreign'});
  emit('A',b.id+' 确认',{parentId});
  assert.equal(await poll(),null);
  assert.equal(state(b.id),'WAITING_USER');
  const bare=emit('A','确认');
  const classifier=await next();
  assert.equal(classifier.task?.trigger,'followup');
  await action(classifier,'accept',{messageId:bare.messageId},409);
  await action(classifier,'ignore');
  assert.equal(state(a.id),'WAITING_USER');
  emit('A','确认',{parentId});
  const turn = await next();
  assert.equal(turn.task?.id,a.id);
  await action(turn,'ask',{text:'还需要确认',confirmation:true});
  emit('A','确认',{parentId});
  assert.equal(await poll(),null);
  emit('A',a.id+' 确认');
  assert.equal((await action(await next(),'context')).questions[1].answer.text,'确认');
});

test('高消息量不再提前截止，重复投递同一条回答只关联一次', async t => {
  const { db,start,next,action,emit,state,accept } = await fixture(t);
  const root = start('A','续期');
  await action(await next(),'ask',{text:'哪个账号？'});
  for (let n=0;n<510;n++) emit('B','无关',{messageType:n===3?'image':'text'});
  const last = emit('A','final@example.com',{parentId:root.root_message_id});
  emit('A','final@example.com',{messageId:last.messageId,parentId:root.root_message_id});
  emit('B','无关');
  const turn = await accept(last.messageId);
  assert.equal(currentSeq(db,'chat'),root.start_seq+512);
  assert.equal((await action(turn,'messages')).messages[0].seq,root.start_seq+512);
  assert.equal((await action(turn,'search',{keyword:'final'})).messages.length,1);
  await action(turn,'complete',{text:'已完成'});
  assert.equal(state(root.id),'COMPLETED');
});

test('分类与后续消息并发，忽略旧批次不误删刚收到的单字母答案', async t => {
  const { start,next,action,emit,state,accept }=await fixture(t);
  const task=start('A','查数据');
  await action(await next(),'ask',{text:'什么时候？A. 今天 B. 昨天'});
  const chat=emit('A','有人在吗');
  const classify=await next();
  assert.equal(classify.task?.trigger,'followup');
  const answer=emit('A','A');
  const {followups}=await action(classify,'context');
  assert.deepEqual(followups.map((m:{messageId:string})=>m.messageId),[chat.messageId]);
  await action(classify,'accept',{messageId:answer.messageId},409);
  await action(classify,'ignore');
  const run=await accept(answer.messageId);
  assert.equal((await action(run,'context')).questions[0].answer.text,'A');
  await action(run,'complete',{text:'结束'});
  assert.equal(state(task.id),'COMPLETED');
});

test('澄清只计创建后的十分钟，部分补充和继续追问不延期，静默期间也能超时', async t => {
  const startTime = Date.now();
  const { start,next,action,emit,state,accept,poll,tick } = await fixture(t);
  const task = start('A','续期');
  const request = await next();
  const deadline = request.task!.deadlineAt!;
  assert.ok(deadline >= startTime + CLARIFICATION_MS && deadline <= Date.now() + CLARIFICATION_MS + 1);
  await action(request,'ask',{text:'哪个账号？多久？'});
  const turn = await accept(emit('A','一年').messageId);
  await action(turn,'ask',{text:'哪个账号？'});
  assert.equal(turn.task!.deadlineAt,deadline);
  tick(deadline-1);
  assert.equal(state(task.id),'WAITING_USER');
  tick(deadline);
  assert.equal(state(task.id),'EXPIRED');
  emit('A',task.id+' 补充');
  assert.equal(await poll(),null);
  assert.notEqual(start('A','重新发起').id,task.id);
});

test('等待外部不占用运行，早到、重放、旧轮次唤醒及原问题答复', async t => {
  const {start,next,post,action,emit,state,poll,accept,tick} = await fixture(t);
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
  const answer=await accept(emit('A','example.com',{parentId:task.root_message_id}).messageId);
  assert.equal((await action(answer,'context')).questions[0].answer.text,'example.com');
  assert.equal((await action(answer,'suspend',{waitId:'w1'},409)).code,'WAIT_REUSED');
  await action(answer,'suspend',{waitId:'w2'});
  await post(url,{...wake,requestId:'another1'},410);
  assert.equal(state(task.id),'WAITING_EXTERNAL');
  tick(answer.task!.deadlineAt!+1);
  assert.equal(await poll(),null);
  await post(url,{action:'wake',requestId:'event2',waitId:'w2'});
  const final = await next();
  await action(final,'complete',{text:'已执行完毕'});
  assert.equal(state(task.id),'COMPLETED');
  await post(url,{...wake,requestId:'closing'},410);
});

test('等待外部期间询问进度，交错抵达的唤醒可以重试且不会重复执行', async t=>{
  const { start,next,action,emit,post,state }=await fixture(t);
  const task=start('A','统计数据');
  const url='tasks/'+task.id+'/action';
  await action(await next(),'suspend',{waitId:'w'});
  const msg=emit('A','进度怎样了');
  const classify=await next();
  assert.equal(classify.task?.trigger,'followup');
  assert.equal((await action(classify,'context')).followupFrom,'WAITING_EXTERNAL');
  await action(classify,'accept',{messageId:msg.messageId},409);
  const wake={action:'wake',requestId:'event',waitId:'w'};
  assert.equal((await post(url,wake,409)).code,'WAIT_NOT_REGISTERED');
  const check=await post(url,{action:'waiting',waitId:'w'});
  assert.equal(check.waiting,false);
  assert.equal(check.followup,true);
  await action(classify,'progress',{text:'仍在统计'});
  await action(classify,'ignore');
  assert.equal(state(task.id),'WAITING_EXTERNAL');
  const first=await post(url,wake);
  assert.deepEqual(await post(url,wake),first);
  const final=await next();
  assert.equal(final.task?.trigger,'external');
  await action(final,'complete',{text:'完成'});
});

test('分类轮可识别自然语言取消，撤回的候选不能取消任务', async t=>{
  const { start,next,action,emit,stream,state }=await fixture(t);
  const task=start('A','查询数据');
  await action(await next(),'ask',{text:'统计周期是什么？'});
  const first=emit('A','刚才那条查询不想要了');
  const stale=await next();
  stream.recall('chat',first.messageId);
  await action(stale,'cancel',{},409);
  await action(stale,'ignore');
  assert.equal(state(task.id),'WAITING_USER');
  emit('A','刚才的请求可以放弃了');
  const live=await next();
  assert.equal(live.task?.trigger,'followup');
  await action(live,'cancel');
  assert.equal(state(task.id),'CANCELLED');
});

test('外部工单仍缺参数时超时，先停止外部操作再释放名额',async t=>{
  const { start,next,action,post,db,tick,state,poll }=await fixture(t);
  const task=start('A','查询数据');
  const url='tasks/'+task.id+'/action';
  await action(await next(),'suspend',{waitId:'planning'});
  await post(url,{action:'wake',requestId:'needs-period',waitId:'planning'});
  await action(await next(),'ask',{text:'哪个统计周期？'});
  // 模拟十分钟过去，后续的 HTTP 处理也需要看到已经过期的截止时间。
  db.prepare('UPDATE tasks SET deadline_at=? WHERE id=?').run(Date.now()-1,task.id);
  tick();
  const stop=await next();
  assert.equal(stop.task?.trigger,'deadline');
  assert.equal(state(task.id),'RUNNING');
  await action(stop,'ask',{text:'不应重复追问'},409);
  await action(stop,'suspend',{waitId:'stopping'});
  tick();
  assert.equal(await poll(),null);
  await post(url,{action:'wake',requestId:'stopped',waitId:'stopping'});
  await action(await next(),'expire',{text:'已核实外部操作停止'});
  assert.equal(state(task.id),'EXPIRED');
  assert.notEqual(start('A','新任务').id,task.id);
});

test('版本、租约和设备校验，拒收专属回调；撤回答复后旧运行失效',async t=>{
  const {start,next,post,action,emit,stream,db,accept}=await fixture(t);
  const task=start('A','更正请求'),r=await next();
  await action(r,'context',{version:0},409);
  await action(r,'messages',{leaseId:'stale'},409);
  await action(r,'search',{keyword:'account',chatId:'other'},400);
  await post('tasks/'+task.id+'/action',{action:'wake',waitId:'w',requestId:'evt',raw:{secret:'fake'}},400);
  await post('tasks/'+task.id+'/action',{action:'waiting',waitId:'w'},401,'unrelated');
  await action(r,'progress',{text:'正在核对'});
  await action(r,'ask',{text:'提供账号'});
  const m=emit('A','incorrect',{parentId:task.root_message_id});
  const reply=await accept(m.messageId);
  stream.recall('chat',m.messageId);
  await action(reply,'complete',{text:'过时分析'},409);
  const corrected=await next();
  const context=await action(corrected,'context');
  assert.equal(context.task.invalidatedMessageId,m.messageId);
  assert.equal(context.questions[0].previousAnswerId,m.messageId);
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
  emit('B','取消');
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

test('发起人的闲聊交给模型静默忽略，其他人不能代答，设备并发及停用受限',async t=>{
  const {start,next,action,emit,poll,post,db,agent,state,accept,outbox,sent}=await fixture(t);
  const a=start('A','主题');
  const full=await post('poll',{state:'busy',activeRuns:1,taskProtocol:1,taskCapacity:1});
  assert.equal(full.run,null);
  await action(await next(),'ask',{text:'会议的标题是什么？'});
  await outbox.drain(); await outbox.drain();
  emit('B','替他回答',{parentId:sent.at(-1)!.id});
  assert.equal(await poll(),null);
  await outbox.drain();
  const before=sent.length;
  const chat=emit('A','大家吃饭了吗');
  const classify=await next();
  assert.equal(classify.task?.trigger,'followup');
  assert.equal((await action(classify,'context')).followups[0].messageId,chat.messageId);
  await action(classify,'ignore');
  await outbox.drain();
  assert.equal(sent.length,before);
  assert.equal(state(a.id),'WAITING_USER');
  const run=await accept(emit('A','工程讨论',{parentId:a.root_message_id}).messageId);
  const ctx=await action(run,'context');
  assert.equal(ctx.questions[0].answer.text,'工程讨论');
  assert.ok(!JSON.stringify(ctx).includes('大家吃饭了吗'));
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

test('已读批次撤回一条后，不以同批闲聊替代取消依据，留下的消息可重新判断',async t=>{
  const { start,next,action,emit,stream,state }=await fixture(t);
  const task=start('A','看登录记录');
  await action(await next(),'ask',{text:'哪个时间范围？'});
  const pending=emit('A','之前的查询就作罢');
  const other=emit('A','谁有时间？');
  const run=await next();
  assert.equal((await action(run,'context')).followups.length,2);
  stream.recall('chat',pending.messageId);
  await action(run,'cancel',{},409);
  await action(run,'ignore');
  const retry=await next();
  assert.deepEqual((await action(retry,'context')).followups.map((m:{messageId:string})=>m.messageId),[other.messageId]);
  await action(retry,'ignore');
  assert.equal(state(task.id),'WAITING_USER');
});

test('分类仍在进行时到期，不接受过期决定，终态不再保存候选',async t=>{
  const { start,db,next,action,emit,state,poll }=await fixture(t);
  const task=start('A','登录明细');
  await action(await next(),'ask',{text:'哪天？'});
  const m=emit('A','昨天');
  const run=await next();
  db.prepare('UPDATE tasks SET deadline_at=? WHERE id=?').run(Date.now()-1,task.id);
  await action(run,'accept',{messageId:m.messageId});
  assert.equal(state(task.id),'EXPIRED');
  assert.equal(db.prepare('SELECT count(*) n FROM task_followups').get()?.n,0);
  assert.equal(await poll(),null);
});

test('在首轮处理期间收件，分类重试不结束任务，并且不污染主会话',async t=>{
  const { start,next,action,emit,state,post,poll }=await fixture(t);
  const task=start('A','查询');
  const first=await next();
  const m=emit('A','中午约饭？');
  assert.equal(await poll(),null);
  await action(first,'ask',{text:'哪天？',sessionRef:'main'});
  for (let i=0;i<2;i++) {
    const run=await next();
    assert.equal(run.task?.trigger,'followup');
    assert.equal((await action(run,'context')).followups[0].messageId,m.messageId);
    await post('runs/'+run.runId+'/report',{leaseId:run.leaseId,status:'failed',sessionRef:'junk'});
    assert.equal(state(task.id),'WAITING_USER');
  }
  assert.equal(await poll(),null);
  const answer=emit('A','昨天');
  await action(await next(),'accept',{messageId:answer.messageId});
  assert.equal((await next()).sessionRef,'main');
});
