'use strict';

// 口令哈希用 Node 内置 scrypt，不引入 bcrypt 这类原生编译依赖，
// 避免在 CI / 不同 Node 版本 / 无编译工具链的机器上安装失败。
// 存储格式：scrypt$N$r$p$saltB64$hashB64

const crypto = require('crypto');

const PARAMS = { N: 16384, r: 8, p: 1, keylen: 64 };

function scryptAsync(password, salt, params) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      params.keylen,
      { N: params.N, r: params.r, p: params.p, maxmem: 128 * params.N * params.r * 2 },
      (err, derived) => (err ? reject(err) : resolve(derived)),
    );
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(password, salt, PARAMS);
  return [
    'scrypt',
    PARAMS.N,
    PARAMS.r,
    PARAMS.p,
    salt.toString('base64'),
    derived.toString('base64'),
  ].join('$');
}

async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

  const params = {
    N: Number.parseInt(parts[1], 10),
    r: Number.parseInt(parts[2], 10),
    p: Number.parseInt(parts[3], 10),
    keylen: Buffer.from(parts[5], 'base64').length,
  };
  if (!Number.isFinite(params.N) || !Number.isFinite(params.r) || !Number.isFinite(params.p)) {
    return false;
  }

  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  try {
    const actual = await scryptAsync(password, salt, params);
    if (actual.length !== expected.length) return false;
    // 固定时间比较，避免通过响应时间推断口令
    return crypto.timingSafeEqual(actual, expected);
  } catch (_) {
    return false;
  }
}

// 口令强度策略：产品要求可配置，这里给出明确下限而不是空校验
function assertPasswordStrength(password) {
  if (typeof password !== 'string' || password.length < 8) {
    return '口令至少 8 位';
  }
  if (password.length > 200) return '口令过长';
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  if (classes < 2) return '口令需包含字母、数字、符号中的至少两类';
  return null;
}

function newSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

module.exports = {
  hashPassword,
  verifyPassword,
  assertPasswordStrength,
  newSessionToken,
  hashToken,
};
