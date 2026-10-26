'use strict';

// 启动引导：把「第一次部署要做什么」变成确定性代码。
// 生产环境没有种子管理员就必须拒绝启动，否则会出现无人能登录的死系统。

const config = require('./config');
const db = require('./db');
const { hashPassword, assertPasswordStrength } = require('./lib/password');
const logger = require('./lib/logger');

async function bootstrap({ allowCreateAdmin = true } = {}) {
  const userCount = db.users.count();
  if (userCount > 0) return { created: false, reason: 'already_initialized' };

  if (!allowCreateAdmin) {
    return { created: false, reason: 'skipped' };
  }

  const { email, password, name, workspaceName } = config.bootstrap;
  if (!password) {
    if (config.isProd) {
      throw new Error(
        '数据库为空但未提供 BOOTSTRAP_ADMIN_PASSWORD，无法创建初始管理员。' +
          '请在环境变量中设置后重新启动。',
      );
    }
    logger.warn('开发环境未设置 BOOTSTRAP_ADMIN_PASSWORD，跳过初始管理员创建');
    return { created: false, reason: 'no_password' };
  }

  const weak = assertPasswordStrength(password);
  if (weak) throw new Error(`BOOTSTRAP_ADMIN_PASSWORD 不满足要求：${weak}`);

  const workspace = db.workspaces.create({ name: workspaceName });
  const passwordHash = await hashPassword(password);
  const user = db.users.create({
    workspaceId: workspace.id,
    email,
    name,
    role: 'owner',
    passwordHash,
  });

  logger.info({ email, workspaceId: workspace.id }, '已创建初始管理员与工作区');
  return { created: true, user, workspace };
}

module.exports = { bootstrap };
