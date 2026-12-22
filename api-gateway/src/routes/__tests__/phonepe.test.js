const express = require('express');
const request = require('supertest');
const { createPhonePeRouter } = require('../phonepe');
const { buildTestService, createPayment, markCompleted } = require('../../services/phonepe/__tests__/service-fixture');
const { WEBHOOK_AUTH, ITEMS, MERCHANT_ID } = require('../../services/phonepe/__tests__/helpers');

function buildApp(fixture, { adminGuard = (req, res, next) => next() } = {}) {
  const app = express();
  app.use(
    express.json({
      verify: (req, res, buf) => {
        req.rawBody = buf;
      }
    })
  );
  app.use('/api/v1/phonepe', createPhonePeRouter({ getService: () => fixture.service, adminGuard }));
  return app;
}

function orderBody(overrides = {}) {
  return {
    orderId: 'ORD_ROUTE_1',
    merchantOrderId: 'HD_ROUTE_1',
    items: ITEMS,
    customer: { name: 'Test Customer', phone: '9999999999', email: 'test@example.com' },
    ...overrides
  };
}

function completedWebhookPayload(merchantOrderId, overrides = {}) {
  return {
    event: 'checkout.order.completed',
    payload: {
      merchantOrderId,
      merchantId: MERCHANT_ID,
      state: 'COMPLETED',
      amount: 50000,
      ...overrides
    }
  };
}

