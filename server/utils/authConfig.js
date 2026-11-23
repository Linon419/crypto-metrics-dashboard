const DEFAULT_JWT_SECRET = 'local-one-click-dashboard-secret-change-me-2026';
const DEFAULT_JWT_EXPIRES_IN = '90d';
const RENEWED_TOKEN_HEADER = 'X-Renewed-Token';

function getJwtSecret() {
  return process.env.JWT_SECRET || DEFAULT_JWT_SECRET;
}

function getJwtExpiresIn() {
  const configured = typeof process.env.JWT_EXPIRES_IN === 'string'
    ? process.env.JWT_EXPIRES_IN.trim()
    : '';
  return configured || DEFAULT_JWT_EXPIRES_IN;
}

module.exports = {
  DEFAULT_JWT_EXPIRES_IN,
  DEFAULT_JWT_SECRET,
  RENEWED_TOKEN_HEADER,
  getJwtExpiresIn,
  getJwtSecret,
};
