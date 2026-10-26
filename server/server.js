'use strict';

// 进程入口：先做启动校验（配置 + 数据库 + 初始管理员），全部通过才开始监听。
// demo 的顺序是「先 listen，再想办法」，产品反过来。

const logger = require('./lib/logger');

async function main() {
  let config;
  try {
    config = require('./config');
  } catch (err) {
    // 配置缺失属于部署问题，此时 logger 都还未成形，只能直接打印
    console.error(`[启动失败] ${err.message}`);
    process.exit(1);
  }

  const db = require('./db');
  const { bootstrap } = require('./bootstrap');
  const { start } = require('./app');

  try {
    db.init();
    logger.info({ dbFile: config.db.file }, '数据库已就绪');

    // 过期会话要在启动时清一次：否则表只增不减，越跑越大
    const purged = db.sessions.purgeExpired();
    if (purged > 0) logger.info({ purged }, '已清理过期会话');

    const result = await bootstrap();
    if (result.created) {
      logger.info({ email: result.user.email }, '首次部署：已创建管理员账号，请尽快修改初始口令');
    }

    start();
  } catch (err) {
    logger.fatal({ err: err.message, stack: err.stack }, '启动失败');
    process.exit(1);
  }
}

main();
