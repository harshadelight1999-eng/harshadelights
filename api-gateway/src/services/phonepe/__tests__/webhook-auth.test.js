const { verifyWebhook, sha256Hex } = require('../webhook-auth');
const { testConfig, WEBHOOK_USER, WEBHOOK_PASSWORD } = require('./helpers');

describe('PhonePe webhook authentication (fail closed)', () => {
  test('accepts the documented Basic/SHA256 Authorization value', () => {
    const config = testConfig();
    const expected = sha256Hex(`${WEBHOOK_USER}:${WEBHOOK_PASSWORD}`);
    const result = verifyWebhook({
      headers: { Authorization: expected },
      rawBody: Buffer.from('{"event":"checkout.order.completed"}'),
      config
    });
    expect(result).toEqual({ verified: true, mode: 'basic_sha256' });
  });

  test('rejects a wrong, missing or malformed Authorization value', () => {
    const config = testConfig();
    const rawBody = Buffer.from('{}');
    expect(() => verifyWebhook({ headers: { authorization: 'deadbeef' }, rawBody, config })).toThrow(
      /Webhook signature is invalid/
    );
    expect(() => verifyWebhook({ headers: {}, rawBody, config })).toThrow(/Authorization header is missing/);
    expect(() => verifyWebhook({ headers: { authorization: '' }, rawBody, config })).toThrow(/missing/);
    try {
      verifyWebhook({ headers: { authorization: 'x' }, rawBody, config });
    } catch (error) {
      expect(error.code).toBe('PHONEPE_WEBHOOK_AUTH_FAILED');
      expect(error.httpStatus).toBe(401);
    }
  });

  test('fails closed when webhook secrets are unset', () => {
    const config = testConfig({ PHONEPE_WEBHOOK_USER: '', PHONEPE_WEBHOOK_PASSWORD: '' });
    expect(() =>
      verifyWebhook({
        headers: { authorization: sha256Hex(':') },
        rawBody: Buffer.from('{}'),
        config
      })
    ).toThrow(/Webhook authentication is not configured/);
    try {
      verifyWebhook({ headers: { authorization: 'anything' }, rawBody: Buffer.from('{}'), config });
    } catch (error) {
      expect(error.code).toBe('PHONEPE_WEBHOOK_AUTH_NOT_CONFIGURED');
      expect(error.httpStatus).toBe(503);
    }
  });

  test('HMAC mode stays disabled until PhonePe confirms the formula (no guessed verification)', () => {
    const config = testConfig({ PHONEPE_WEBHOOK_AUTH_MODE: 'hmac_sha256', PHONEPE_HMAC_ENABLED: 'true' });
    try {
      verifyWebhook({
        headers: {
          authorization: 'irrelevant',
          'x-phonepe-checksum-key-id': 'key-1',
          'phonepe-checksum-signature': 'some-signature'
        },
        rawBody: Buffer.from('{}'),
        config
      });
      throw new Error('should not verify');
    } catch (error) {
      expect(error.code).toBe('PHONEPE_WEBHOOK_HMAC_NOT_CONFIRMED');
      expect(error.httpStatus).toBe(401);
    }
  });

  test('unknown auth mode fails closed', () => {
    const config = testConfig({ PHONEPE_WEBHOOK_AUTH_MODE: 'none' });
    expect(() => verifyWebhook({ headers: { authorization: 'x' }, rawBody: Buffer.from('{}'), config })).toThrow(
      /Unsupported PhonePe webhook auth mode/
    );
  });

  test('rejects when the raw body is unavailable', () => {
    const config = testConfig();
    expect(() => verifyWebhook({ headers: { authorization: sha256Hex('a:b') }, rawBody: undefined, config })).toThrow(
      /raw body is unavailable/
    );
  });
});
