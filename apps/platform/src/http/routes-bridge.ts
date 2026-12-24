import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunAssignment } from '@staff-agent/shared';
import {
  TaskActionSchema,
  TaskImageRequestSchema, sealTaskImage,
  AckRequestSchema,
  EnrollPollRequestSchema,
  PollRequestSchema,
  RegisterRequestSchema,
  RunReportRequestSchema,
  StepsRequestSchema,
} from '@staff-agent/shared';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { findActiveDeviceByAgent, findDeviceByTokenHash, touchDevice, upsertDevice, type Device } from '../domain/devices.js';
import { findAgentByEmailPrefix, findAgentById, updateAgent } from '../domain/agents.js';
import { createEnrollCode } from '../domain/enroll.js';
import { ackRun, finishRun, type Run, type RunRow } from '../domain/runs.js';
import { assignment, getTask } from '../domain/tasks.js';
import { TaskActions, TaskError } from '../services/task-actions.js';
import type { FeishuPort } from '../feishu/client.js';
import { sameMessage } from '../feishu/stream.js';
import { InvalidImageError } from '../feishu/images.js';
import { updateConversationSession } from '../domain/conversations.js';
import type { EnrollService } from '../services/enroll-service.js';
import type { Inbox } from '../services/inbox.js';
import type { RunNotifier } from '../services/run-notifier.js';
import { ingestSteps } from '../trace/ingest.js';
import { sha256 } from '../util/hash.js';
import { errorText, type Logger } from '../util/logger.js';

/** 网关路由依赖。 */
export interface BridgeRouteDeps {
  db: Db;
  config: Config;
  inbox: Inbox;
  enroll: EnrollService;
  notifier: RunNotifier;
  verifyTask: (taskId: string) => Promise<boolean>;
  feishu?: FeishuPort;
  logger: Logger;
}

/** 认证失败响应。 */
function unauthorized(reply: FastifyReply, reason: string): void {
  void reply.code(401).send({ ok: false, error: reason, code: 'UNAUTHORIZED' });
}

/**
 * 从 Authorization: Bearer 中解析设备。
 * 数据库只存 SHA-256 哈希，令牌泄露时无法从库里还原。
 */
function authenticate(request: FastifyRequest, db: Db): Device | null {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  if (!token) return null;
  return findDeviceByTokenHash(db, sha256(token));
}

/**
 * 把任务实体转成网关可执行的任务包。
 *
 * 平台不再拼工作区说明、也不再解析 `#名字`：工作区路由全部发生在员工本机
 * （网关读本地配置决定 cwd），这里只把任务原样下发。
 */
function toAssignment(run: Run, config: Config, db: Db): RunAssignment {
  const task = run.taskId ? assignment(getTask(db, run.taskId)!) : undefined;
  if (task && config.TASK_IMAGE_CHAT_IDS.includes(task.chatId) && db.prepare(`SELECT 1
      FROM task_messages l JOIN chat_messages c ON l.message_id=c.message_id
      WHERE l.task_id=? AND c.chat_id=? AND c.image_count>0 AND c.revoked=0`).get(task.id,task.chatId)) {
    task.hasImages = true;
  }
  return {
    runId: run.id,
    leaseMs: config.RUN_LEASE_MS,
    task,
    leaseId: run.leaseId as string,
    agentId: run.agentId,
    conversationId: run.conversationId,
    sessionRef: run.sessionRef,
    prompt: run.prompt,
    cwd: run.cwd,
    timeoutSec: config.AGENT_TIMEOUT_SEC,
    createdAt: run.createdAt,
  };
}

/**
 * 网关协议路由：register → enroll/poll → poll → ack → steps → report。
 * 全部是网关主动外连，平台不需要访问员工机器。
 */
