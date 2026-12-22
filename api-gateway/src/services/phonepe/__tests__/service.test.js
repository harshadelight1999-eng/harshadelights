const { PhonePeError } = require('../errors');
const { WEBHOOK_AUTH, MERCHANT_ID, webhookRequest } = require('./helpers');
const { buildTestService, createPayment, markCompleted } = require('./service-fixture');

const COMPLETED_WEBHOOK = (merchantOrderId, overrides = {}) => ({
  merchantOrderId,
  merchantId: MERCHANT_ID,
  state: 'COMPLETED',
  amount: 50000,
  ...overrides
});

describe('PhonePeService — payment creation', () => {
  test('persists INITIATED before calling PhonePe and returns a checkout URL', async () => {
    const fixture = buildTestService();
    let seenDuringCall = null;
    fixture.client.createPayment.mockImplementationOnce(async (request) => {
      seenDuringCall = await fixture.repository.getPaymentAttemptByMerchantOrderId(request.merchantOrderId);
      return {
        orderId: 'PPORDER1',
        state: 'PENDING',
        expireAt: fixture.state.nowMs + 900 * 1000,
        redirectUrl: `https://api-preprod.phonepe.com/phonepe/pay/${request.merchantOrderId}`,
        raw: { orderId: 'PPORDER1' }
      };
    });

    const view = await createPayment(fixture.service, { merchantOrderId: 'HD_ORDER_1' });

    expect(seenDuringCall).not.toBeNull();
    expect(seenDuringCall.state).toBe('INITIATED');
    expect(seenDuringCall.amountPaise).toBe(50000);

    expect(view.state).toBe('PENDING');
    expect(view.merchantOrderId).toBe('HD_ORDER_1');
    expect(view.redirectUrl).toBe('https://api-preprod.phonepe.com/phonepe/pay/HD_ORDER_1');
    expect(view.amountPaise).toBe(50000);
    expect(fixture.resolveAmountPaise).toHaveBeenCalledWith(expect.any(Array));

    const request = fixture.client.createPayment.mock.calls[0][0];
    expect(request.amount).toBe(50000);
    expect(request.expireAfter).toBe(900);
    expect(request.redirectUrl).toBe(
      'https://shop.harshadelights.com/checkout/phonepe/return?merchantOrderId=HD_ORDER_1'
    );
    const stored = await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_ORDER_1');
    expect(stored.state).toBe('CREATED');
    expect(stored.phonepeOrderId).toBe('PPORDER1');
    expect(stored.redirectUrl).toContain('api-preprod.phonepe.com');
  });

  test('rejects a PhonePe redirect URL on an unexpected host and closes the attempt', async () => {
    const fixture = buildTestService();
    fixture.client.createPayment.mockResolvedValueOnce({
      orderId: 'PP_BAD',
      state: 'PENDING',
      redirectUrl: 'https://evil.example.com/phish',
      raw: {}
    });
    await expect(createPayment(fixture.service, { merchantOrderId: 'HD_EVIL' })).rejects.toMatchObject({
      code: 'PHONEPE_BAD_RESPONSE'
    });
    const stored = await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_EVIL');
    expect(stored.state).toBe('FAILED');
  });

  test('is idempotent for the same merchantOrderId: returns the same checkout URL without a second PhonePe call', async () => {
    const fixture = buildTestService();
    const first = await createPayment(fixture.service, { merchantOrderId: 'HD_IDEM' });
    const second = await createPayment(fixture.service, { merchantOrderId: 'HD_IDEM' });
    expect(second.redirectUrl).toBe(first.redirectUrl);
    expect(fixture.client.createPayment).toHaveBeenCalledTimes(1);
    expect(fixture.repository.calls.filter((c) => c.op === 'createPaymentAttempt')).toHaveLength(2);
  });

  test('rejects reusing a merchantOrderId with a different order or amount', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_CONFLICT', orderId: 'ORD_A' });
    await expect(createPayment(fixture.service, { merchantOrderId: 'HD_CONFLICT', orderId: 'ORD_B' })).rejects.toMatchObject({
      code: 'PHONEPE_IDEMPOTENCY_CONFLICT',
      httpStatus: 409
    });
  });

  test('rejects an invalid computed amount (never trusts caller input)', async () => {
    const fixture = buildTestService({}, { resolveAmountPaise: jest.fn(async () => 0) });
    await expect(createPayment(fixture.service)).rejects.toMatchObject({ code: 'PHONEPE_INVALID_AMOUNT', httpStatus: 400 });
    expect(fixture.client.createPayment).not.toHaveBeenCalled();
  });

  test('clean 503 when PhonePe credentials are missing', async () => {
    const fixture = buildTestService({ PHONEPE_CLIENT_ID: '', PHONEPE_CLIENT_SECRET: '' });
    await expect(createPayment(fixture.service)).rejects.toMatchObject({ code: 'PHONEPE_NOT_CONFIGURED', httpStatus: 503 });
    expect(fixture.client.createPayment).not.toHaveBeenCalled();
  });

  test('timeout during create keeps the attempt INITIATED; retry resolves through the status API instead of creating twice', async () => {
    const fixture = buildTestService();
    fixture.client.createPayment.mockRejectedValueOnce(
      new PhonePeError('PHONEPE_TIMEOUT', 'timed out', { httpStatus: 504, retryable: true })
    );
    await expect(createPayment(fixture.service, { merchantOrderId: 'HD_TIMEOUT' })).rejects.toMatchObject({
      code: 'PHONEPE_TIMEOUT'
    });
    expect((await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_TIMEOUT')).state).toBe('INITIATED');

    // While unresolved, a retry with the same merchantOrderId returns 409 and never calls create again.
    fixture.client.getOrderStatus.mockRejectedValueOnce(new PhonePeError('PHONEPE_NETWORK_ERROR', 'down', { httpStatus: 503, retryable: true }));
    await expect(createPayment(fixture.service, { merchantOrderId: 'HD_TIMEOUT' })).rejects.toMatchObject({
      code: 'PHONEPE_STATE_CONFLICT',
      httpStatus: 409
    });

    // Once status reports COMPLETED, the retry returns the completed state.
    fixture.client.getOrderStatus.mockResolvedValueOnce({ state: 'COMPLETED', amount: 50000, raw: { state: 'COMPLETED' } });
    const view = await createPayment(fixture.service, { merchantOrderId: 'HD_TIMEOUT' });
    await fixture.service.flushPending();
    expect(view.state).toBe('COMPLETED');
    expect(fixture.client.createPayment).toHaveBeenCalledTimes(1);
    expect(fixture.erpSync).toHaveBeenCalledTimes(1);
  });
});

describe('PhonePeService — status checks and ERP gating', () => {
  test('status polling drives CREATED -> PENDING -> COMPLETED and syncs ERP only once', async () => {
    const fixture = buildTestService();
    const created = await createPayment(fixture.service, { merchantOrderId: 'HD_STATUS' });
    expect(created.state).toBe('PENDING');

    fixture.client.getOrderStatus.mockResolvedValueOnce({ state: 'PENDING', amount: 50000, raw: { state: 'PENDING' } });
    let view = await fixture.service.getPaymentStatus('HD_STATUS');
    expect(view.state).toBe('PENDING');
    expect(fixture.erpSync).not.toHaveBeenCalled();

    view = await markCompleted(fixture, 'HD_STATUS');
    expect(view.state).toBe('COMPLETED');
    expect(fixture.erpSync).toHaveBeenCalledTimes(1);
    expect(fixture.notifyWhatsApp).toHaveBeenCalledTimes(1);

    // Later status requests keep returning COMPLETED and never repeat ERP sync.
    fixture.client.getOrderStatus.mockResolvedValue({ state: 'COMPLETED', amount: 50000, raw: {} });
    view = await fixture.service.getPaymentStatus('HD_STATUS');
    await fixture.service.flushPending();
    expect(view.state).toBe('COMPLETED');
    expect(fixture.erpSync).toHaveBeenCalledTimes(1);
    const stored = await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_STATUS');
    expect(stored.erpSyncedAt).not.toBeNull();
  });

  test('rejects a vendor status with a different amount (payload mismatch)', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_MISMATCH_STATUS' });
    fixture.client.getOrderStatus.mockResolvedValue({ state: 'COMPLETED', amount: 100, raw: {} });
    const view = await fixture.service.getPaymentStatus('HD_MISMATCH_STATUS');
    expect(view.state).toBe('PENDING');
    expect(fixture.erpSync).not.toHaveBeenCalled();
  });

  test('returns 404 for an unknown merchantOrderId', async () => {
    const fixture = buildTestService();
    await expect(fixture.service.getPaymentStatus('HD_UNKNOWN')).rejects.toMatchObject({
      code: 'PHONEPE_PAYMENT_NOT_FOUND',
      httpStatus: 404
    });
  });
});

