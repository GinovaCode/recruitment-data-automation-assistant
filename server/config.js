'use strict';

// 统一配置入口。真实产品的第一条纪律：配置在启动时一次性校验，缺失就拒绝启动，
// 而不是等到某个请求进来才在运行时抛错（demo 的做法是 console.warn 后继续跑）。

require('dotenv').config();

const path = require('path');

const env = process.env.NODE_ENV || 'development';
const isProd = env === 'production';

// 项目根目录：相对路径一律以它为基准，而不是进程的当前工作目录。
// 否则 `cd / && node /app/server/server.js` 会把数据库写到 /data 下。
const projectRoot = path.join(__dirname, '..');

function resolveFromRoot(value) {
  const v = (value || '').trim();
  if (!v) return '';
  if (v === ':memory:') return v;
  return path.isAbsolute(v) ? v : path.resolve(projectRoot, v);
}

function required(name, { devFallback = '' } = {}) {
  const value = process.env[name];
  if (value && value.trim()) return value.trim();
  if (!isProd && devFallback) return devFallback;
  const err = new Error(`缺少必需的环境变量 ${name}`);
  err.code = 'CONFIG_MISSING';
  throw err;
}

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) {
    const err = new Error(`环境变量 ${name} 必须是整数，当前值：${raw}`);
    err.code = 'CONFIG_INVALID';
    throw err;
  }
  return n;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

const config = {
  env,
  isProd,
  port: int('PORT', 3000),
  trustProxy: bool('TRUST_PROXY', isProd),

  // 会话密钥：生产环境必须显式提供，开发环境允许回退但会打印警告
  sessionSecret: required('SESSION_SECRET', {
    devFallback: 'dev-only-insecure-secret-change-me',
  }),

  // 首次启动的初始管理员（仅当用户表为空时生效）
  bootstrap: {
    email: (process.env.BOOTSTRAP_ADMIN_EMAIL || 'admin@example.com').trim().toLowerCase(),
    password: process.env.BOOTSTRAP_ADMIN_PASSWORD || '',
    name: process.env.BOOTSTRAP_ADMIN_NAME || '系统管理员',
    workspaceName: process.env.BOOTSTRAP_WORKSPACE_NAME || '默认工作区',
  },

  db: {
    // 默认落在项目根的 data/app.db；相对路径按项目根解析，不受启动目录影响
    file: resolveFromRoot(process.env.DB_FILE) || path.join(projectRoot, 'data', 'app.db'),
  },

  session: {
    cookieName: 'rc_session',
    ttlMs: int('SESSION_TTL_HOURS', 24 * 7) * 60 * 60 * 1000,
    // 反代后面拿不到原始 IP，需要显式声明信任层数
  },

  ai: {
    // 平台级 key：所有工作区默认共用，配额在应用层按工作区计量
    apiKey: process.env.DEEPSEEK_API_KEY || '',
    baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
    model: process.env.DEEPSEEK_MODEL || 'deepseek-v4-flash',
    timeoutMs: int('AI_TIMEOUT_MS', 60000),
    maxExtractChars: int('AI_MAX_EXTRACT_CHARS', 8000),
    maxResumeChars: int('AI_MAX_RESUME_CHARS', 12000),
  },

  quota: {
    // 配额是产品级概念：按工作区 + 按天计量，落库而不是存内存
    dailyPerWorkspace: int('QUOTA_DAILY_PER_WORKSPACE', 200),
    dailyPerUser: int('QUOTA_DAILY_PER_USER', 50),
    windowMs: int('QUOTA_WINDOW_MINUTES', 10) * 60 * 1000,
    windowMax: int('QUOTA_WINDOW_MAX', 20),
    globalDaily: int('QUOTA_GLOBAL_DAILY', 2000),
  },

  upload: {
    maxBytes: int('UPLOAD_MAX_MB', 10) * 1024 * 1024,
    maxFiles: int('UPLOAD_MAX_FILES', 10),
  },

  cors: {
    origins: (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  },

  // 备份提示：SQLite 在 WAL 模式下是三个文件，只拷主库会丢最近的事务
  dbSidecars: ['.db-wal', '.db-shm'],

  logLevel: process.env.LOG_LEVEL || (isProd ? 'info' : 'debug'),
};

// 开发环境的安全提醒：不阻断启动，但必须让人看见
config.warnings = [];
if (!process.env.SESSION_SECRET) {
  config.warnings.push('SESSION_SECRET 未设置，正在使用开发专用默认值，请勿用于生产。');
}
if (!config.ai.apiKey) {
  config.warnings.push('DEEPSEEK_API_KEY 未设置，AI 抽取与简历解析接口将返回 503。');
}
if (isProd && !config.bootstrap.password) {
  config.warnings.push('未设置 BOOTSTRAP_ADMIN_PASSWORD，首次部署将无法创建管理员账号。');
}

module.exports = config;
