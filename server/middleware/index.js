'use strict';

// 中间件集合：请求上下文、入参校验、错误收敛、通配限流、异步包装。
// 目标是让路由层只写业务，不再重复 try/catch 和字段判空。

const crypto = require('crypto');
const { AppError, badRequest } = require('../lib/errors');
const { formatIssues } = require('../schemas');
const logger = require('../lib/logger');
const db = require('../db');

// Express 4 不会捕获 async handler 抛出的异常，统一包一层
function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function requestContext(req, res, next) {
  const incoming = req.headers['x-request-id'];
  req.id = typeof incoming === 'string' && incoming.length <= 100 ? incoming : crypto.randomUUID();
  res.setHeader('X-Request-Id', req.id);
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
    logger[level]({
      requestId: req.id,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Math.round(ms),
      userId: req.auth?.user?.id,
      workspaceId: req.auth?.workspace?.id,
    });
  });
  next();
}

// 校验中间件的入参位置：body / query / params
function validate(schema, source = 'body') {
  return (req, res, next) => {
    const parsed = schema.safeParse(req[source]);
    if (!parsed.success) {
      return next(badRequest('请求参数不合法', formatIssues(parsed.error)));
    }
    if (source === 'query') {
      // Express 5 的 req.query 是 getter，不能直接赋值，挂到独立字段上
      req.validatedQuery = parsed.data;
    } else {
      req[source] = parsed.data;
    }
    next();
  };
}

// 简易内存滑动窗口限流，用于登录等低成本高频接口的防爆破
function slidingWindowLimiter({ windowMs, max, keyFn, message }) {
  const hits = new Map();
  let lastSweep = Date.now();

  return (req, res, next) => {
    const now = Date.now();
    if (now - lastSweep > windowMs) {
      for (const [k, arr] of hits) {
        const kept = arr.filter((t) => t > now - windowMs);
        if (kept.length) hits.set(k, kept);
        else hits.delete(k);
      }
      lastSweep = now;
    }

    const key = keyFn(req);
    const recent = (hits.get(key) || []).filter((t) => t > now - windowMs);
    if (recent.length >= max) {
      const retryAfterMs = recent[0] + windowMs - now;
      res.setHeader('Retry-After', Math.ceil(retryAfterMs / 1000));
      return next(
        new AppError(message || '请求过于频繁，请稍后再试', {
          status: 429,
          code: 'RATE_LIMITED',
          details: { retryAfterSeconds: Math.ceil(retryAfterMs / 1000) },
          expose: true,
        }),
      );
    }
    recent.push(now);
    hits.set(key, recent);
    next();
  };
}

// 404 兜底：区分 API 与静态资源
function notFoundHandler(req, res, next) {
  if (req.path.startsWith('/api/')) {
    return next(new AppError('接口不存在', { status: 404, code: 'NOT_FOUND', expose: true }));
  }
  return res.status(404).sendFile(require('path').join(__dirname, '..', '..', 'public', '404.html'));
}

// 统一错误出口：已知错误按约定返回，未知错误一律 500 且不泄露堆栈
function errorHandler(err, req, res, _next) {
  const isApp = err instanceof AppError;
  const status = isApp ? err.status : 500;
  const code = isApp ? err.code : 'INTERNAL_ERROR';
  const message = isApp && err.expose ? err.message : '服务器内部错误，请稍后重试';
  const details = isApp && err.expose ? err.details || null : null;

  if (status >= 500) {
    logger.error({
      requestId: req.id,
      err: { message: err.message, stack: err.stack, code: err.code },
      path: req.path,
      method: req.method,
    });
  }

  if (res.headersSent) return;
  res.status(status).json({ error: { code, message, details, requestId: req.id } });
}

// 写审计日志的辅助函数（失败不阻断业务）
function audit(req, action, { targetType, targetId, detail } = {}) {
  try {
    db.audit.log({
      workspaceId: req.auth?.workspace?.id,
      userId: req.auth?.user?.id,
      action,
      targetType,
      targetId,
      detail,
      ip: req.ip,
    });
  } catch (e) {
    logger.warn({ requestId: req.id, err: e.message }, '写入审计日志失败');
  }
}

module.exports = {
  asyncHandler,
  requestContext,
  validate,
  slidingWindowLimiter,
  notFoundHandler,
  errorHandler,
  audit,
};
