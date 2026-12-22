/**
 * PhonePe webhook authentication.
 *
 * Supported mode (default): basic_sha256
 *   Configure a username and password in the PhonePe Business Dashboard.
 *   PhonePe sends `Authorization: <SHA256(username:password)>` (hex).
 *   We compare in constant time. If either secret is unset the request is
 *   rejected (fail closed), never accepted or skipped.
 *
 * Disabled mode: hmac_sha256
 *   The public PhonePe webhook page does not document the exact canonical
 *   string or HMAC algorithm for the x-phonepe-checksum-signature header.
 *   This adapter stays behind PHONEPE_WEBHOOK_AUTH_MODE=hmac_sha256 (and
 *   PHONEPE_HMAC_ENABLED=true) and REFUSES every request until PhonePe confirms
 *   the formula. No formula is guessed here and verification is never skipped.
 */

const crypto = require('crypto');
const { PhonePeError, CODES } = require('./errors');

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getHeader(headers, name) {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return headers[key];
  }
  return undefined;
}

/** Adapter interface: (request) => { verified: true, mode } */
const basicSha256Verifier = {
  mode: 'basic_sha256',
  verify({ headers, config }) {
    const user = config.webhook.user;
    const password = config.webhook.password;
    if (!user || !password) {
      throw new PhonePeError(
        CODES.WEBHOOK_AUTH_NOT_CONFIGURED,
        'Webhook authentication is not configured (PHONEPE_WEBHOOK_USER / PHONEPE_WEBHOOK_PASSWORD missing)',
        { httpStatus: 503 }
      );
    }
    const header = getHeader(headers, 'authorization');
    if (!header || typeof header !== 'string') {
      throw new PhonePeError(CODES.WEBHOOK_AUTH_FAILED, 'Webhook Authorization header is missing', {
        httpStatus: 401
      });
    }
    const expected = sha256Hex(`${user}:${password}`);
    const candidate = header.startsWith('Bearer ') ? header.slice(7).trim() : header.trim();
    if (!safeEqualHex(candidate, expected)) {
      throw new PhonePeError(CODES.WEBHOOK_AUTH_FAILED, 'Webhook signature is invalid', {
        httpStatus: 401
      });
    }
    return { verified: true, mode: this.mode };
  }
};

/**
 * Placeholder HMAC adapter. Kept behind the config flag so the switch can be
 * made once PhonePe shares the exact checksum specification. Until then it
 * fails closed with a clear error.
 */
const hmacSha256Verifier = {
  mode: 'hmac_sha256',
  verify() {
    throw new PhonePeError(
      CODES.WEBHOOK_HMAC_NOT_CONFIRMED,
      'HMAC webhook verification is disabled until PhonePe confirms the checksum formula. Use PHONEPE_WEBHOOK_AUTH_MODE=basic_sha256.',
      { httpStatus: 401 }
    );
  }
};

function getVerifier(config) {
  const mode = (config.webhook && config.webhook.authMode) || 'basic_sha256';
  if (mode === 'basic_sha256') return basicSha256Verifier;
  if (mode === 'hmac_sha256') return hmacSha256Verifier;
  throw new PhonePeError(
    CODES.WEBHOOK_AUTH_NOT_CONFIGURED,
    `Unsupported PhonePe webhook auth mode: ${mode}`,
    { httpStatus: 503 }
  );
}

/**
 * Verify a webhook request. Throws on every failure (fail closed).
 * @param {object} options
 * @param {object} options.headers request headers
 * @param {Buffer|string} options.rawBody exact received body bytes
 * @param {object} options.config PhonePe config
 */
function verifyWebhook({ headers, rawBody, config }) {
  if (rawBody === undefined || rawBody === null) {
    throw new PhonePeError(CODES.WEBHOOK_INVALID_BODY, 'Webhook raw body is unavailable', {
      httpStatus: 400
    });
  }
  const verifier = getVerifier(config);
  return verifier.verify({ headers, config, rawBody });
}

module.exports = {
  verifyWebhook,
  getVerifier,
  basicSha256Verifier,
  hmacSha256Verifier,
  sha256Hex,
  safeEqualHex
};
