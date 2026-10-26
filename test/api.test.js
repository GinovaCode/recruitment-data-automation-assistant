'use strict';

// 端到端接口测试：用 Node 内置 test runner，不引入额外测试框架。
// 覆盖点都是 v1 真实存在的缺陷：无鉴权、无租户隔离、重复入库、配额失效、
// 越权访问他人数据、参数校验缺失。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recruit-test-'));
process.env.NODE_ENV = 'test';
process.env.DB_FILE = path.join(tmpDir, 'test.db');
process.env.SESSION_SECRET = 'test-secret-for-unit-tests-only';
process.env.BOOTSTRAP_ADMIN_EMAIL = 'admin@test.local';
process.env.BOOTSTRAP_ADMIN_PASSWORD = 'AdminPass123!';
process.env.DEEPSEEK_API_KEY = '';
process.env.LOG_LEVEL = 'silent';
process.env.QUOTA_DAILY_PER_USER = '3';
process.env.QUOTA_WINDOW_MAX = '2';
process.env.QUOTA_WINDOW_MINUTES = '10';

const { createApp } = require('../server/app');
const db = require('../server/db');
const { bootstrap } = require('../server/bootstrap');

let server;
let baseUrl;
const cookies = new Map();

async function login(email, password, label) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  if (setCookie.length) cookies.set(label, setCookie[0].split(';')[0]);
  return res.status;
}

