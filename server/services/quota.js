'use strict';

// 配额与用量：按工作区 / 按用户 / 全平台三层计量，且全部落库。
// demo 把计数放内存，进程重启即清零——这在产品里等于没有限制。

const crypto = require('crypto');
const config = require('../config');
const db = require('../db');
const { tooMany, unavailable } = require('../lib/errors');
const ai = require('./ai');

function startOfTodayIso() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

function checkAndReserve({ workspaceId, userId }) {
  const quota = config.quota;
  const sinceToday = startOfTodayIso();
  const counts = db.usage.countSince({ workspaceId, userId, sinceIso: sinceToday });

  if (quota.globalDaily > 0 && counts.global >= quota.globalDaily) {
    throw tooMany('平台今日 AI 调用总额度已用完，请明日再试', { scope: 'global', limit: quota.globalDaily });
  }
  if (quota.dailyPerWorkspace > 0 && counts.workspace >= quota.dailyPerWorkspace) {
    throw tooMany('本工作区今日 AI 额度已用完', {
      scope: 'workspace',
      limit: quota.dailyPerWorkspace,
      used: counts.workspace,
    });
  }
  if (quota.dailyPerUser > 0 && counts.user >= quota.dailyPerUser) {
    throw tooMany('你今日的 AI 调用次数已达上限', {
      scope: 'user',
      limit: quota.dailyPerUser,
      used: counts.user,
    });
  }

  // 短窗口限速：防连点，与日额度互补
  const sinceWindow = new Date(Date.now() - quota.windowMs).toISOString();
  const windowCounts = db.usage.countSince({ workspaceId, userId, sinceIso: sinceWindow });
  if (quota.windowMax > 0 && windowCounts.user >= quota.windowMax) {
    throw tooMany('操作过于频繁，请稍后再试', {
      scope: 'window',
      limit: quota.windowMax,
      windowMinutes: Math.round(quota.windowMs / 60000),
    });
  }
}

function assertAiConfigured() {
  if (!ai.isConfigured()) {
    throw unavailable('AI 服务未配置，请联系管理员设置 DEEPSEEK_API_KEY');
  }
}

// 包装一次 AI 调用：配额门禁 -> 执行 -> 计量落库（成功失败都记）
async function withUsage({ workspaceId, userId, kind, requestId }, fn) {
  assertAiConfigured();
  checkAndReserve({ workspaceId, userId });

  let result;
  try {
    result = await fn();
  } catch (err) {
    db.usage.record({
      workspaceId,
      userId,
      kind,
      ok: false,
      promptChars: 0,
      durationMs: 0,
      errorCode: err.code || 'AI_ERROR',
    });
    throw err;
  }

  db.usage.record({
    workspaceId,
    userId,
    kind,
    ok: true,
    promptChars: result?.promptChars || 0,
    durationMs: result?.durationMs || 0,
  });
  return result;
}

// 幂等：同一批数据重复提交（用户连点、前端重试）只落一次。
// 注意 batch 内每一行都要有各自的键，否则行与行之间会互相判重、只写进第一条。
//
// 这里踩过一次坑：早期实现直接对整串 slice(0,120)。当调用方传入接近上限的幂等键时，
// 截断会把尾部的行号判别式剪掉，同一批所有行变成同一个键，唯一索引 ON CONFLICT 会把
// 第 2 行之后全部静默丢掉——表现为「批量导入只进去一条」，而且没有任何报错。
// 现在：键不超长就保持原样（兼容已有数据），超长才对显式键取哈希并把判别式留在尾部。
const MAX_DEDUPE_KEY_LEN = 120;

function hashExplicitKey(scope, explicitKey) {
  const body = crypto.createHash('sha256').update(String(explicitKey)).digest('hex').slice(0, 40);
  return `idem:${scope}:${body}`;
}

function buildIdempotencyKey(scope, explicitKey, discriminator) {
  if (!explicitKey) return null;
  const suffix = discriminator === undefined || discriminator === null ? '' : `:${discriminator}`;
  const plain = `idem:${scope}:${explicitKey}${suffix}`;
  if (plain.length <= MAX_DEDUPE_KEY_LEN) return plain;
  return `${hashExplicitKey(scope, explicitKey)}${suffix}`;
}

// 用前缀匹配判断「这一批是否已经提交过」。必须和 buildIdempotencyKey 用同一套编码。
function idempotencyPrefix(scope, explicitKey) {
  const plain = `idem:${scope}:${explicitKey}:`;
  // 留 1 个字符余量给判别式，避免边界上误判格式
  if (plain.length + 1 <= MAX_DEDUPE_KEY_LEN) return `${plain}%`;
  return `${hashExplicitKey(scope, explicitKey)}:%`;
}

// 业务去重键：候选人 + 岗位 + 阶段 + 原始片段，避免同一件事被反复导入
function buildRecordDedupeKey(record) {
  const normalize = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
  const basis = [
    normalize(record.candidate_name),
    normalize(record.position),
    normalize(record.stage),
    normalize(record.raw_text || record.next_action || record.notes),
  ].join('|');
  if (!basis.replace(/\|/g, '')) return null;
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 32);
}

function buildResumeDedupeKey(resume) {
  const normalize = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
  const basis = [normalize(resume.name), normalize(resume.phone), normalize(resume.email), normalize(resume.school)].join('|');
  if (basis.replace(/\|/g, '').length < 2) return null;
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 32);
}

module.exports = {
  checkAndReserve,
  assertAiConfigured,
  withUsage,
  buildIdempotencyKey,
  idempotencyPrefix,
  buildRecordDedupeKey,
  buildResumeDedupeKey,
  startOfTodayIso,
};
