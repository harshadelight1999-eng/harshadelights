const { PhonePeClient } = require('../client');
const { PhonePeError } = require('../errors');
const { testConfig, fakeResponse } = require('./helpers');

function buildClient(overrides = {}, fetchImpl = jest.fn(), tokenManager) {
  const config = testConfig(overrides);
  const tokens = tokenManager || {
    getToken: jest.fn(async () => 'token-abc'),
    invalidate: jest.fn()
  };
  const client = new PhonePeClient({ config, fetchImpl, tokenManager: tokens, sleep: async () => {} });
  return { client, config, tokens, fetchImpl };
}

describe('PhonePeClient', () => {
  test('createPayment sends a typed request with amount in paise and O-Bearer auth', async () => {
    const fetchImpl = jest.fn(async () =>
      fakeResponse(200, {
        orderId: 'PPORDER1',
        state: 'PENDING',
        expireAt: 1_800_000_000_000,
        redirectUrl: 'https://api-preprod.phonepe.com/phonepe/pay/PPORDER1'
      })
    );
    const { client } = buildClient({}, fetchImpl);

    const result = await client.createPayment({
      merchantOrderId: 'HD_ORDER_1',
      amount: 25000,
      expireAfter: 900,
      redirectUrl: 'https://shop.harshadelights.com/checkout/phonepe/return?merchantOrderId=HD_ORDER_1',
      metaInfo: { orderId: 'ORD_1' }
    });

    expect(result.orderId).toBe('PPORDER1');
    expect(result.state).toBe('PENDING');
    expect(result.redirectUrl).toBe('https://api-preprod.phonepe.com/phonepe/pay/PPORDER1');

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api-preprod.phonepe.com/apis/pg-sandbox/checkout/v2/pay');
    expect(options.method).toBe('POST');
    expect(options.headers.Authorization).toBe('O-Bearer token-abc');
    const body = JSON.parse(options.body);
    expect(body.merchantOrderId).toBe('HD_ORDER_1');
    expect(body.amount).toBe(25000); // integer paise, not rupees
    expect(Number.isInteger(body.amount)).toBe(true);
    expect(body.expireAfter).toBe(900);
    expect(body.paymentFlow).toEqual({
      type: 'PG_CHECKOUT',
      merchantUrls: { redirectUrl: 'https://shop.harshadelights.com/checkout/phonepe/return?merchantOrderId=HD_ORDER_1' }
    });
    expect(body.metaInfo).toEqual({ orderId: 'ORD_1' });
  });

  test('production environment uses production host', async () => {
    const fetchImpl = jest.fn(async () =>
      fakeResponse(200, { orderId: 'PPORDER2', state: 'PENDING', redirectUrl: 'https://api.phonepe.com/phonepe/pay/PPORDER2' })
    );
    const { client } = buildClient({ PHONEPE_ENV: 'production' }, fetchImpl);
    await client.createPayment({
      merchantOrderId: 'HD_PROD_1',
      amount: 100,
      redirectUrl: 'https://shop.harshadelights.com/return'
    });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.phonepe.com/apis/pg/checkout/v2/pay');
  });

  test('rejects a non-integer or too small amount before any network call', async () => {
    const fetchImpl = jest.fn();
    const { client } = buildClient({}, fetchImpl);

    await expect(
      client.createPayment({ merchantOrderId: 'HD_X', amount: 49.5, redirectUrl: 'https://shop.harshadelights.com/return' })
    ).rejects.toMatchObject({ code: 'PHONEPE_INVALID_AMOUNT', httpStatus: 400 });
    await expect(
      client.createPayment({ merchantOrderId: 'HD_X', amount: 50, redirectUrl: 'https://shop.harshadelights.com/return' })
    ).rejects.toMatchObject({ code: 'PHONEPE_INVALID_AMOUNT', httpStatus: 400 });
    await expect(
      client.createPayment({ merchantOrderId: 'bad id!', amount: 500, redirectUrl: 'https://shop.harshadelights.com/return' })
    ).rejects.toMatchObject({ code: 'PHONEPE_INVALID_INPUT', httpStatus: 400 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('createPayment is never retried automatically on 5xx or timeout (non-idempotent)', async () => {
    const fetchImpl = jest.fn(async () => fakeResponse(503, { message: 'temporarily down' }));
    const { client } = buildClient({ PHONEPE_MAX_RETRIES: '3' }, fetchImpl);

    await expect(
      client.createPayment({ merchantOrderId: 'HD_NO_RETRY', amount: 1000, redirectUrl: 'https://shop.harshadelights.com/return' })
    ).rejects.toMatchObject({ code: 'PHONEPE_HTTP_ERROR', retryable: true, vendorStatus: 503 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('a 401 invalidates the token and repeats the same create request once with a fresh token', async () => {
    const tokens = {
      getToken: jest.fn().mockResolvedValueOnce('expired-token').mockResolvedValueOnce('fresh-token'),
      invalidate: jest.fn()
    };
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(fakeResponse(401, { code: 'UNAUTHORIZED' }))
      .mockResolvedValueOnce(
        fakeResponse(200, {
          orderId: 'PPORDER3',
          state: 'PENDING',
          redirectUrl: 'https://api-preprod.phonepe.com/phonepe/pay/PPORDER3'
        })
      );
    const { client } = buildClient({}, fetchImpl, tokens);

    const result = await client.createPayment({
      merchantOrderId: 'HD_RETRY_AUTH',
      amount: 5000,
      redirectUrl: 'https://shop.harshadelights.com/return'
    });
    expect(result.orderId).toBe('PPORDER3');
    expect(tokens.invalidate).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][1].headers.Authorization).toBe('O-Bearer fresh-token');
  });

  test('getOrderStatus retries transient failures and unwraps the data envelope', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(fakeResponse(502, { message: 'bad gateway' }))
      .mockResolvedValueOnce(
        fakeResponse(200, { success: true, code: 'SUCCESS', data: { orderId: 'PPORDER4', state: 'COMPLETED', amount: 5000 } })
      );
    const { client } = buildClient({ PHONEPE_MAX_RETRIES: '2' }, fetchImpl);

    const status = await client.getOrderStatus('HD_STATUS_1');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][0]).toBe(
      'https://api-preprod.phonepe.com/apis/pg-sandbox/checkout/v2/order/HD_STATUS_1/status'
    );
    expect(status).toMatchObject({ orderId: 'PPORDER4', state: 'COMPLETED', rawState: 'COMPLETED', amount: 5000 });
  });

  test('rejects unknown vendor states and malformed responses with PHONEPE_BAD_RESPONSE', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(fakeResponse(200, { data: { orderId: 'X', state: 'WEIRD' } }))
      .mockResolvedValueOnce(fakeResponse(200, { success: true, data: { state: 'COMPLETED' } }))
      .mockResolvedValueOnce(fakeResponse(200, 'not json'));
    const { client } = buildClient({ PHONEPE_MAX_RETRIES: '0' }, fetchImpl);

    await expect(client.getOrderStatus('HD_A')).rejects.toMatchObject({ code: 'PHONEPE_BAD_RESPONSE' });
    await expect(client.getOrderStatus('HD_B')).rejects.toMatchObject({ code: 'PHONEPE_BAD_RESPONSE' });
    await expect(client.getOrderStatus('HD_C')).rejects.toMatchObject({ code: 'PHONEPE_BAD_RESPONSE' });
  });

  test('reports vendor business rejection (success:false) as PHONEPE_VENDOR_REJECTED', async () => {
    const fetchImpl = jest.fn(async () => fakeResponse(200, { success: false, code: 'BAD_REQUEST', message: 'Order already exists' }));
    const { client } = buildClient({ PHONEPE_MAX_RETRIES: '0' }, fetchImpl);
    await expect(client.getOrderStatus('HD_DUP')).rejects.toMatchObject({
      code: 'PHONEPE_VENDOR_REJECTED',
      vendorCode: 'BAD_REQUEST'
    });
  });

  test('times out a hanging request and marks it retryable', async () => {
    const fetchImpl = jest.fn(
      (url, options) =>
        new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        })
    );
    const { client, config } = buildClient({ PHONEPE_MAX_RETRIES: '0' }, fetchImpl);
    config.timeoutMs = 25; // keep the test fast; production timeout is 10 s by default
    await expect(client.getOrderStatus('HD_SLOW')).rejects.toMatchObject({ code: 'PHONEPE_TIMEOUT', retryable: true });
    await expect(
      client.createPayment({ merchantOrderId: 'HD_SLOW_CREATE', amount: 100, redirectUrl: 'https://shop.harshadelights.com/return' })
    ).rejects.toBeInstanceOf(PhonePeError);
  });

  test('refund and refund status: partial refund request shape and CONFIRMED -> PENDING normalization', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(
        fakeResponse(200, {
          success: true,
          data: { merchantRefundId: 'RF_1', originalMerchantOrderId: 'HD_PAY_1', amount: 1000, state: 'CONFIRMED' }
        })
      )
      .mockResolvedValueOnce(
        fakeResponse(200, {
          success: true,
          data: { merchantRefundId: 'RF_1', originalMerchantOrderId: 'HD_PAY_1', amount: 1000, state: 'COMPLETED' }
        })
      );
    const { client } = buildClient({}, fetchImpl);

    const refund = await client.refund({ merchantRefundId: 'RF_1', originalMerchantOrderId: 'HD_PAY_1', amount: 1000 });
    expect(refund.state).toBe('PENDING');
    const [, options] = fetchImpl.mock.calls[0];
    expect(JSON.parse(options.body)).toEqual({
      merchantRefundId: 'RF_1',
      originalMerchantOrderId: 'HD_PAY_1',
      amount: 1000
    });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api-preprod.phonepe.com/apis/pg-sandbox/payments/v2/refund');

    const status = await client.getRefundStatus('RF_1');
    expect(status.state).toBe('COMPLETED');
    expect(fetchImpl.mock.calls[1][0]).toBe(
      'https://api-preprod.phonepe.com/apis/pg-sandbox/payments/v2/refund/RF_1/status'
    );
  });
});
