/**
 * PhonePe Payment Gateway (Standard Checkout V2) configuration.
 *
 * Base URLs are the official vendor hosts for the two environments. They are
 * selected by PHONEPE_ENV and can each be overridden by an explicit env var so
 * no URL is ever hardcoded in callers and no credential has a default.
 *
 * Required for API calls:
 *   PHONEPE_ENV                sandbox | production (default: sandbox)
 *   PHONEPE_CLIENT_ID
 *   PHONEPE_CLIENT_SECRET
 *   PHONEPE_CLIENT_VERSION     value issued with the dashboard credentials (default: 1)
 *   PHONEPE_REDIRECT_BASE_URL  fixed https URL of the shop return page
 *
 * Optional:
 *   PHONEPE_MERCHANT_ID        used to validate webhook payloads when present
 *   PHONEPE_API_BASE_URL       override of the selected API base URL
 *   PHONEPE_TOKEN_URL          override of the selected OAuth token URL
 *   PHONEPE_TIMEOUT_MS         default 10000
 *   PHONEPE_MAX_RETRIES        transient retries for idempotent calls, default 2
 *   PHONEPE_TOKEN_EXPIRY_BUFFER_SECONDS default 180
 *   PHONEPE_WEBHOOK_AUTH_MODE  basic_sha256 (default) | hmac_sha256 (disabled until confirmed)
 *   PHONEPE_WEBHOOK_USER
 *   PHONEPE_WEBHOOK_PASSWORD
 */

const { PhonePeError, CODES } = require('./errors');

const VENDOR_BASE_URLS = Object.freeze({
  sandbox: {
    apiBaseUrl: 'https://api-preprod.phonepe.com/apis/pg-sandbox',
    tokenUrl: 'https://api-preprod.phonepe.com/apis/pg-sandbox/v1/oauth/token',
    allowedRedirectHosts: ['api-preprod.phonepe.com']
  },
  production: {
    apiBaseUrl: 'https://api.phonepe.com/apis/pg',
    tokenUrl: 'https://api.phonepe.com/apis/identity-manager/v1/oauth/token',
    allowedRedirectHosts: ['api.phonepe.com']
  }
});

