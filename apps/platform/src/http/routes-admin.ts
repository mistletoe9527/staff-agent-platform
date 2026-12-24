import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AgentStatus, RunStatus } from '@staff-agent/shared';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { deleteAgentAccount, findAgentByEmail, findAgentById, normalizeEmail, updateAgent } from '../domain/agents.js';
import type { FeishuPort } from '../feishu/client.js';
import { syncAgentProfile } from '../services/identity-service.js';
import { audit } from '../domain/audit.js';
import { revokeDevicesByAgent } from '../domain/devices.js';
import { findRunById, listRuns } from '../domain/runs.js';
import { listSteps } from '../domain/steps.js';
import { listAgentViews } from '../services/agent-views.js';
import { ADMIN_COOKIE, ADMIN_SESSION_TTL_MS, signAdminSession, verifyAdminSession } from '../services/web-auth.js';
import { buildStats } from '../trace/stats.js';
import { safeEqual } from '../util/hash.js';
import { errorText, type Logger } from '../util/logger.js';

/** 管理员路由依赖。 */
export interface AdminRouteDeps {
  db: Db;
  config: Config;
  /** 后台需要拉飞书姓名/头像，关闭飞书时是空实现 */
  feishu: FeishuPort;
  logger: Logger;
}

/** 登录请求。 */
const LoginSchema = z.object({ password: z.string().min(1).max(256) });

/** Agent 修改请求。 */
const AgentPatchSchema = z.object({
  name: z.string().min(1).max(64).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  /** 工作区说明：管理员也可以在这里补写，客户端下次上报会覆盖 */
  description: z.string().max(500).nullable().optional(),
  /** 邮箱：统一存小写；null 表示清除 */
  email: z.string().trim().min(3).max(254).email().nullable().optional(),
});

