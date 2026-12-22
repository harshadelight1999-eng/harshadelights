const { testConfig, ITEMS } = require('./helpers');
const { InMemoryPhonePeRepository } = require('../repository');
const { PhonePeService } = require('../service');

function buildTestService(envOverrides = {}, overrides = {}) {
  const config = testConfig(envOverrides);
  const state = { nowMs: overrides.startMs || 1_750_000_000_000 };
  const now = overrides.now || (() => new Date(state.nowMs));
  const repository = overrides.repository || new InMemoryPhonePeRepository({ now });
  const erpSync = overrides.erpSync || jest.fn(async () => ({ success: true }));
  const notifyWhatsApp = overrides.notifyWhatsApp || jest.fn(async () => ({ sent: true }));
  const resolveAmountPaise = overrides.resolveAmountPaise || jest.fn(async () => 50000);

  const client = overrides.client || {
    createPayment: jest.fn(async (request) => ({
      orderId: `PP_${request.merchantOrderId}`,
      state: 'PENDING',
      expireAt: state.nowMs + 900 * 1000,
      redirectUrl: `https://api-preprod.phonepe.com/phonepe/pay/${request.merchantOrderId}`,
      raw: { orderId: `PP_${request.merchantOrderId}`, state: 'PENDING' }
    })),
    getOrderStatus: jest.fn(),
    refund: jest.fn(async (request) => ({
      merchantRefundId: request.merchantRefundId,
      originalMerchantOrderId: request.originalMerchantOrderId,
      amount: request.amount,
      state: 'PENDING',
      rawState: 'CONFIRMED',
      raw: { state: 'CONFIRMED' }
    })),
    getRefundStatus: jest.fn()
  };

  const service = new PhonePeService({
    config,
    client,
    repository,
    resolveAmountPaise,
    erpSync,
    notifyWhatsApp,
    now
  });

  return {
    service,
    repository,
    client,
    config,
    erpSync,
    notifyWhatsApp,
    resolveAmountPaise,
    state,
    advance(ms) {
      state.nowMs += ms;
    }
  };
}

async function createPayment(service, options = {}) {
  return service.createPayment({
    orderId: options.orderId || 'ORD_1',
    merchantOrderId: options.merchantOrderId,
    items: ITEMS,
    customer: options.customer || { name: 'Test Customer', phone: '9999999999', email: 'test@example.com' },
    ...options
  });
}

async function markCompleted(fixture, merchantOrderId) {
  fixture.client.getOrderStatus.mockResolvedValueOnce({
    orderId: `PP_${merchantOrderId}`,
    state: 'COMPLETED',
    rawState: 'COMPLETED',
    amount: 50000,
    raw: { state: 'COMPLETED', amount: 50000 }
  });
  const view = await fixture.service.getPaymentStatus(merchantOrderId);
  await fixture.service.flushPending();
  return view;
}

module.exports = { buildTestService, createPayment, markCompleted };