describe('PhonePeService — webhooks', () => {
  test('verified completion webhook completes the payment and syncs ERP once', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_WEBHOOK_OK' });

    const request = webhookRequest('checkout.order.completed', COMPLETED_WEBHOOK('HD_WEBHOOK_OK'));
    const result = await fixture.service.handleWebhook(request);
    expect(result).toMatchObject({ accepted: true, duplicate: false });

    // Processing and side effects are async; flush waits for them.
    await fixture.service.flushPending();
    const stored = await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_WEBHOOK_OK');
    expect(stored.state).toBe('COMPLETED');
    expect(fixture.erpSync).toHaveBeenCalledTimes(1);
    expect(fixture.notifyWhatsApp).toHaveBeenCalledTimes(1);

    const inbox = await fixture.repository.getWebhookEventById(result.eventId);
    expect(inbox.status).toBe('processed');
  });

  test('duplicate webhook (same payload) is acknowledged without reprocessing or double ERP sync', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_WEBHOOK_DUP' });
    const request = webhookRequest('checkout.order.completed', COMPLETED_WEBHOOK('HD_WEBHOOK_DUP'));

    const first = await fixture.service.handleWebhook(request);
    await fixture.service.flushPending();
    const second = await fixture.service.handleWebhook(request);
    await fixture.service.flushPending();

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(fixture.erpSync).toHaveBeenCalledTimes(1);
    expect(fixture.notifyWhatsApp).toHaveBeenCalledTimes(1);
  });

  test('replayed completion payload with a new timestamp is a new event but state is terminal: no double ERP sync', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_WEBHOOK_REPLAY' });

    await fixture.service.handleWebhook(
      webhookRequest('checkout.order.completed', COMPLETED_WEBHOOK('HD_WEBHOOK_REPLAY', { timestamp: 1 }))
    );
    await fixture.service.flushPending();
    const replay = await fixture.service.handleWebhook(
      webhookRequest('checkout.order.completed', COMPLETED_WEBHOOK('HD_WEBHOOK_REPLAY', { timestamp: 2 }))
    );
    await fixture.service.flushPending();

    expect(replay.duplicate).toBe(false);
    expect(fixture.erpSync).toHaveBeenCalledTimes(1);
    expect((await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_WEBHOOK_REPLAY')).state).toBe('COMPLETED');
  });

  test('concurrent duplicate webhooks result in exactly one event and one ERP sync', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_WEBHOOK_RACE' });
    const request = webhookRequest('checkout.order.completed', COMPLETED_WEBHOOK('HD_WEBHOOK_RACE'));

    const results = await Promise.all([
      fixture.service.handleWebhook(request),
      fixture.service.handleWebhook(request),
      fixture.service.handleWebhook(request)
    ]);
    await fixture.service.flushPending();

    expect(results.filter((r) => r.duplicate === false)).toHaveLength(1);
    expect(results.filter((r) => r.duplicate === true)).toHaveLength(2);
    expect(fixture.erpSync).toHaveBeenCalledTimes(1);
  });

  test('failed webhook closes the payment as FAILED and never syncs ERP', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_WEBHOOK_FAIL' });
    const request = webhookRequest(
      'checkout.order.failed',
      COMPLETED_WEBHOOK('HD_WEBHOOK_FAIL', { state: 'FAILED', errorCode: 'PAYMENT_DECLINED' })
    );
    await fixture.service.handleWebhook(request);
    await fixture.service.flushPending();

    const stored = await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_WEBHOOK_FAIL');
    expect(stored.state).toBe('FAILED');
    expect(stored.failureReason).toBe('PAYMENT_DECLINED');
    expect(fixture.erpSync).not.toHaveBeenCalled();
  });

  test('webhook with invalid signature is rejected before anything is stored', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_BAD_AUTH' });
    const request = webhookRequest('checkout.order.completed', COMPLETED_WEBHOOK('HD_BAD_AUTH'), {
      auth: 'not-the-right-signature'
    });
    await expect(fixture.service.handleWebhook(request)).rejects.toMatchObject({
      code: 'PHONEPE_WEBHOOK_AUTH_FAILED',
      httpStatus: 401
    });
    expect((await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_BAD_AUTH')).state).toBe('CREATED');
    expect(fixture.repository.webhooks.size).toBe(0);
  });

  test('webhook fails closed when webhook secrets are unset', async () => {
    const fixture = buildTestService({ PHONEPE_WEBHOOK_USER: '', PHONEPE_WEBHOOK_PASSWORD: '' });
    await createPayment(fixture.service, { merchantOrderId: 'HD_NO_SECRET' });
    await expect(
      fixture.service.handleWebhook(webhookRequest('checkout.order.completed', COMPLETED_WEBHOOK('HD_NO_SECRET')))
    ).rejects.toMatchObject({ code: 'PHONEPE_WEBHOOK_AUTH_NOT_CONFIGURED', httpStatus: 503 });
  });

  test('webhook with wrong amount or merchantId is rejected and marked failed, leaving the payment untouched', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_AMT' });
    const badAmount = await fixture.service.handleWebhook(
      webhookRequest('checkout.order.completed', COMPLETED_WEBHOOK('HD_AMT', { amount: 999 }))
    );
    await fixture.service.flushPending();

    const event = await fixture.repository.getWebhookEventById(badAmount.eventId);
    expect(event.status).toBe('failed');
    expect(event.error).toMatch(/amount does not match/);
    expect((await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_AMT')).state).toBe('CREATED');
    expect(fixture.erpSync).not.toHaveBeenCalled();

    const badMerchant = await fixture.service.handleWebhook(
      webhookRequest('checkout.order.completed', COMPLETED_WEBHOOK('HD_AMT', { merchantId: 'OTHER_MERCHANT', timestamp: 5 }))
    );
    await fixture.service.flushPending();
    expect((await fixture.repository.getWebhookEventById(badMerchant.eventId)).status).toBe('failed');
    expect((await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_AMT')).state).toBe('CREATED');
  });

  test('webhook with conflicting event/state, unknown order or bad JSON is handled safely', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_CONFLICT_WEBHOOK' });

    const conflict = await fixture.service.handleWebhook(
      webhookRequest('checkout.order.completed', COMPLETED_WEBHOOK('HD_CONFLICT_WEBHOOK', { state: 'FAILED' }))
    );
    await fixture.service.flushPending();
    expect((await fixture.repository.getWebhookEventById(conflict.eventId)).status).toBe('failed');

    const unknown = await fixture.service.handleWebhook(
      webhookRequest('checkout.order.completed', COMPLETED_WEBHOOK('HD_DOES_NOT_EXIST', { timestamp: 9 }))
    );
    await fixture.service.flushPending();
    expect((await fixture.repository.getWebhookEventById(unknown.eventId)).status).toBe('failed');

    await expect(
      fixture.service.handleWebhook({ headers: { authorization: WEBHOOK_AUTH }, rawBody: Buffer.from('not-json') })
    ).rejects.toMatchObject({ code: 'PHONEPE_WEBHOOK_INVALID_BODY', httpStatus: 400 });
    await expect(
      fixture.service.handleWebhook({
        headers: { authorization: WEBHOOK_AUTH },
        rawBody: Buffer.from(JSON.stringify({ event: 'something.else', payload: {} }))
      })
    ).rejects.toMatchObject({ code: 'PHONEPE_WEBHOOK_INVALID_BODY', httpStatus: 400 });
  });
});

describe('PhonePeService — refunds', () => {
  async function completedFixture(merchantOrderId = 'HD_REFUND_BASE') {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId });
    await markCompleted(fixture, merchantOrderId);
    fixture.erpSync.mockClear();
    fixture.notifyWhatsApp.mockClear();
    return fixture;
  }

  test('only a COMPLETED payment can be refunded', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_NOT_PAID' });
    await expect(
      fixture.service.initiateRefund({ merchantOrderId: 'HD_NOT_PAID', amountPaise: 1000, merchantRefundId: 'RF_X' })
    ).rejects.toMatchObject({ code: 'PHONEPE_PAYMENT_NOT_COMPLETED', httpStatus: 409 });
    expect(fixture.client.refund).not.toHaveBeenCalled();
  });

  test('partial refunds work up to the paid amount; exceeding it is rejected', async () => {
    const fixture = await completedFixture('HD_PARTIAL');
    const first = await fixture.service.initiateRefund({
      merchantOrderId: 'HD_PARTIAL',
      amountPaise: 10000,
      merchantRefundId: 'RF_P1'
    });
    expect(first.state).toBe('PENDING');
    expect(fixture.client.refund).toHaveBeenCalledWith({
      merchantRefundId: 'RF_P1',
      originalMerchantOrderId: 'HD_PARTIAL',
      amount: 10000
    });

    // Complete the first refund through status polling.
    fixture.client.getRefundStatus.mockResolvedValueOnce({ state: 'COMPLETED', raw: { state: 'COMPLETED' } });
    const resolved = await fixture.service.getRefundStatus('RF_P1');
    expect(resolved.state).toBe('COMPLETED');

    const second = await fixture.service.initiateRefund({
      merchantOrderId: 'HD_PARTIAL',
      amountPaise: 15000,
      merchantRefundId: 'RF_P2'
    });
    expect(second.state).toBe('PENDING');

    // Close RF_P2 so the next request is not blocked by the open-refund rule.
    fixture.client.getRefundStatus.mockResolvedValueOnce({ state: 'COMPLETED', raw: { state: 'COMPLETED' } });
    await fixture.service.getRefundStatus('RF_P2');

    await expect(
      fixture.service.initiateRefund({ merchantOrderId: 'HD_PARTIAL', amountPaise: 25001, merchantRefundId: 'RF_P3' })
    ).rejects.toMatchObject({ code: 'PHONEPE_REFUND_EXCEEDS_PAYMENT', httpStatus: 409 });
    expect(fixture.client.refund).toHaveBeenCalledTimes(2);
  });

  test('only one open refund per order is allowed at a time', async () => {
    const fixture = await completedFixture('HD_OPEN_REFUND');
    await fixture.service.initiateRefund({ merchantOrderId: 'HD_OPEN_REFUND', amountPaise: 5000, merchantRefundId: 'RF_O1' });

    await expect(
      fixture.service.initiateRefund({ merchantOrderId: 'HD_OPEN_REFUND', amountPaise: 5000, merchantRefundId: 'RF_O2' })
    ).rejects.toMatchObject({ code: 'PHONEPE_REFUND_IN_PROGRESS', httpStatus: 409 });
    expect(fixture.client.refund).toHaveBeenCalledTimes(1);

    // Completing the open refund via webhook unblocks a new one.
    await fixture.service.handleWebhook(
      webhookRequest('pg.refund.completed', {
        merchantRefundId: 'RF_O1',
        originalMerchantOrderId: 'HD_OPEN_REFUND',
        amount: 5000,
        state: 'COMPLETED'
      })
    );
    await fixture.service.flushPending();

    const next = await fixture.service.initiateRefund({
      merchantOrderId: 'HD_OPEN_REFUND',
      amountPaise: 5000,
      merchantRefundId: 'RF_O2'
    });
    expect(next.state).toBe('PENDING');
  });

  test('a failed refund frees the order; the retry uses a new merchantRefundId', async () => {
    const fixture = await completedFixture('HD_REFUND_RETRY');
    await fixture.service.initiateRefund({ merchantOrderId: 'HD_REFUND_RETRY', amountPaise: 5000, merchantRefundId: 'RF_F1' });

    await fixture.service.handleWebhook(
      webhookRequest('pg.refund.failed', {
        merchantRefundId: 'RF_F1',
        originalMerchantOrderId: 'HD_REFUND_RETRY',
        amount: 5000,
        state: 'FAILED'
      })
    );
    await fixture.service.flushPending();
    expect((await fixture.repository.getRefundAttemptByRefundId('RF_F1')).state).toBe('FAILED');

    // Same id returns the existing failed refund (idempotent, no new vendor call).
    const same = await fixture.service.initiateRefund({
      merchantOrderId: 'HD_REFUND_RETRY',
      amountPaise: 5000,
      merchantRefundId: 'RF_F1'
    });
    expect(same.state).toBe('FAILED');
    expect(fixture.client.refund).toHaveBeenCalledTimes(1);

    // Retry with a NEW id is allowed and calls PhonePe again.
    const retry = await fixture.service.initiateRefund({
      merchantOrderId: 'HD_REFUND_RETRY',
      amountPaise: 5000,
      merchantRefundId: 'RF_F2'
    });
    expect(retry.state).toBe('PENDING');
    expect(fixture.client.refund).toHaveBeenCalledTimes(2);
    expect(fixture.client.refund.mock.calls[1][0].merchantRefundId).toBe('RF_F2');
  });

  test('a definite vendor rejection marks the refund FAILED; a timeout keeps it PENDING for reconciliation', async () => {
    const fixture = await completedFixture('HD_REFUND_ERRORS');
    fixture.client.refund.mockRejectedValueOnce(
      new PhonePeError('PHONEPE_VENDOR_REJECTED', 'Refund rejected', { httpStatus: 502, vendorStatus: 400 })
    );
    await expect(
      fixture.service.initiateRefund({ merchantOrderId: 'HD_REFUND_ERRORS', amountPaise: 5000, merchantRefundId: 'RF_E1' })
    ).rejects.toMatchObject({ code: 'PHONEPE_VENDOR_REJECTED' });
    expect((await fixture.repository.getRefundAttemptByRefundId('RF_E1')).state).toBe('FAILED');

    fixture.client.refund.mockRejectedValueOnce(
      new PhonePeError('PHONEPE_TIMEOUT', 'Refund timed out', { httpStatus: 504, retryable: true })
    );
    await expect(
      fixture.service.initiateRefund({ merchantOrderId: 'HD_REFUND_ERRORS', amountPaise: 5000, merchantRefundId: 'RF_E2' })
    ).rejects.toMatchObject({ code: 'PHONEPE_TIMEOUT' });
    expect((await fixture.repository.getRefundAttemptByRefundId('RF_E2')).state).toBe('PENDING');
  });

  test('refund webhook with mismatched amount or state is marked failed and leaves the refund PENDING', async () => {
    const fixture = await completedFixture('HD_REFUND_BAD_WEBHOOK');
    await fixture.service.initiateRefund({
      merchantOrderId: 'HD_REFUND_BAD_WEBHOOK',
      amountPaise: 5000,
      merchantRefundId: 'RF_W1'
    });
    const bad = await fixture.service.handleWebhook(
      webhookRequest('pg.refund.completed', {
        merchantRefundId: 'RF_W1',
        originalMerchantOrderId: 'HD_REFUND_BAD_WEBHOOK',
        amount: 4999,
        state: 'COMPLETED'
      })
    );
    await fixture.service.flushPending();
    expect((await fixture.repository.getWebhookEventById(bad.eventId)).status).toBe('failed');
    expect((await fixture.repository.getRefundAttemptByRefundId('RF_W1')).state).toBe('PENDING');
  });
});