/** 管理后台路由。全部走 Cookie 会话，不做多级权限（私有化单租户场景）。 */
export function registerAdminRoutes(app: FastifyInstance, deps: AdminRouteDeps): void {
  const { db, config, feishu, logger } = deps;

  /** 统一鉴权。 */
  const requireAdmin = (request: FastifyRequest, reply: FastifyReply): boolean => {
    if (verifyAdminSession(request.cookies[ADMIN_COOKIE], config)) return true;
    void reply.code(401).send({ ok: false, error: '未登录或会话已过期', code: 'UNAUTHORIZED' });
    return false;
  };

  app.post('/api/admin/login', async (request, reply) => {
    const parsed = LoginSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: '口令格式错误' });
    if (!safeEqual(parsed.data.password, config.ADMIN_PASSWORD)) {
      logger.warn({ ip: request.ip }, '管理后台登录失败');
      return reply.code(401).send({ ok: false, error: '口令错误' });
    }
    reply.setCookie(ADMIN_COOKIE, signAdminSession(config), {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      maxAge: ADMIN_SESSION_TTL_MS / 1000,
      secure: config.NODE_ENV === 'production' && Boolean(config.PUBLIC_BASE_URL?.startsWith('https://')),
    });
    audit(db, { actor: `admin@${request.ip}`, action: 'admin.login' });
    return { ok: true };
  });

  app.post('/api/admin/logout', async (_request, reply) => {
    reply.clearCookie(ADMIN_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/admin/session', async (request) => {
    return { authenticated: verifyAdminSession(request.cookies[ADMIN_COOKIE], config) };
  });

  // Agent 列表（设备与统计批量取回，无 N+1）
  app.get('/api/admin/agents', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const query = request.query as { q?: string; status?: AgentStatus };
    const items = listAgentViews(db, {
      q: query.q?.trim() || undefined,
      status: query.status === 'active' || query.status === 'disabled' ? query.status : undefined,
      onlineWindowSec: config.ONLINE_WINDOW_SEC,
    });
    return { items };
  });

  // 重新拉一次飞书姓名与头像（开了通讯录权限后不用员工重登）
  app.post('/api/admin/agents/:id/sync-profile', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const params = request.params as { id: string };
    const agent = findAgentById(db, params.id);
    if (!agent) return reply.code(404).send({ ok: false, error: 'Agent 不存在' });
    const result = await syncAgentProfile(db, feishu, agent.id, logger);
    if (!result) return reply.code(404).send({ ok: false, error: 'Agent 不存在' });
    const { agent: updated, error } = result;
    audit(db, { actor: `admin@${request.ip}`, action: 'agent.sync_profile', target: agent.id, detail: null });
    if (!updated.feishuName && !updated.feishuAvatarUrl) {
      // 把飞书的错误码与处理建议原样带给后台，不再给一句无法排查的笼统提示
      return reply.code(502).send({
        ok: false,
        error: error
          ? `同步飞书身份失败：${error.hint}`
          : '没有拿到飞书身份：飞书返回的数据里没有姓名/头像，检查该员工是否已完善通讯录资料',
        feishuCode: error?.code ?? null,
        feishuMsg: error?.msg ?? null,
      });
    }
    return {
      ok: true,
      feishuName: updated.feishuName,
      feishuAvatarUrl: updated.feishuAvatarUrl,
      name: updated.name,
    };
  });

  // 修改 Agent 名称 / 启用禁用
  app.patch('/api/admin/agents/:id', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const params = request.params as { id: string };
    const parsed = AgentPatchSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: '参数格式错误' });
    const agent = findAgentById(db, params.id);
    if (!agent) return reply.code(404).send({ ok: false, error: 'Agent 不存在' });
    const patch = { ...parsed.data };
    if (patch.email !== undefined) {
      const email = patch.email === null ? null : normalizeEmail(patch.email);
      if (email) {
        const owner = findAgentByEmail(db, email);
        if (owner && owner.id !== agent.id) {
          return reply.code(409).send({ ok: false, error: '该邮箱已被其他数字员工绑定', code: 'EMAIL_TAKEN' });
        }
      }
      patch.email = email;
    }
    updateAgent(db, params.id, patch);
    audit(db, {
      actor: `admin@${request.ip}`,
      action: 'agent.update',
      target: params.id,
      detail: JSON.stringify(patch),
    });
    return { ok: true, email: patch.email ?? agent.email };
  });

  // 强制下线（撤销设备令牌，换机 / 离职 / 异常处置）
  app.post('/api/admin/agents/:id/kick', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const params = request.params as { id: string };
    const agent = findAgentById(db, params.id);
    if (!agent) return reply.code(404).send({ ok: false, error: 'Agent 不存在' });
    const revoked = revokeDevicesByAgent(db, params.id);
    audit(db, { actor: `admin@${request.ip}`, action: 'agent.kick', target: params.id, detail: `revoked=${revoked}` });
    return { ok: true, revoked };
  });

  // 删除数字员工（不可逆）：撤销设备、清会话与绑定码；历史任务与 trace 保留
  app.delete('/api/admin/agents/:id', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const params = request.params as { id: string };
    const query = request.query as { confirm?: string };
    const agent = findAgentById(db, params.id);
    if (!agent) return reply.code(404).send({ ok: false, error: 'Agent 不存在' });
    // 二次确认：必须把名字原样带上，避免误点
    if ((query.confirm ?? '').trim().toLowerCase() !== agent.name.trim().toLowerCase()) {
      return reply.code(400).send({ ok: false, error: `确认参数不匹配：请带上 ?confirm=${encodeURIComponent(agent.name)}` });
    }
    if (db.prepare(`SELECT 1 FROM tasks WHERE agent_id=?
      AND status NOT IN ('COMPLETED','REJECTED','FAILED','EXPIRED','CANCELLED') LIMIT 1`).get(agent.id)) {
      return reply.code(409).send({ ok: false, error: '仍有在途群任务，请先核对并结束任务。紧急停用可撤销设备令牌。' });
    }
    const result = deleteAgentAccount(db, agent.id);
    audit(db, {
      actor: `admin@${request.ip}`,
      action: 'agent.delete',
      target: agent.id,
      detail: JSON.stringify({
        name: agent.name,
        feishuOpenId: agent.feishuOpenId,
        ...result,
      }),
    });
    logger.info({ agentId: agent.id, name: agent.name, ...result }, '数字员工已删除');
    return { ok: true, ...result };
  });

  // 群任务与同步健康状态。不要把群消息、凭据或外部事件暴露到管理列表。
  app.get('/api/admin/group-tasks', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    return {
      groups: db.prepare(`SELECT chat_id AS chatId, seq, synced, checked_at AS checkedAt,
        (SELECT count(*) FROM task_outbox o WHERE o.chat_id=c.chat_id AND o.delivered_at IS NULL) AS pendingReplies
        FROM chat_cursors c WHERE enabled_at<>0`).all(),
      items: db.prepare(`SELECT id, agent_id AS agentId, chat_id AS chatId, status, version, run_id AS runId,
        start_seq AS startSeq, deadline_seq AS deadlineSeq, deadline_at AS deadlineAt, updated_at AS updatedAt
        FROM tasks ORDER BY updated_at DESC LIMIT 100`).all(),
    };
  });

  // 任务列表（按月窗口 + 游标分页）
  app.get('/api/admin/runs', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const query = request.query as {
      agentId?: string;
      status?: RunStatus;
      cursor?: string;
      limit?: string;
      days?: string;
    };
    const limit = Math.min(Math.max(Number(query.limit ?? 30), 1), 100);
    const days = Math.min(Math.max(Number(query.days ?? 7), 1), 90);
    const from = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const page = listRuns(db, {
      agentId: query.agentId,
      status: query.status,
      from,
      cursor: query.cursor,
      limit,
    });
    return {
      items: page.items.map((row) => ({
        id: row.id,
        taskId: row.task_id,
        agentId: row.agent_id,
        agentName: row.agent_name,
        status: row.status,
        promptPreview: row.prompt.slice(0, 120),
        cwd: row.cwd,
        createdAt: row.created_at,
        endedAt: row.ended_at,
        durationMs: row.duration_ms,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        error: row.error,
      })),
      nextCursor: page.nextCursor,
    };
  });

  // 任务详情 + 全量步骤
  app.get('/api/admin/runs/:id', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const params = request.params as { id: string };
    const run = findRunById(db, params.id);
    if (!run) return reply.code(404).send({ ok: false, error: '任务不存在' });
    const agent = findAgentById(db, run.agentId);
    const steps = listSteps(db, run.id);
    return {
      id: run.id,
      taskId: run.taskId,
      agentId: run.agentId,
      agentName: agent?.name ?? '未知 Agent',
      status: run.status,
      promptPreview: run.prompt.slice(0, 120),
      prompt: run.prompt,
      cwd: run.cwd,
      result: run.result,
      createdAt: run.createdAt,
      endedAt: run.endedAt,
      durationMs: run.durationMs,
      inputTokens: run.inputTokens,
      outputTokens: run.outputTokens,
      error: run.error,
      steps: steps.map((step) => ({
        seq: step.seq,
        type: step.type,
        name: step.name,
        inputSummary: step.inputSummary,
        outputSummary: step.outputSummary,
        durationMs: step.durationMs,
        inputTokens: step.inputTokens,
        outputTokens: step.outputTokens,
        isError: step.isError,
        createdAt: step.createdAt,
      })),
    };
  });

  // 聚合统计
  app.get('/api/admin/stats', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const query = request.query as { days?: string };
    const days = Math.min(Math.max(Number(query.days ?? 7), 1), 90);
    try {
      return buildStats(db, { days, onlineWindowSec: config.ONLINE_WINDOW_SEC });
    } catch (error) {
      logger.error({ err: errorText(error) }, '统计查询失败');
      return reply.code(500).send({ ok: false, error: '统计查询失败' });
    }
  });
}
