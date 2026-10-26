'use strict';

const crypto = require('crypto');
const { AppError } = require('./errors');
const db = require('../db');
const { hashToken } = require('./password');
const config = require('../config');

// 会话认证：Cookie 里只放随机 token，服务端存 token 的 sha256。
// 这样即使数据库泄露，也无法直接拿存储值冒充登录态。

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function getClientIp(req) {
  // 只有显式信任代理时才采用 X-Forwarded-For，否则可以被人伪造绕限流
  if (config.trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function setSessionCookie(res, token, expiresAt) {
  const attrs = [
    `${config.session.cookieName}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ];
  if (config.isProd) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(res) {
  const attrs = [`${config.session.cookieName}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (config.isProd) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

function createSession(res, req, user) {
  const token = crypto.randomBytes(32).toString('base64url');
  const id = hashToken(token);
  const expiresAt = new Date(Date.now() + config.session.ttlMs).toISOString();
  db.sessions.create({
    id,
    userId: user.id,
    expiresAt,
    ip: getClientIp(req),
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
  });
  setSessionCookie(res, token, expiresAt);
  return { token, expiresAt };
}

function destroySession(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[config.session.cookieName];
  if (token) db.sessions.destroy(hashToken(token));
  clearSessionCookie(res);
}

// 挂载到每个请求：把当前用户和工作区放到 req.auth，未登录时为 null
function attachAuth(req, res, next) {
  req.auth = null;
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[config.session.cookieName];
  if (!token) return next();

  const session = db.sessions.findValid(hashToken(token));
  if (!session) {
    clearSessionCookie(res);
    return next();
  }
  const user = db.users.findById(session.user_id);
  if (!user || user.status !== 'active') {
    clearSessionCookie(res);
    return next();
  }
  const workspace = db.workspaces.findById(user.workspace_id);
  if (!workspace) {
    clearSessionCookie(res);
    return next();
  }

  req.auth = {
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    },
    workspace: { id: workspace.id, name: workspace.name },
    sessionId: session.id,
  };
  next();
}

function requireAuth(req, res, next) {
  if (!req.auth) return next(new AppError('请先登录', { status: 401, code: 'UNAUTHORIZED', expose: true }));
  next();
}

// 角色门槛：写操作要求 admin 或 owner
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.auth) return next(new AppError('请先登录', { status: 401, code: 'UNAUTHORIZED', expose: true }));
    if (!roles.includes(req.auth.user.role)) {
      return next(new AppError('没有权限执行该操作', { status: 403, code: 'FORBIDDEN', expose: true }));
    }
    next();
  };
}

// 敏感操作二次校验口令：即便会话被劫持，删除类操作也无法直接生效
async function requirePassword(req, password) {
  const { verifyPassword } = require('./password');
  const user = db.users.findById(req.auth.user.id);
  if (!user) return false;
  return verifyPassword(password, user.password_hash);
}

module.exports = {
  parseCookies,
  getClientIp,
  createSession,
  destroySession,
  attachAuth,
  requireAuth,
  requireRole,
  requirePassword,
};
