import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { audit } from '../domain/audit.js';
import { findAgentByEmail, findAgentByOpenId, normalizeEmail, updateAgent } from '../domain/agents.js';
import { readViewer } from '../services/web-auth.js';

/** 个人资料路由依赖。 */
export interface ProfileRouteDeps {
  db: Db;
  config: Config;
}

/** 邮箱绑定/修改请求。传 null 表示清除邮箱。 */
const EmailUpdateSchema = z.object({
  email: z.string().trim().min(3).max(254).email().nullable(),
});

/**
 * 员工个人资料：绑定 / 修改自己的邮箱。
 *
 * 邮箱是平台补充的身份映射（飞书绑定本身不带），CLI 与后台用邮箱前缀查飞书 open_id。
 * 管理员维护他人邮箱走 /api/admin/agents/:id；这里只服务飞书登录的员工本人。
 */
export function registerProfileRoutes(app: FastifyInstance, deps: ProfileRouteDeps): void {
  const { db, config } = deps;

  app.get('/api/profile/email', async (request, reply) => {
    const viewer = readViewer(request, config);
    if (!viewer) return reply.code(401).send({ ok: false, error: '未登录或会话已过期', code: 'UNAUTHORIZED' });
    if (viewer.kind !== 'employee' || !viewer.openId) {
      return reply
        .code(400)
        .send({ ok: false, error: '管理员账号没有飞书 open_id，请在 Agent 列表中修改员工邮箱', code: 'NOT_EMPLOYEE' });
    }
    const agent = findAgentByOpenId(db, viewer.openId);
    return {
      ok: true,
      openId: viewer.openId,
      email: agent?.email ?? null,
      agentBound: Boolean(agent),
    };
  });

  app.put('/api/profile/email', async (request, reply) => {
    const viewer = readViewer(request, config);
    if (!viewer) return reply.code(401).send({ ok: false, error: '未登录或会话已过期', code: 'UNAUTHORIZED' });
    if (viewer.kind !== 'employee' || !viewer.openId) {
      return reply
        .code(400)
        .send({ ok: false, error: '管理员账号没有飞书 open_id，请在 Agent 列表中修改员工邮箱', code: 'NOT_EMPLOYEE' });
    }
    const parsed = EmailUpdateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: '邮箱格式错误' });
    const agent = findAgentByOpenId(db, viewer.openId);
    if (!agent) {
      return reply
        .code(404)
        .send({ ok: false, error: '尚未绑定客户端 Agent，请先运行 sa login 完成绑定后再设置邮箱', code: 'AGENT_NOT_BOUND' });
    }
    const email = parsed.data.email === null ? null : normalizeEmail(parsed.data.email);
    if (email) {
      const owner = findAgentByEmail(db, email);
      if (owner && owner.id !== agent.id) {
        return reply.code(409).send({ ok: false, error: '该邮箱已被其他数字员工绑定', code: 'EMAIL_TAKEN' });
      }
    }
    updateAgent(db, agent.id, { email });
    audit(db, {
      actor: `feishu:${viewer.openId}`,
      action: 'profile.update_email',
      target: agent.id,
      detail: email,
    });
    return { ok: true, email };
  });
}
