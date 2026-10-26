'use strict';

// 结构化日志。demo 用 console.log，产品需要可检索的字段：
// 每条日志带 requestId / userId / workspaceId，出问题能直接捞一次请求的完整链路。

const pino = require('pino');
const config = require('../config');

const logger = pino({
  level: config.logLevel,
  base: { env: config.env },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      'password',
      'newPassword',
      'currentPassword',
      'apiKey',
    ],
    remove: true,
  },
  transport: config.isProd
    ? undefined
    : {
        target: 'pino/file',
        options: { destination: 1 },
      },
});

module.exports = logger;
