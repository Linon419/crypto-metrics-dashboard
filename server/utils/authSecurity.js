const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { getJwtExpiresIn, getJwtSecret } = require('./authConfig');

const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_BYTES = 72;
const MAX_USERNAME_LENGTH = 64;
const MAX_EMAIL_LENGTH = 254;
// 长度下限放宽到 6 后，黑名单必须覆盖常见弱口令：
// 初始密码 123456 依赖这份名单触发首登改密流程，删减前先看 checkFirstRun
const COMMON_PASSWORDS = new Set([
  '123456',
  '1234567',
  '12345678',
  '123456789',
  '1234567890',
  '123123',
  '111111',
  '000000',
  '654321',
  '666666',
  '888888',
  'a123456',
  '123456a',
  'qq123456',
  'password',
  'password1',
  'passw0rd',
  'qwerty',
  'qwerty1',
  'qwertyuiop',
  'abc123',
  'abcd1234',
  'admin1',
  'admin123',
  'admin888',
  'letmein',
  'iloveyou',
  'dragon',
  'monkey',
  'sunshine',
  'welcome',
  '5201314',
  'woaini1314',
  '123456789012345',
  'adminadminadmin',
  'passwordpassword',
  'qwertyqwertyqwerty',
]);

function createValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function normalizeUsername(value) {
  if (typeof value !== 'string') {
    throw createValidationError('用户名为必填项');
  }
  const username = value.trim().toLowerCase();
  if (username.length < 3 || username.length > MAX_USERNAME_LENGTH) {
    throw createValidationError(`用户名长度必须为3-${MAX_USERNAME_LENGTH}个字符`);
  }
  if (!/^[\p{L}\p{N}_.-]+$/u.test(username)) {
    throw createValidationError('用户名只能包含文字、数字、点、下划线和连字符');
  }
  return username;
}

function normalizeEmail(value, { required = false } = {}) {
  if (value === undefined || value === null || String(value).trim() === '') {
    if (required) throw createValidationError('邮箱为必填项');
    return null;
  }

  const email = String(value).trim().toLowerCase();
  if (email.length > MAX_EMAIL_LENGTH || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw createValidationError('邮箱格式无效');
  }
  return email;
}

function validatePassword(value) {
  if (typeof value !== 'string') {
    throw createValidationError('密码为必填项');
  }
  if ([...value].length < MIN_PASSWORD_LENGTH) {
    throw createValidationError(`密码长度必须至少为${MIN_PASSWORD_LENGTH}个字符`);
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_PASSWORD_BYTES) {
    throw createValidationError(`密码最多允许${MAX_PASSWORD_BYTES}个UTF-8字节`);
  }
  if (COMMON_PASSWORDS.has(value.toLowerCase())) {
    throw createValidationError('密码过于常见，请使用更长的独立口令');
  }
  return value;
}

function passwordMeetsPolicy(value) {
  try {
    validatePassword(value);
    return true;
  } catch {
    return false;
  }
}

function getPlainUser(user) {
  return typeof user?.get === 'function' ? user.get({ plain: true }) : user;
}

function createAuthVersion(user, jwtSecret = getJwtSecret()) {
  const plain = getPlainUser(user) || {};
  return crypto
    .createHmac('sha256', jwtSecret)
    .update(`${plain.id || ''}\n${plain.password || ''}\n${plain.role || ''}\n${plain.status || ''}`)
    .digest('hex');
}

function authVersionsMatch(tokenVersion, currentVersion) {
  if (typeof tokenVersion !== 'string' || typeof currentVersion !== 'string') return false;
  const tokenBuffer = Buffer.from(tokenVersion);
  const currentBuffer = Buffer.from(currentVersion);
  return tokenBuffer.length === currentBuffer.length
    && crypto.timingSafeEqual(tokenBuffer, currentBuffer);
}

function serializeAuthUser(user) {
  const plain = getPlainUser(user) || {};
  return {
    id: plain.id,
    username: plain.username,
    email: plain.email || null,
    role: plain.role,
    status: plain.status,
    lastLogin: plain.lastLogin || null,
  };
}

const DEFAULT_EXPIRES_SECONDS = 90 * 24 * 60 * 60;

function parseExpiresInSeconds(expiresIn) {
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0) {
    return expiresIn;
  }
  if (typeof expiresIn !== 'string') return DEFAULT_EXPIRES_SECONDS;
  const trimmed = expiresIn.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i);
  if (!match) return DEFAULT_EXPIRES_SECONDS;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers = {
    s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
    m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
    h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
    d: 86400, day: 86400, days: 86400,
    w: 604800, week: 604800, weeks: 604800,
  };
  return Math.max(1, Math.floor(amount * (multipliers[unit] || 86400)));
}

function shouldRenewAuthToken(claims, {
  nowSeconds = Math.floor(Date.now() / 1000),
  expiresIn = getJwtExpiresIn(),
} = {}) {
  if (!claims || typeof claims.exp !== 'number') return false;
  const remainingSeconds = claims.exp - nowSeconds;
  if (remainingSeconds <= 0) return false;
  const totalSeconds = typeof claims.iat === 'number' && claims.exp > claims.iat
    ? (claims.exp - claims.iat)
    : parseExpiresInSeconds(expiresIn);
  return remainingSeconds < totalSeconds / 2;
}

function signAuthToken(user, {
  jwtSecret = getJwtSecret(),
  expiresIn = getJwtExpiresIn(),
  passwordChangeRecommended = false,
} = {}) {
  const safeUser = serializeAuthUser(user);
  return jwt.sign({
    id: safeUser.id,
    username: safeUser.username,
    role: safeUser.role,
    authVersion: createAuthVersion(user, jwtSecret),
    passwordChangeRecommended: passwordChangeRecommended === true,
  }, jwtSecret, { expiresIn });
}

module.exports = {
  MAX_PASSWORD_BYTES,
  MAX_USERNAME_LENGTH,
  MIN_PASSWORD_LENGTH,
  authVersionsMatch,
  createAuthVersion,
  normalizeEmail,
  normalizeUsername,
  parseExpiresInSeconds,
  passwordMeetsPolicy,
  serializeAuthUser,
  shouldRenewAuthToken,
  signAuthToken,
  validatePassword,
};
