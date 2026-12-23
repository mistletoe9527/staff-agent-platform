import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import type { RunAssignment } from '@staff-agent/shared';
import { ensureSchema } from '../src/db/migrations.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/util/logger.js';
import { sha256 } from '../src/util/hash.js';
import { createAgent } from '../src/domain/agents.js';
import { getTask } from '../src/domain/tasks.js';
import { upsertDevice, bindDeviceToAgent, setDeviceToken } from '../src/domain/devices.js';
import { NoopFeishuClient, type FeishuPort, type IncomingMessage } from '../src/feishu/client.js';
import { ChatStream, getMessage } from '../src/feishu/stream.js';
import { Inbox } from '../src/services/inbox.js';
import { TaskRouter } from '../src/services/task-router.js';
import { TaskOutbox } from '../src/services/task-outbox.js';
import { RunNotifier } from '../src/services/run-notifier.js';
import { EnrollService } from '../src/services/enroll-service.js';
import { registerBridgeRoutes } from '../src/http/routes-bridge.js';

export async function setup(verifyTask?: (id: string) => Promise<boolean>, memberMentions = '', chatId = 'chat', imageChats = '') {
  const db = new DatabaseSync(':memory:');
  ensureSchema(db);
  assert.deepEqual(ensureSchema(db), []);
  const config = loadConfig({ADMIN_PASSWORD:'test-password', FEISHU_ENABLED:'false', POLL_HOLD_MS:'2', TASK_CHAT_IDS:chatId, TASK_MEMBER_MENTION_CHAT_IDS:memberMentions, TASK_IMAGE_CHAT_IDS:imageChats});
  const logger = createLogger('error');
  const token = randomUUID();
  const device = upsertDevice(db, {machineId:'test-device',machineName:'test',runtime:'pi'});
  const agent = createAgent(db,{feishuOpenId:'owner',feishuName:null,name:'agent',runtime:'pi',deviceId:device.id});
  bindDeviceToAgent(db,device.id,agent.id);
  setDeviceToken(db,device.id,sha256(token));
  device.agentId = agent.id;
  const sent: Array<{id:string;parent:string;text:string;uuid:string}> = [];
  const client: FeishuPort = Object.assign(new NoopFeishuClient(logger), {
    async *history() {},
    async getHistoryMessage(chatId: string, id: string) { return getMessage(db,chatId,id); },
    async replyTracked(parent:string,text:string,uuid:string) {
      const id = 'reply-' + sent.length;
      sent.push({id,parent,text,uuid});
      return id;
    },
  });
  const inbox = new Inbox(db);
  const router = new TaskRouter(db,inbox,new Set(config.TASK_MEMBER_MENTION_CHAT_IDS), new Set(config.TASK_IMAGE_CHAT_IDS));
  const outbox = new TaskOutbox(db,client,logger);
  const stream = new ChatStream({
    db,client,logger,chatIds:config.TASK_CHAT_IDS,onMessage:m=>router.receive(m),onInvalidate:m=>router.invalidate(m),
  });
  await stream.sync();
  const app = Fastify();
  const notifier = new RunNotifier(db,client,logger);
  const enroll = new EnrollService(db,config,client,logger);
  registerBridgeRoutes(app,{db,config,logger,inbox,enroll,notifier,feishu:client,verifyTask: verifyTask ?? (id => stream.verifyTask(id))});
  await app.ready();
  let seq = 0;
  const clock = Date.now();
  function emit(sender:string,text:string,options:Partial<IncomingMessage>={}) {
    const message:IncomingMessage = {
      chatId, chatType:'group', messageId:'m'+ ++seq, senderOpenId:sender, messageType:'text',
      createdAt:clock+seq, text, mentionedBot:false, mentionedOpenIds:[], threadId:null,...options,
    };
    stream.accept(message);
    stream.flush(clock+seq+5000);
    return message;
  }
  function start(sender:string,text:string) {
    const m = emit(sender,text,{mentionedBot:true,mentionedOpenIds:['owner']});
    const row = db.prepare('SELECT id FROM tasks WHERE root_message_id=?').get(m.messageId);
    assert.ok(row);
    return getTask(db,String(row.id))!;
  }
  async function post(path:string,payload:object,expected=200,auth:string=token) {
    const res = await app.inject({method:'POST',url:'/api/bridge/'+path,headers:{authorization:'Bearer '+auth},payload});
    assert.equal(res.statusCode,expected, res.body);
    return res.json();
  }
  const tick = (now = Date.now()+3000) => router.tick(now);
  async function poll(protocol=true):Promise<RunAssignment|null> {
    tick();
    return (await post('poll',{state:'idle',activeRuns:0,...(protocol && {taskProtocol:1,taskCapacity:2,taskFollowups:true})})).run;
  }
  async function action(run: RunAssignment, action:string, fields:object={}, expected=200) {
    return post('tasks/'+run.task!.id+'/action',{
      action,runId:run.runId,leaseId:run.leaseId,version:run.task!.version,
      ...(!['context','search','messages'].includes(action) && {requestId:randomUUID()}),...fields,
    },expected);
  }
  return {app,tick,db,token,device,agent,emit,start,poll,outbox,stream,post,action,sent,client,inbox,config,logger};
}
