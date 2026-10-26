'use strict';

// 应用装配入口。
// 职责边界：这里只负责中间件顺序、路由挂载、错误收敛和优雅退出；
// 业务逻辑全部在 routes / services 里，避免再次长成一个 400 行的 server.js。

const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const config = require('./config');
const logger = require('./lib/logger');
const db = require('./db');
const { attachAuth, requireAuth } = require('./lib/auth');
const {
  requestContext,
  notFoundHandler,
  errorHandler,
} = require('./middleware');

const authRoutes = require('./routes/auth');
const recordRoutes = require('./routes/records');
const resumeRoutes = require('./routes/resumes');
const extractRoutes = require('./routes/extract');
const dashboardRoutes = require('./routes/dashboard');

function createApp() {
  const app = express();

  // 反代后要拿到真实 IP 才能正确限流；层数可配，避免被人伪造 XFF
  app.set('trust proxy', config.trustProxy ? 1 : false);
  app.disable('x-powered-by');

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );

  if (config.cors.origins.length) {
    app.use(
      cors({
        origin: config.cors.origins,
        credentials: true,
      }),
    );
  }

  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: false, limit: '2mb' }));
  app.use(requestContext);
  app.use(attachAuth);

  // 静态资源放行，但 /api 一定要在静态之前挂，避免被 public 下的同名文件截胡
  const publicDir = path.join(__dirname, '..', 'public');
  app.use(express.static(publicDir, { index: false, maxAge: config.isProd ? '1h' : 0 }));

  // 全站兜底限流：防爬防刷，阈值比业务配额宽松
  app.use(
    '/api',
    rateLimit({
      windowMs: 60 * 1000,
      limit: 300,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' } },
    }),
  );

  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', env: config.env, time: new Date().toISOString() });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/records', requireAuth, recordRoutes);
  app.use('/api/resumes', requireAuth, resumeRoutes);
  app.use('/api/extract', requireAuth, extractRoutes);
  app.use('/api/dashboard', requireAuth, dashboardRoutes);

  // 未登录访问受保护页面时，服务端直接 302 到登录页。
  // 只靠前端拿 401 再跳转会有一次白屏闪烁，而且未登录用户会短暂拿到页面骨架。
  app.get('/', (req, res) => {
    if (!req.auth) return res.redirect(302, '/login.html');
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

function start() {
  db.init();
  const app = createApp();
  const server = app.listen(config.port, () => {
    logger.info({ port: config.port, env: config.env }, '招聘数据自动化助手已启动');
    for (const w of config.warnings) logger.warn(w);
  });

  // 优雅退出：先停收新连接，再关数据库，避免写入中途被切断
  const shutdown = async (signal) => {
    logger.info({ signal }, '收到退出信号，开始优雅关闭');
    server.close(async () => {
      try {
        db.close();
      } catch (e) {
        logger.error({ err: e.message }, '关闭数据库失败');
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // 未捕获异常必须留痕，否则进程静默死掉无从排查
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: String(reason) }, '未处理的 Promise 拒绝');
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err: err.message, stack: err.stack }, '未捕获异常，进程即将退出');
    process.exit(1);
  });

  return server;
}

module.exports = { createApp, start };
