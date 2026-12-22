const { loadPhonePeConfig } = require('../config');
const { sha256Hex } = require('../webhook-auth');

const WEBHOOK_USER = 'phonepe-webhook-user';
const WEBHOOK_PASSWORD = 'test-webhook-password';
const WEBHOOK_AUTH = sha256Hex(`${WEBHOOK_USER}:${WEBHOOK_PASSWORD}`);
const REDIRECT_BASE = 'https://shop.harshadelights.com/checkout/phonepe/return';
const MERCHANT_ID = 'MERCHHDTEST';

function testEnv(overrides = {}) {
  return {
    PHONEPE_ENV: 'sandbox',
    PHONEPE_CLIENT_ID: 'test-client-id',
    PHONEPE_CLIENT_SECRET: 'test-client-secret',
    PHONEPE_CLIENT_VERSION: '1',
    PHONEPE_MERCHANT_ID: MERCHANT_ID,
    PHONEPE_REDIRECT_BASE_URL: REDIRECT_BASE,
    PHONEPE_WEBHOOK_AUTH_MODE: 'basic_sha256',
    PHONEPE_WEBHOOK_USER: WEBHOOK_USER,
    PHONEPE_WEBHOOK_PASSWORD: WEBHOOK_PASSWORD,
    PHONEPE_MAX_RETRIES: '2',
    PHONEPE_RETRY_BASE_DELAY_MS: '0',
    ...overrides
  };
}

function testConfig(overrides = {}) {
  return loadPhonePeConfig(testEnv(overrides));
}

function fakeResponse(status, body) {
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => (text ? JSON.parse(text) : null)
  };
}

function webhookRequest(event, payload, { auth = WEBHOOK_AUTH } = {}) {
  const raw = JSON.stringify({ event, payload });
  return {
    headers: auth === null ? {} : { authorization: auth },
    rawBody: Buffer.from(raw, 'utf8'),
    raw
  };
}

const ITEMS = [{ productId: 'prod-1', variantId: 'var-1', quantity: 2 }];

module.exports = {
  WEBHOOK_USER,
  WEBHOOK_PASSWORD,
  WEBHOOK_AUTH,
  REDIRECT_BASE,
  MERCHANT_ID,
  ITEMS,
  testEnv,
  testConfig,
  fakeResponse,
  webhookRequest
};