export function registerBridgeRoutes(app: FastifyInstance, deps: BridgeRouteDeps): void {
  const { db, config, inbox, enroll, notifier, logger } = deps;

  const tasks = new TaskActions(db, inbox);
  function taskError(error: unknown, reply: FastifyReply) {
    if (!(error instanceof TaskError)) throw error;
    return reply.code(error.httpStatus).send({ ok: false, code: error.code, error: error.message });
  }

  const downloads = new Set<string>();
  app.post('/api/bridge/tasks/:taskId/image', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const { taskId } = request.params as { taskId: string };
    const parsed = TaskImageRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok:false, code:'INVALID_IMAGE', error:'图片参数格式错误' });
    const input = parsed.data;
    const check = () => {
      const device = authenticate(request, db);
      if (!device?.agentId || findActiveDeviceByAgent(db, device.agentId)?.id !== device.id) {
        throw new TaskError('UNAUTHORIZED', '设备未绑定或已失效', 401);
      }
      const message = tasks.imageSource(device, taskId, input);
      if (!config.TASK_CHAT_IDS.includes(message.chatId) || !config.TASK_IMAGE_CHAT_IDS.includes(message.chatId)) {
        throw new TaskError('IMAGE_DISABLED', '当前群未启用图片读取，请用文字补充', 403);
      }
      if (message.createdAt < Date.now() - config.TASK_RETENTION_DAYS * 86_400_000) {
        throw new TaskError('IMAGE_EXPIRED', '图片已过保留期，请重新发图', 410);
      }
      return { message, device };
    };
    let active = false;
    try {
      const { message, device } = check();
      const f = deps.feishu;
      if (!f?.getHistoryMessage || !f.getMessageImage || !/^[a-zA-Z0-9_-]+$/.test(device.id)) {
        throw new TaskError('IMAGE_UNAVAILABLE', '图片服务未配置，请用文字补充', 503);
      }
      if (downloads.has(taskId) || downloads.size >= 8) throw new TaskError('IMAGE_BUSY', '请逐张读取图片', 429);
      downloads.add(taskId);
      active = true;
      const publicKey = await readFile(join(config.DATA_DIR, 'task-image-keys', device.id + '.pem'), 'utf8')
        .catch(() => { throw new TaskError('IMAGE_NOT_PAIRED', '当前设备未配对读图公钥，请用文字补充', 403); });
      const live = await f.getHistoryMessage(message.chatId, input.messageId);
      const key = live?.imageKeys?.[input.index - 1];
      if (!live || live.revoked || !key || !sameMessage(message, live)) {
        throw new TaskError('IMAGE_CHANGED', '图片已撤回或内容发生变化，请重新提供', 410);
      }
      check();
      const bytes = await f.getMessageImage(input.messageId, key);
      const envelope = await sealTaskImage(taskId, input, bytes, publicKey);
      // 下载期间可能换机、改图、撤回、切换轮次、过期或结束任务。禁止沿用旧授权。
      const fresh = check();
      if (fresh.device.id !== device.id || fresh.message.imageDigest !== message.imageDigest) {
        throw new TaskError('IMAGE_CHANGED', '图片状态已变更', 409);
      }
      return { ok:true, envelope };
    } catch (error) {
      if (error instanceof TaskError) return taskError(error, reply);
      if (error instanceof InvalidImageError) {
        return reply.code(422).send({ ok:false, code:'INVALID_IMAGE', error:'请提供 8 MiB 内的 PNG、JPEG、GIF 或 WebP 图片' });
      }
      return reply.code(502).send({ ok:false, code:'IMAGE_UNAVAILABLE', error:'无法读取飞书原图，请检查资源权限或用文字补充' });
    } finally {
      if (active) downloads.delete(taskId);
    }
  });

  app.post('/api/bridge/tasks/:taskId/action', async (request, reply) => {
    const device = authenticate(request, db);
    if (!device?.agentId) return unauthorized(reply, '设备未绑定');
    const parsed = TaskActionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok:false, code:'INVALID_ACTION', error:'任务参数格式错误' });
    try {
      const { taskId } = request.params as { taskId: string };
      const result = tasks.handle(device, taskId, parsed.data);
      // 先校验设备和本轮等待，再向飞书复核确认消息，最后重读等待状态。
      // 在异步核验期间发生的撤销、唤醒或换机不能沿用旧快照。
      if (parsed.data.action !== 'waiting' || result.waiting !== true) return result;
      const verified = await deps.verifyTask(taskId);
      const freshDevice = authenticate(request, db);
      if (!freshDevice) return unauthorized(reply, '设备令牌无效');
      const fresh = tasks.handle(freshDevice, taskId, parsed.data);
      return verified ? fresh : { ...fresh, waiting: false };
    } catch (error) {
      return taskError(error, reply);
    }
  });

  // 按邮箱前缀查询飞书绑定的 open_id（客户端 CLI 使用），多个匹配固定取第一个
  app.get('/api/bridge/open-id', async (request, reply) => {
    const device = authenticate(request, db);
    if (!device) return unauthorized(reply, '设备令牌无效');
    const query = request.query as { email?: string };
    const prefix = typeof query.email === 'string' ? query.email.trim() : '';
    if (!prefix || prefix.length > 254) {
      return reply.code(400).send({ ok: false, code: 'INVALID_EMAIL', error: '请提供邮箱或邮箱前缀' });
    }
    const agent = findAgentByEmailPrefix(db, prefix);
    if (!agent || !agent.email) {
      return reply
        .code(404)
        .send({ ok: false, code: 'EMAIL_NOT_FOUND', error: '没有找到匹配该邮箱的飞书绑定 open_id' });
    }
    return { ok: true, openId: agent.feishuOpenId, email: agent.email };
  });

  // 注册设备并生成绑定码（无需认证：此时还没有令牌）
  app.post('/api/bridge/register', async (request, reply) => {
    const parsed = RegisterRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') });
    }
    const device = upsertDevice(db, parsed.data);
    const { code, expiresAt } = createEnrollCode(db, {
      deviceId: device.id,
      ttlSec: config.ENROLL_TTL_SEC,
      pepper: config.sessionSecret,
    });
    logger.info({ deviceId: device.id, machineName: device.machineName, runtime: device.runtime }, '设备注册');
    return {
      code,
      expiresAt,
      pollIntervalMs: 2_000,
      bindUrl: config.PUBLIC_BASE_URL ? `${config.PUBLIC_BASE_URL.replace(/\/$/, '')}/bind/${code}` : null,
    };
  });

  // 轮询绑定结果，绑定时一次性下发令牌
  app.post('/api/bridge/enroll/poll', async (request, reply) => {
    const parsed = EnrollPollRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: '绑定码格式错误' });
    }
    return enroll.poll(parsed.data.code);
  });

  // 长轮询接任务
  app.post('/api/bridge/poll', async (request, reply) => {
    const device = authenticate(request, db);
    if (!device) return unauthorized(reply, '设备令牌无效');
    if (!device.agentId) return unauthorized(reply, '设备尚未绑定 Agent，请先完成绑定');

    const parsed = PollRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: '心跳参数格式错误' });
    }
    const agent = findActiveDeviceByAgent(db, device.agentId);
    if (!agent || agent.id !== device.id) {
      return unauthorized(reply, '该设备已被替换或撤销，请重新登录');
    }

    // 主工作区是本机概念：网关每次心跳带上当前目录，变了才写库，后台跟着变
    const account = findAgentById(db, device.agentId);
    if (account) {
      if (parsed.data.cwd && parsed.data.cwd !== account.cwd) {
        updateAgent(db, account.id, { cwd: parsed.data.cwd });
      }
      if (parsed.data.description !== undefined && parsed.data.description !== account.description) {
        updateAgent(db, account.id, { description: parsed.data.description });
      }
    }

    touchDevice(db, device.id, {
      bridgeState: parsed.data.state,
      runtimeVersion: parsed.data.runtimeVersion ?? null,
      bridgeVersion: parsed.data.bridgeVersion ?? null,
    });

    // 一台设备对应一个 Agent（数字员工），任务按设备排队
    const run = await inbox.claim({
      agentIds: [device.agentId],
      deviceId: device.id,
      leaseMs: config.RUN_LEASE_MS,
      holdMs: config.POLL_HOLD_MS,
      taskFollowups: parsed.data.taskFollowups,
      taskCapacity: parsed.data.taskProtocol === 1 && parsed.data.activeRuns < (parsed.data.taskCapacity ?? 1)
        ? (parsed.data.taskCapacity ?? 1) : 0,
    });
    return { run: run ? toAssignment(run, config, db) : null, serverTime: new Date().toISOString() };
  });

  // 认领确认，刷新租约
  app.post('/api/bridge/runs/:runId/ack', async (request, reply) => {
    const device = authenticate(request, db);
    if (!device) return unauthorized(reply, '设备令牌无效');
    const params = request.params as { runId: string };
    const parsed = AckRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: '参数格式错误' });
    const ok = ackRun(db, {
      runId: params.runId,
      deviceId: device.id,
      leaseId: parsed.data.leaseId,
      leaseMs: config.RUN_LEASE_MS,
    });
    if (!ok) return reply.code(409).send({ ok: false, error: '租约已失效', code: 'LEASE_LOST' });
    return { ok: true };
  });

  // 批量上报 trace 步骤（幂等，可重传）
  app.post('/api/bridge/runs/:runId/steps', async (request, reply) => {
    const device = authenticate(request, db);
    if (!device) return unauthorized(reply, '设备令牌无效');
    const params = request.params as { runId: string };
    const parsed = StepsRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') });
    }
    const run = db.prepare('SELECT * FROM runs WHERE id = ? AND device_id = ?').get(params.runId, device.id) as
      | RunRow
      | undefined;
    if (!run) return reply.code(404).send({ ok: false, error: '任务不存在' });
    if (run.status !== 'running' || run.lease_id !== parsed.data.leaseId) {
      return reply.code(409).send({ ok: false, error: '任务已结束', code: 'RUN_CLOSED' });
    }
    // 通用任务的工具输出可能包含本地资料，禁止把原始 trace 传到平台。
    if (run.task_id) return { ok:true, accepted:0 };
    const accepted = ingestSteps(db, run.id, parsed.data.steps, config.TRACE_MAX_SUMMARY_CHARS);
    return { ok: true, accepted };
  });

  // 任务终态上报，同时回传结果到飞书
  app.post('/api/bridge/runs/:runId/report', async (request, reply) => {
    const device = authenticate(request, db);
    if (!device) return unauthorized(reply, '设备令牌无效');
    const params = request.params as { runId: string };
    const parsed = RunReportRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') });
    }
    const row = db.prepare('SELECT task_id FROM runs WHERE id=? AND device_id=?').get(params.runId,device.id);
    if (row?.task_id) {
      try {
        tasks.report(device,String(row.task_id),params.runId,parsed.data);
        return {ok:true};
      } catch (error) {
        return taskError(error,reply);
      }
    }
    const updated = finishRun(db, {
      runId: params.runId,
      deviceId: device.id,
      leaseId: parsed.data.leaseId,
      status: parsed.data.status,
      result: parsed.data.result ?? null,
      error: parsed.data.error ?? null,
      durationMs: parsed.data.durationMs ?? null,
      inputTokens: parsed.data.inputTokens ?? 0,
      outputTokens: parsed.data.outputTokens ?? 0,
      sessionRef: parsed.data.sessionRef ?? null,
      cwd: parsed.data.cwd ?? null,
    });
    if (!updated) {
      return reply.code(409).send({ ok: false, error: '租约已失效或任务已结束', code: 'LEASE_LOST' });
    }
    if (parsed.data.sessionRef) {
      updateConversationSession(db, updated.conversation_id, parsed.data.sessionRef);
    }
    notifier.notifyFinished(updated.id).catch((error: unknown) => {
      logger.error({ err: errorText(error), runId: updated.id }, '任务结果通知失败');
    });
    return { ok: true };
  });
}