function toInt(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

/**
 * Load configuration from an env object. Does not throw for missing secrets:
 * callers use `assertPhonePeConfig` lazily so the gateway can still start.
 */
function loadPhonePeConfig(env = process.env) {
  const environment = String(env.PHONEPE_ENV || 'sandbox').toLowerCase() === 'production'
    ? 'production'
    : 'sandbox';
  const vendor = VENDOR_BASE_URLS[environment];

  const webhookAuthMode = String(env.PHONEPE_WEBHOOK_AUTH_MODE || 'basic_sha256').toLowerCase();
  const redirectBaseUrl = (env.PHONEPE_REDIRECT_BASE_URL || '').trim();

  return {
    enabled: env.PHONEPE_ENABLED !== 'false',
    environment,
    apiBaseUrl: (env.PHONEPE_API_BASE_URL || vendor.apiBaseUrl).replace(/\/+$/, ''),
    tokenUrl: env.PHONEPE_TOKEN_URL || vendor.tokenUrl,
    allowedRedirectHosts: vendor.allowedRedirectHosts,
    clientId: env.PHONEPE_CLIENT_ID || '',
    clientSecret: env.PHONEPE_CLIENT_SECRET || '',
    clientVersion: String(env.PHONEPE_CLIENT_VERSION || '1'),
    merchantId: env.PHONEPE_MERCHANT_ID || '',
    redirectBaseUrl,
    timeoutMs: toInt(env.PHONEPE_TIMEOUT_MS, 10000, { min: 1000, max: 60000 }),
    maxRetries: toInt(env.PHONEPE_MAX_RETRIES, 2, { min: 0, max: 5 }),
    retryBaseDelayMs: toInt(env.PHONEPE_RETRY_BASE_DELAY_MS, 250, { min: 0, max: 10000 }),
    tokenExpiryBufferSeconds: toInt(env.PHONEPE_TOKEN_EXPIRY_BUFFER_SECONDS, 180, { min: 0, max: 3600 }),
    minExpireAfterSeconds: 300,
    maxExpireAfterSeconds: 3600,
    defaultExpireAfterSeconds: toInt(env.PHONEPE_EXPIRE_AFTER_SECONDS, 900, { min: 300, max: 3600 }),
    webhook: {
      authMode: webhookAuthMode,
      user: env.PHONEPE_WEBHOOK_USER || '',
      password: env.PHONEPE_WEBHOOK_PASSWORD || '',
      // HMAC stays off until PhonePe confirms the exact checksum formula.
      hmacEnabled: env.PHONEPE_HMAC_ENABLED === 'true'
    },
    reconciliation: {
      enabled: env.PHONEPE_RECONCILE_ENABLED !== 'false',
      intervalMs: toInt(env.PHONEPE_RECONCILE_INTERVAL_MS, 120000, { min: 10000, max: 3600000 }),
      staleAfterMs: toInt(env.PHONEPE_RECONCILE_STALE_MS, 60000, { min: 5000, max: 3600000 }),
      expiryGraceMs: toInt(env.PHONEPE_RECONCILE_EXPIRY_GRACE_MS, 60000, { min: 0, max: 3600000 }),
      batchSize: toInt(env.PHONEPE_RECONCILE_BATCH_SIZE, 50, { min: 1, max: 500 })
    }
  };
}

/** Throw a clean 503 when server-side PhonePe secrets are missing. */
function assertPhonePeConfig(config) {
  if (!config || config.enabled === false) {
    throw new PhonePeError(CODES.NOT_CONFIGURED, 'PhonePe payments are disabled', { httpStatus: 503 });
  }
  const missing = [];
  if (!config.clientId) missing.push('PHONEPE_CLIENT_ID');
  if (!config.clientSecret) missing.push('PHONEPE_CLIENT_SECRET');
  if (missing.length > 0) {
    throw new PhonePeError(
      CODES.NOT_CONFIGURED,
      `PhonePe is not configured. Missing: ${missing.join(', ')}`,
      { httpStatus: 503, details: { missing } }
    );
  }
  return config;
}

/** Validate the return URL config before creating a payment. */
function assertRedirectConfig(config) {
  if (!config.redirectBaseUrl) {
    throw new PhonePeError(
      CODES.NOT_CONFIGURED,
      'PhonePe is not configured. Missing: PHONEPE_REDIRECT_BASE_URL',
      { httpStatus: 503, details: { missing: ['PHONEPE_REDIRECT_BASE_URL'] } }
    );
  }
  let parsed;
  try {
    parsed = new URL(config.redirectBaseUrl);
  } catch (error) {
    throw new PhonePeError(CODES.NOT_CONFIGURED, 'PHONEPE_REDIRECT_BASE_URL is not a valid URL', {
      httpStatus: 503
    });
  }
  const isLocalHttp = parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(config.environment !== 'production' && isLocalHttp)) {
    throw new PhonePeError(CODES.NOT_CONFIGURED, 'PHONEPE_REDIRECT_BASE_URL must use https', {
      httpStatus: 503
    });
  }
  return parsed;
}

/**
 * Build a safe return URL. The base comes only from server config; callers
 * may append a merchantOrderId query value which is validated by the caller.
 */
function buildRedirectUrl(config, merchantOrderId) {
  const base = assertRedirectConfig(config);
  const url = new URL(base.toString());
  url.searchParams.set('merchantOrderId', merchantOrderId);
  return url.toString();
}

/** Only allow redirect URLs that point at the configured PhonePe host. */
function isAllowedPhonePeRedirect(config, redirectUrl) {
  let parsed;
  try {
    parsed = new URL(redirectUrl);
  } catch (error) {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    config.allowedRedirectHosts.includes(parsed.hostname.toLowerCase()) &&
    (!config.redirectBaseUrl || true)
  );
}

module.exports = {
  VENDOR_BASE_URLS,
  loadPhonePeConfig,
  assertPhonePeConfig,
  assertRedirectConfig,
  buildRedirectUrl,
  isAllowedPhonePeRedirect
};
