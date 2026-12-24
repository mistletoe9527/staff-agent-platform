import test from 'node:test';
import { strict as assert } from 'node:assert';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { setup } from './fixture.js';
import { createAgent, findAgentByEmailPrefix, updateAgent } from '../src/domain/agents.js';
import { registerAdminRoutes } from '../src/http/routes-admin.js';
import { registerProfileRoutes } from '../src/http/routes-profile.js';
import { NoopFeishuClient } from '../src/feishu/client.js';
import {
  ADMIN_COOKIE,
  USER_COOKIE,
  signAdminSession,
  signEmployeeSession,
} from '../src/services/web-auth.js';

test('后台与员工个人资料可绑定/修改邮箱，并按前缀查询 open_id（多个匹配取第一个）', async () => {
  const { app, db, config, logger, agent, token } = await setup();
  const second = createAgent(db, {
    feishuOpenId: 'owner-2',
    feishuName: null,
    name: 'agent-2',
    runtime: 'pi',
  });
  const profileApp = Fastify();
  await profileApp.register(cookie);
  registerAdminRoutes(profileApp, { db, config, feishu: new NoopFeishuClient(logger), logger });
  registerProfileRoutes(profileApp, { db, config });

  try {
    // 员工个人资料：尚未绑定邮箱时返回 null
    const employeeCookie = `${USER_COOKIE}=${signEmployeeSession(config, { openId: 'owner', name: 'Owner' })}`;
    const adminCookie = `${ADMIN_COOKIE}=${signAdminSession(config)}`;

    const initial = await profileApp.inject({
      method: 'GET',
      url: '/api/profile/email',
      headers: { cookie: employeeCookie },
    });
    assert.equal(initial.statusCode, 200, initial.body);
    assert.equal(initial.json().email, null);

    const bind = await profileApp.inject({
      method: 'PUT',
      url: '/api/profile/email',
      headers: { cookie: employeeCookie },
      payload: { email: 'Alice@Example.com' },
    });
    assert.equal(bind.statusCode, 200, bind.body);
    assert.equal(bind.json().email, 'alice@example.com');

    // 绑定的邮箱归一化为小写
    const row = db.prepare('SELECT email FROM agents WHERE id = ?').get(agent.id) as { email: string };
    assert.equal(row.email, 'alice@example.com');

    // 修改邮箱
    const modify = await profileApp.inject({
      method: 'PUT',
      url: '/api/profile/email',
      headers: { cookie: employeeCookie },
      payload: { email: 'alice.wang@example.com' },
    });
    assert.equal(modify.statusCode, 200, modify.body);
    assert.equal(modify.json().email, 'alice.wang@example.com');

    // 管理员给另一个 Agent 绑定邮箱；重复邮箱冲突返回 409
    const adminBind = await profileApp.inject({
      method: 'PATCH',
      url: `/api/admin/agents/${second.id}`,
      headers: { cookie: adminCookie },
      payload: { email: 'Alice.Wang@example.com' },
    });
    assert.equal(adminBind.statusCode, 409, adminBind.body);
    const adminBind2 = await profileApp.inject({
      method: 'PATCH',
      url: `/api/admin/agents/${second.id}`,
      headers: { cookie: adminCookie },
      payload: { email: 'alicia@example.com' },
    });
    assert.equal(adminBind2.statusCode, 200, adminBind2.body);

    // 前缀查询：先绑定 alice.wang，后绑定 alicia，前缀 ali 取第一个（alice.wang）
    const first = await app.inject({
      method: 'GET',
      url: '/api/bridge/open-id?email=Ali',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json(), {
      ok: true,
      openId: 'owner',
      email: 'alice.wang@example.com',
    });

    // 精确命中优先
    const exact = await app.inject({
      method: 'GET',
      url: '/api/bridge/open-id?email=alicia@example.com',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(exact.statusCode, 200, exact.body);
    assert.equal(exact.json().openId, 'owner-2');

    // 查询不到 / 无认证 / 参数缺失
    const missing = await app.inject({
      method: 'GET',
      url: '/api/bridge/open-id?email=nobody',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(missing.statusCode, 404, missing.body);
    const unauthorized = await app.inject({ method: 'GET', url: '/api/bridge/open-id?email=ali' });
    assert.equal(unauthorized.statusCode, 401, unauthorized.body);
    const invalid = await app.inject({
      method: 'GET',
      url: '/api/bridge/open-id',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(invalid.statusCode, 400, invalid.body);

    // 员工未绑定 Agent 时不能设置邮箱
    const unboundCookie = `${USER_COOKIE}=${signEmployeeSession(config, { openId: 'nobody', name: 'Nobody' })}`;
    const unbound = await profileApp.inject({
      method: 'PUT',
      url: '/api/profile/email',
      headers: { cookie: unboundCookie },
      payload: { email: 'nobody@example.com' },
    });
    assert.equal(unbound.statusCode, 404, unbound.body);

    // 领域层前缀匹配支持转义 LIKE 通配符
    updateAgent(db, second.id, { email: '100%_test@example.com' });
    assert.equal(findAgentByEmailPrefix(db, '100%_')?.id, second.id);
    assert.equal(findAgentByEmailPrefix(db, '%'), null);
  } finally {
    await profileApp.close();
    await app.close();
    db.close();
  }
});