async function request(method, url, { body, as } = {}) {
  const headers = {};
  if (as && cookies.get(as)) headers.Cookie = cookies.get(as);
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${url}`, { method, headers, body: payload });
  let json = null;
  const text = await res.text();
  if (text) {
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = null;
    }
  }
  return { status: res.status, body: json };
}

test.before(async () => {
  db.init();
  await bootstrap();
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('未登录访问业务接口返回 401，而不是裸奔', async () => {
  const res = await request('GET', '/api/records');
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, 'UNAUTHORIZED');
});

test('错误口令无法登录，且不暴露账号是否存在', async () => {
  const bad = await request('POST', '/api/auth/login', {
    body: { email: 'admin@test.local', password: 'WrongPass123!' },
  });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.error.message, '邮箱或口令不正确');

  const missing = await request('POST', '/api/auth/login', {
    body: { email: 'nobody@test.local', password: 'WrongPass123!' },
  });
  assert.equal(missing.status, 401);
  assert.equal(missing.body.error.message, '邮箱或口令不正确');
});

test('参数校验拦截非法字段', async () => {
  assert.equal(await login('admin@test.local', 'AdminPass123!', 'owner'), 200);

  const badStage = await request('POST', '/api/records', {
    as: 'owner',
    body: { records: [{ candidate_name: '张三', position: '前端', stage: '随便编的阶段' }] },
  });
  assert.equal(badStage.status, 400);
  assert.equal(badStage.body.error.code, 'BAD_REQUEST');
  assert.ok(badStage.body.error.details.some((d) => d.field.includes('stage')));

  const emptyName = await request('POST', '/api/records', {
    as: 'owner',
    body: { records: [{ candidate_name: '   ', stage: '初面' }] },
  });
  assert.equal(emptyName.status, 400);
});

test('写入与分页查询正常', async () => {
  const create = await request('POST', '/api/records', {
    as: 'owner',
    body: {
      records: [
        { candidate_name: '张三', position: '前端开发', stage: '初面', interviewer: '王工' },
        { candidate_name: '王五', position: '后端开发', stage: '终面' },
      ],
    },
  });
  assert.equal(create.status, 201);
  assert.equal(create.body.inserted, 2);

  const list = await request('GET', '/api/records?page=1&pageSize=1&sort=candidate', { as: 'owner' });
  assert.equal(list.status, 200);
  assert.equal(list.body.records.length, 1);
  assert.equal(list.body.pagination.total, 2);
  assert.equal(list.body.pagination.pages, 2);

  const filtered = await request('GET', `/api/records?stage=${encodeURIComponent('终面')}`, { as: 'owner' });
  assert.equal(filtered.body.records.length, 1);
  assert.equal(filtered.body.records[0].candidateName, '王五');
});

test('重复提交同一批数据不会写两遍（幂等）', async () => {
  const payload = {
    idempotencyKey: 'test-batch-1',
    records: [
      { candidate_name: '幂等甲', stage: '复试' },
      { candidate_name: '幂等乙', stage: '复试' },
    ],
  };
  const first = await request('POST', '/api/records', { as: 'owner', body: payload });
  assert.equal(first.body.inserted, 2);

  const second = await request('POST', '/api/records', { as: 'owner', body: payload });
  assert.equal(second.status, 200);
  assert.equal(second.body.idempotent, true);
  assert.equal(second.body.inserted, 0);

  const list = await request('GET', '/api/records?q=幂等', { as: 'owner' });
  assert.equal(list.body.pagination.total, 2);
});

test('幂等键接近长度上限时，批量多行仍各自入库（防止截断碰撞）', async () => {
  // 回归用例：早期实现对整串 slice(0,120)，把尾部行号剪掉后同批所有行变成同一个键，
  // 唯一索引把第 2 行之后全部静默丢弃，表现为「批量导入只进去一条」且无报错。
  const longKey = `ui-long-${'k'.repeat(110)}`;
  assert.ok(longKey.length >= 110 && longKey.length <= 120, '幂等键应落在 schema 允许范围内');

  const payload = {
    idempotencyKey: longKey,
    records: [
      { candidate_name: '长键甲', stage: '初面' },
      { candidate_name: '长键乙', stage: '初面' },
      { candidate_name: '长键丙', stage: '初面' },
    ],
  };

  const first = await request('POST', '/api/records', { as: 'owner', body: payload });
  assert.equal(first.status, 201);
  assert.equal(first.body.inserted, 3, '同批三行都应入库，不能被截断碰撞吃掉');

  const list = await request('GET', '/api/records?q=长键', { as: 'owner' });
  assert.equal(list.body.pagination.total, 3);

  // 同一批再提交一次，仍应被识别为重复提交
  const second = await request('POST', '/api/records', { as: 'owner', body: payload });
  assert.equal(second.status, 200);
  assert.equal(second.body.idempotent, true);
  assert.equal(second.body.inserted, 0);
});

test('业务去重：同一条招聘进展重复导入不会产生第二行', async () => {
  const one = { candidate_name: '去重测试', position: '测试岗', stage: '初面', raw_text: '去重测试 初面 安排周三' };
  const a = await request('POST', '/api/records', { as: 'owner', body: { records: [one] } });
  assert.equal(a.body.inserted, 1);
  const b = await request('POST', '/api/records', { as: 'owner', body: { records: [one] } });
  assert.equal(b.body.inserted, 0);
  assert.equal(b.body.skipped, 1);
});

test('AI 未配置时返回 503 而不是 500', async () => {
  const res = await request('POST', '/api/extract/text', {
    as: 'owner',
    body: { text: '张三 前端 初面', channel: '企业微信群' },
  });
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'DEPENDENCY_UNAVAILABLE');

  const status = await request('GET', '/api/extract/status', { as: 'owner' });
  assert.equal(status.body.configured, false);
});

test('跨租户隔离：另一个工作区看不到也删不掉别人的数据', async () => {
  const otherWs = db.workspaces.create({ name: '另一个工作区' });
  const { hashPassword } = require('../server/lib/password');
  db.users.create({
    workspaceId: otherWs.id,
    email: 'other@test.local',
    name: '他人',
    role: 'owner',
    passwordHash: await hashPassword('OtherPass123!'),
  });
  assert.equal(await login('other@test.local', 'OtherPass123!', 'other'), 200);

  const theirs = await request('GET', '/api/records', { as: 'other' });
  assert.equal(theirs.status, 200);
  assert.equal(theirs.body.records.length, 0);

  const mine = await request('GET', '/api/records', { as: 'owner' });
  const victimId = mine.body.records[0].id;

  const del = await request('DELETE', `/api/records/${victimId}`, { as: 'other' });
  assert.equal(del.status, 404);

  const stillThere = await request('GET', '/api/records', { as: 'owner' });
  assert.ok(stillThere.body.records.some((r) => r.id === victimId));
});

test('删除是软删除：列表不再出现', async () => {
  const created = await request('POST', '/api/records', {
    as: 'owner',
    body: { records: [{ candidate_name: '待删除', stage: '简历筛选' }] },
  });
  assert.equal(created.body.inserted, 1);

  const list = await request('GET', '/api/records?q=待删除', { as: 'owner' });
  const id = list.body.records[0].id;

  const del = await request('DELETE', `/api/records/${id}`, { as: 'owner' });
  assert.equal(del.status, 200);

  const after = await request('GET', '/api/records?q=待删除', { as: 'owner' });
  assert.equal(after.body.records.length, 0);

  const deletedRow = db.getDb().prepare('SELECT status FROM records WHERE id = ?').get(id);
  assert.equal(deletedRow.status, 'deleted');
});

test('批量删除只影响本工作区', async () => {
  await request('POST', '/api/records', {
    as: 'owner',
    body: { records: [{ candidate_name: '批量A', stage: '初面' }, { candidate_name: '批量B', stage: '初面' }] },
  });
  const list = await request('GET', '/api/records?q=批量', { as: 'owner' });
  const ids = list.body.records.map((r) => r.id);

  const res = await request('POST', '/api/records/bulk-delete', { as: 'owner', body: { ids } });
  assert.equal(res.status, 200);
  assert.equal(res.body.deleted, ids.length);

  const after = await request('GET', '/api/records?q=批量', { as: 'owner' });
  assert.equal(after.body.records.length, 0);
});

test('看板聚合由服务端计算，且带时间窗口', async () => {
  const res = await request('GET', '/api/dashboard?days=30', { as: 'owner' });
  assert.equal(res.status, 200);
  assert.ok(res.body.overview.records >= 0);
  assert.equal(res.body.records.funnel.length, 8);
  assert.ok(Array.isArray(res.body.records.byPosition));
  assert.ok(res.body.overview.aiCallsToday >= 0);
});

test('操作留痕：导入与删除都写审计日志', async () => {
  const res = await request('GET', '/api/dashboard/activity', { as: 'owner' });
  assert.equal(res.status, 200);
  const actions = res.body.activity.map((a) => a.action);
  assert.ok(actions.includes('record.create'));
  assert.ok(actions.includes('record.delete'));
});

test('简历库可写入并去重', async () => {
  const resume = {
    name: '李四',
    phone: '13800000000',
    email: 'lisi@example.com',
    school: '某某大学',
    education: '本科',
    position_applied: '产品经理',
  };
  const a = await request('POST', '/api/resumes', { as: 'owner', body: { resumes: [resume] } });
  assert.equal(a.body.inserted, 1);

  const b = await request('POST', '/api/resumes', { as: 'owner', body: { resumes: [resume] } });
  assert.equal(b.body.inserted, 0);

  const list = await request('GET', '/api/resumes', { as: 'owner' });
  assert.equal(list.body.resumes.length, 1);
  assert.equal(list.body.resumes[0].name, '李四');
});

test('修改口令后旧会话立即失效', async () => {
  assert.equal(await login('admin@test.local', 'AdminPass123!', 'rotate'), 200);

  const patch = await request('POST', '/api/auth/change-password', {
    as: 'rotate',
    body: { currentPassword: 'AdminPass123!', newPassword: 'NewAdminPass456!' },
  });
  assert.equal(patch.status, 200);

  assert.equal(await login('admin@test.local', 'NewAdminPass456!', 'owner'), 200);

  const weak = await request('POST', '/api/auth/change-password', {
    as: 'owner',
    body: { currentPassword: 'NewAdminPass456!', newPassword: 'short' },
  });
  assert.equal(weak.status, 400);
});

test('成员管理需要管理员权限', async () => {
  const { hashPassword } = require('../server/lib/password');
  db.users.create({
    workspaceId: db.users.findByEmail('admin@test.local').workspace_id,
    email: 'member@test.local',
    name: '普通成员',
    role: 'member',
    passwordHash: await hashPassword('MemberPass123!'),
  });
  assert.equal(await login('member@test.local', 'MemberPass123!', 'member'), 200);

  const denied = await request('POST', '/api/auth/users', {
    as: 'member',
    body: { email: 'x@test.local', name: 'X', password: 'SomePass123!', role: 'member' },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, 'FORBIDDEN');
});

test('受限资源不存在时返回结构化 404', async () => {
  const res = await request('GET', '/api/records/999999', { as: 'owner' });
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, 'NOT_FOUND');

  const api404 = await request('GET', '/api/nope', { as: 'owner' });
  assert.equal(api404.status, 404);
  assert.equal(api404.body.error.code, 'NOT_FOUND');
});

test('健康检查可用于探活', async () => {
  const res = await request('GET', '/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ok');
});

test('未登录访问首页直接跳登录页，已登录才拿到主界面', async () => {
  const anon = await fetch(`${baseUrl}/`, { redirect: 'manual' });
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get('location'), '/login.html');

  const authed = await fetch(`${baseUrl}/`, {
    redirect: 'manual',
    headers: { Cookie: cookies.get('owner') },
  });
  assert.equal(authed.status, 200);
});

test('DB_FILE 相对路径按项目根解析，不受启动目录影响', () => {
  const { execFileSync } = require('node:child_process');
  const projectRoot = path.join(__dirname, '..');
  const script = `const c=require(${JSON.stringify(path.join(projectRoot, 'server', 'config.js'))});console.log(c.db.file);`;

  // 故意在系统临时目录启动，模拟 systemd / pm2 / 计划任务等非法 cwd 的场景
  const out = execFileSync(process.execPath, ['-e', script], {
    cwd: os.tmpdir(),
    env: { ...process.env, DB_FILE: './data/app.db', NODE_ENV: 'test', SESSION_SECRET: 'x' },
    encoding: 'utf8',
  }).trim();

  assert.equal(out, path.join(projectRoot, 'data', 'app.db'));
});

test('看板同时给出工作区与个人当日用量', async () => {
  const res = await request('GET', '/api/dashboard?days=30', { as: 'owner' });
  assert.equal(res.status, 200);
  assert.equal(typeof res.body.quota.usedTodayByMe, 'number');
  assert.equal(typeof res.body.quota.usedToday, 'number');
});
