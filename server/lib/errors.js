'use strict';

// 结构化错误。真实产品的错误处理要求：内部细节只进日志，对外只暴露稳定的错误码和安全的文案。

class AppError extends Error {
  constructor(message, { status = 500, code = 'INTERNAL_ERROR', details = null, expose = false } = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
    // expose 决定这条 message 是否可以直接返回给客户端
    this.expose = expose;
  }
}

const badRequest = (message, details) =>
  new AppError(message, { status: 400, code: 'BAD_REQUEST', details, expose: true });

const unauthorized = (message = '请先登录') =>
  new AppError(message, { status: 401, code: 'UNAUTHORIZED', expose: true });

const forbidden = (message = '没有权限执行该操作') =>
  new AppError(message, { status: 403, code: 'FORBIDDEN', expose: true });

const notFound = (message = '资源不存在') =>
  new AppError(message, { status: 404, code: 'NOT_FOUND', expose: true });

const conflict = (message, details) =>
  new AppError(message, { status: 409, code: 'CONFLICT', details, expose: true });

const tooMany = (message, details) =>
  new AppError(message, { status: 429, code: 'RATE_LIMITED', details, expose: true });

const unavailable = (message, details) =>
  new AppError(message, { status: 503, code: 'DEPENDENCY_UNAVAILABLE', details, expose: true });

module.exports = {
  AppError,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  conflict,
  tooMany,
  unavailable,
};