describe('PhonePe routes', () => {
  test('POST /orders creates a payment with server-computed amount and returns a PhonePe checkout URL', async () => {
    const fixture = buildTestService();
    const app = buildApp(fixture);

    const response = await request(app).post('/api/v1/phonepe/orders').send(orderBody());

    expect(response.status).toBe(201);
    expect(response.body.success).toBe(true);
    expect(response.body.payment).toMatchObject({
      merchantOrderId: 'HD_ROUTE_1',
      orderId: 'ORD_ROUTE_1',
      state: 'PENDING',
      amountPaise: 50000
    });
    expect(response.body.payment.redirectUrl).toBe('https://api-preprod.phonepe.com/phonepe/pay/HD_ROUTE_1');
    expect(fixture.client.createPayment.mock.calls[0][0].amount).toBe(50000);
  });

  test('POST /orders rejects a client-supplied amount (strict server-side pricing)', async () => {
    const fixture = buildTestService();
    const app = buildApp(fixture);

    const response = await request(app)
      .post('/api/v1/phonepe/orders')
      .send(orderBody({ amount: 100, amountPaise: 100 }));

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('PHONEPE_INVALID_INPUT');
    expect(fixture.client.createPayment).not.toHaveBeenCalled();
  });

  test('POST /orders rejects invalid items and bad order ids', async () => {
    const fixture = buildTestService();
    const app = buildApp(fixture);

    const empty = await request(app).post('/api/v1/phonepe/orders').send(orderBody({ items: [] }));
    expect(empty.status).toBe(400);
    const badQty = await request(app)
      .post('/api/v1/phonepe/orders')
      .send(orderBody({ items: [{ productId: 'p1', quantity: 0 }] }));
    expect(badQty.status).toBe(400);
    const badId = await request(app).post('/api/v1/phonepe/orders').send(orderBody({ orderId: 'bad id!' }));
    expect(badId.status).toBe(400);
    expect(fixture.client.createPayment).not.toHaveBeenCalled();
  });

  test('returns a clean 503 when server PhonePe secrets are missing', async () => {
    const fixture = buildTestService({ PHONEPE_CLIENT_ID: '', PHONEPE_CLIENT_SECRET: '' });
    const app = buildApp(fixture);
    const response = await request(app).post('/api/v1/phonepe/orders').send(orderBody());
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('PHONEPE_NOT_CONFIGURED');
  });

  test('GET status polls the backend; query params cannot mark an order paid', async () => {
    const fixture = buildTestService();
    const app = buildApp(fixture);
    await request(app).post('/api/v1/phonepe/orders').send(orderBody());

    fixture.client.getOrderStatus.mockResolvedValueOnce({ state: 'PENDING', amount: 50000, raw: { state: 'PENDING' } });
    const pending = await request(app).get('/api/v1/phonepe/orders/HD_ROUTE_1/status?state=COMPLETED');
    expect(pending.status).toBe(200);
    expect(pending.body.payment.state).toBe('PENDING');
    expect(fixture.erpSync).not.toHaveBeenCalled();

    fixture.client.getOrderStatus.mockResolvedValueOnce({ state: 'COMPLETED', amount: 50000, raw: { state: 'COMPLETED' } });
    const completed = await request(app).get('/api/v1/phonepe/orders/HD_ROUTE_1/status');
    await fixture.service.flushPending();
    expect(completed.status).toBe(200);
    expect(completed.body.payment.state).toBe('COMPLETED');
    expect(fixture.erpSync).toHaveBeenCalledTimes(1);

    // Unknown order id returns 404, bad format returns 400.
    const missing = await request(app).get('/api/v1/phonepe/orders/HD_UNKNOWN/status');
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('PHONEPE_PAYMENT_NOT_FOUND');
    const invalid = await request(app).get('/api/v1/phonepe/orders/bad%20id/status');
    expect(invalid.status).toBe(400);
  });

  test('webhook: rejects bad signature (401), accepts valid (200), dedupes duplicates and drives status to COMPLETED', async () => {
    const fixture = buildTestService();
    const app = buildApp(fixture);
    await request(app).post('/api/v1/phonepe/orders').send(orderBody());
    const payload = completedWebhookPayload('HD_ROUTE_1');

    const badAuth = await request(app)
      .post('/api/v1/phonepe/webhook')
      .set('Authorization', 'wrong-signature')
      .send(payload);
    expect(badAuth.status).toBe(401);
    expect(badAuth.body.code).toBe('PHONEPE_WEBHOOK_AUTH_FAILED');

    const first = await request(app)
      .post('/api/v1/phonepe/webhook')
      .set('Authorization', WEBHOOK_AUTH)
      .send(payload);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ success: true, received: true, duplicate: false });

    const second = await request(app)
      .post('/api/v1/phonepe/webhook')
      .set('Authorization', WEBHOOK_AUTH)
      .send(payload);
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);

    await fixture.service.flushPending();
    const status = await request(app).get('/api/v1/phonepe/orders/HD_ROUTE_1/status?refresh=false');
    expect(status.status).toBe(200);
    expect(status.body.payment.state).toBe('COMPLETED');
    expect(fixture.erpSync).toHaveBeenCalledTimes(1);
  });

  test('webhook: rejects malformed body (400) and fails closed with HMAC mode enabled', async () => {
    const fixture = buildTestService();
    const app = buildApp(fixture);
    await request(app).post('/api/v1/phonepe/orders').send(orderBody());

    const malformed = await request(app)
      .post('/api/v1/phonepe/webhook')
      .set('Authorization', WEBHOOK_AUTH)
      .set('Content-Type', 'application/json')
      .send('{"event":');
    expect(malformed.status).toBe(400);

    const hmacFixture = buildTestService({ PHONEPE_WEBHOOK_AUTH_MODE: 'hmac_sha256', PHONEPE_HMAC_ENABLED: 'true' });
    const hmacApp = buildApp(hmacFixture);
    const hmac = await request(hmacApp)
      .post('/api/v1/phonepe/webhook')
      .set('Authorization', 'anything')
      .send(completedWebhookPayload('HD_ROUTE_1'));
    expect(hmac.status).toBe(401);
    expect(hmac.body.code).toBe('PHONEPE_WEBHOOK_HMAC_NOT_CONFIRMED');
  });

  test('refunds require the admin guard; an authenticated admin can create partial refunds', async () => {
    const fixture = buildTestService();
    const authorizedApp = buildApp(fixture);
    await request(authorizedApp).post('/api/v1/phonepe/orders').send(orderBody());
    await markCompleted(fixture, 'HD_ROUTE_1');

    const refund = await request(authorizedApp).post('/api/v1/phonepe/refunds').send({
      merchantOrderId: 'HD_ROUTE_1',
      amountPaise: 10000,
      merchantRefundId: 'RF_ROUTE_1'
    });
    expect(refund.status).toBe(200);
    expect(refund.body.refund).toMatchObject({ merchantRefundId: 'RF_ROUTE_1', state: 'PENDING', amountPaise: 10000 });

    // Second open refund is rejected.
    const second = await request(authorizedApp).post('/api/v1/phonepe/refunds').send({
      merchantOrderId: 'HD_ROUTE_1',
      amountPaise: 1000,
      merchantRefundId: 'RF_ROUTE_2'
    });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('PHONEPE_REFUND_IN_PROGRESS');

    // Default guard (no injected adminGuard): an unauthenticated caller is rejected
    // (401 when the auth service is present, 503 fail-closed when it is unavailable).
    const guardedApp = express();
    guardedApp.use(express.json());
    guardedApp.use('/api/v1/phonepe', createPhonePeRouter({ getService: () => fixture.service }));
    const unauthorized = await request(guardedApp).post('/api/v1/phonepe/refunds').send({
      merchantOrderId: 'HD_ROUTE_1',
      amountPaise: 1000
    });
    expect([401, 503]).toContain(unauthorized.status);
    expect(unauthorized.body.code).toMatch(/^AUTH/);
    expect(fixture.client.refund).toHaveBeenCalledTimes(1);

    // Refund status route works for admin.
    fixture.client.getRefundStatus.mockResolvedValueOnce({ state: 'COMPLETED', raw: { state: 'COMPLETED' } });
    const refundStatus = await request(authorizedApp).get('/api/v1/phonepe/refunds/RF_ROUTE_1');
    expect(refundStatus.status).toBe(200);
    expect(refundStatus.body.refund.state).toBe('COMPLETED');
  });

  test('POST /refunds validates the amount and merchantOrderId', async () => {
    const fixture = buildTestService();
    const app = buildApp(fixture);
    const badAmount = await request(app)
      .post('/api/v1/phonepe/refunds')
      .send({ merchantOrderId: 'HD_ROUTE_1', amountPaise: 9.5 });
    expect(badAmount.status).toBe(400);
    const unknown = await request(app)
      .post('/api/v1/phonepe/refunds')
      .send({ merchantOrderId: 'HD_UNKNOWN', amountPaise: 500 });
    expect(unknown.status).toBe(404);
  });
});
