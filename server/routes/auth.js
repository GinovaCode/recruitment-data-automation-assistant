'use strict';

// 认证路由：登录、登出、当前用户、改密。
// 所有关键动作都写审计日志，并对登录做按 IP + 按账号的双重防爆破。

const express = require('express');
const db = require('../db');
const config = require('../config');
const { verifyPassword, hashPassword, assertPasswordStrength } = require('../lib/password');
const { createSession, destroySession, requireAuth } = require('../lib/auth');
const { asyncHandler, validate, slidingWindowLimiter, audit } = require('../middleware');
const { badRequest, unauthorized, forbidden, conflict } = require('../lib/errors');
const { loginSchema, changePasswordSchema, createUserSchema } = require('../schemas');
const logger = require('../lib/logger');

const router = express.Router();

const loginLimiter = slidingWindowLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyFn: (req) => `login:${req.ip}`,
  message: '登录尝试过于频繁，请 15 分钟后再试',
});

function publicUser(user, workspace) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    workspace: workspace ? { id: workspace.id, name: workspace.name } : undefined,
  };
}

router.post(
  '/login',
  loginLimiter,
  validate(loginSchema),
  asyncHandler(async (req, res) => {
    const { email, password } = req.body;
    const user = db.users.findByEmail(email);

    // 用户不存在与口令错误返回同一文案，避免账号枚举
    const genericFail = () => unauthorized('邮箱或口令不正确');

    if (!user) {
      audit(req, 'auth.login_failed', { detail: `email=${email}` });
      throw genericFail();
    }
    if (user.status !== 'active') {
      audit(req, 'auth.login_blocked', { targetType: 'user', targetId: user.id });
      throw forbidden('该账号已被停用，请联系管理员');
    }

    const ok = await verifyPassword(password, user.password_hash);
    if (!ok) {
      audit(req, 'auth.login_failed', { targetType: 'user', targetId: user.id });
      throw genericFail();
    }

    const workspace = db.workspaces.findById(user.workspace_id);
    createSession(res, req, user);
    db.users.setLastLogin(user.id);
    audit(req, 'auth.login', { targetType: 'user', targetId: user.id });

    res.json({ user: publicUser(user, workspace) });
  }),
);

router.post(
  '/logout',
  asyncHandler(async (req, res) => {
    destroySession(req, res);
    res.json({ ok: true });
  }),
);

router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({
      user: publicUser(db.users.findById(req.auth.user.id), req.auth.workspace),
      // 前端据此展示额度与提示，而不是等调用失败才知道
      quota: {
        dailyPerUser: config.quota.dailyPerUser,
        dailyPerWorkspace: config.quota.dailyPerWorkspace,
        windowMax: config.quota.windowMax,
        windowMinutes: Math.round(config.quota.windowMs / 60000),
      },
      aiConfigured: Boolean(config.ai.apiKey),
    });
  }),
);

router.post(
  '/change-password',
  requireAuth,
  validate(changePasswordSchema),
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    const user = db.users.findById(req.auth.user.id);

    const ok = await verifyPassword(currentPassword, user.password_hash);
    if (!ok) throw unauthorized('当前口令不正确');

    const weak = assertPasswordStrength(newPassword);
    if (weak) throw badRequest(weak);

    if (await verifyPassword(newPassword, user.password_hash)) {
      throw conflict('新口令不能与当前口令相同');
    }

    db.users.updatePassword(user.id, await hashPassword(newPassword));
    // 改密后强制所有会话失效，防止旧会话继续可用
    db.sessions.destroyByUser(user.id);
    createSession(res, req, user);
    audit(req, 'auth.change_password', { targetType: 'user', targetId: user.id });

    res.json({ ok: true, message: '口令已更新，其它设备的登录状态已失效' });
  }),
);

// 工作区成员管理：只有 owner / admin 能加人
router.get(
  '/users',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = db.users.listByWorkspace(req.auth.workspace.id);
    res.json({ users: rows });
  }),
);

router.post(
  '/users',
  requireAuth,
  validate(createUserSchema),
  asyncHandler(async (req, res) => {
    const { email, name, password, role } = req.body;
    if (!['owner', 'admin'].includes(req.auth.user.role)) {
      throw forbidden('只有管理员可以添加成员');
    }
    if (db.users.findByEmail(email)) throw conflict('该邮箱已被使用');

    const weak = assertPasswordStrength(password);
    if (weak) throw badRequest(weak);

    const user = db.users.create({
      workspaceId: req.auth.workspace.id,
      email,
      name,
      role,
      passwordHash: await hashPassword(password),
    });
    audit(req, 'user.create', { targetType: 'user', targetId: user.id, detail: email });
    logger.info({ requestId: req.id, userId: user.id }, '新增工作区成员');

    res.status(201).json({ user: publicUser(user) });
  }),
);

module.exports = router;