describe('PhonePeService — reconciliation and ERP retry', () => {
  test('stuck PENDING payments past expiry are marked EXPIRED; completed ones are completed and synced', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_EXPIRE' });
    await createPayment(fixture.service, { merchantOrderId: 'HD_LATE_PAY' });
    fixture.advance((900 + 60 + 60) * 1000); // past expireAfter (900 s) + grace (60 s) + stale (60 s)

    fixture.client.getOrderStatus.mockImplementation(async (id) => {
      if (id === 'HD_EXPIRE') return { state: 'PENDING', amount: 50000, raw: { state: 'PENDING' } };
      if (id === 'HD_LATE_PAY') return { state: 'COMPLETED', amount: 50000, raw: { state: 'COMPLETED' } };
      throw new Error('unexpected');
    });

    const summary = await fixture.service.reconcile();
    await fixture.service.flushPending();

    expect(summary.checked).toBe(2);
    expect(summary.completed).toBe(1);
    expect(summary.expired).toBe(1);
    expect(summary.errors).toBe(0);
    expect((await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_EXPIRE')).state).toBe('EXPIRED');
    expect((await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_LATE_PAY')).state).toBe('COMPLETED');
    expect(fixture.erpSync).toHaveBeenCalledTimes(1);
  });

  test('does not expire an order when the status API is unreachable', async () => {
    const fixture = buildTestService();
    await createPayment(fixture.service, { merchantOrderId: 'HD_STATUS_DOWN' });
    fixture.advance((900 + 60 + 60) * 1000);
    fixture.client.getOrderStatus.mockRejectedValue(
      new PhonePeError('PHONEPE_NETWORK_ERROR', 'down', { httpStatus: 503, retryable: true })
    );
    const summary = await fixture.service.reconcile();
    expect(summary.expired).toBe(0);
    expect(summary.errors).toBe(1);
    expect((await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_STATUS_DOWN')).state).toBe('CREATED');
  });

  test('stale INITIATED attempt is expired only when PhonePe reports the order unknown', async () => {
    const fixture = buildTestService();
    fixture.client.createPayment.mockRejectedValueOnce(
      new PhonePeError('PHONEPE_TIMEOUT', 'timeout', { httpStatus: 504, retryable: true })
    );
    await expect(createPayment(fixture.service, { merchantOrderId: 'HD_STALE_INIT' })).rejects.toMatchObject({
      code: 'PHONEPE_TIMEOUT'
    });
    fixture.advance((900 + 60 + 60) * 1000);
    fixture.client.getOrderStatus.mockRejectedValueOnce(
      new PhonePeError('PHONEPE_VENDOR_REJECTED', 'not found', { httpStatus: 502, vendorStatus: 404 })
    );
    const summary = await fixture.service.reconcile();
    expect(summary.expired).toBe(1);
    expect((await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_STALE_INIT')).state).toBe('EXPIRED');
  });

  test('ERP sync failure releases the claim; reconciliation retries it once and then marks synced', async () => {
    const erpSync = jest.fn().mockRejectedValueOnce(new Error('ERPNext unavailable')).mockResolvedValueOnce({ success: true });
    const fixture = buildTestService({}, { erpSync });
    await createPayment(fixture.service, { merchantOrderId: 'HD_ERP_RETRY' });
    await markCompleted(fixture, 'HD_ERP_RETRY');

    let stored = await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_ERP_RETRY');
    expect(stored.state).toBe('COMPLETED');
    expect(stored.erpSyncedAt).toBeNull();
    expect(stored.erpSyncAttempts).toBe(1);
    expect(stored.erpSyncError).toMatch(/ERPNext unavailable/);

    fixture.client.getOrderStatus.mockReset();
    const summary = await fixture.service.reconcile();
    stored = await fixture.repository.getPaymentAttemptByMerchantOrderId('HD_ERP_RETRY');
    expect(summary.erpSynced).toBe(1);
    expect(stored.erpSyncedAt).not.toBeNull();
    expect(erpSync).toHaveBeenCalledTimes(2);

    // Another reconcile tick must not sync again.
    await fixture.service.reconcile();
    expect(erpSync).toHaveBeenCalledTimes(2);
  });
});
