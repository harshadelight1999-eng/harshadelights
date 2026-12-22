import {
  PhonePeRequestError,
  createPhonePePayment,
  describePaymentState,
  fetchPhonePePaymentStatus,
  generateMerchantOrderId,
  getPhonePeApiBaseUrl,
  isSafePhonePeRedirectUrl
} from '../phonepe';

const PAYMENT = {
  merchantOrderId: 'HD_TEST_1',
  orderId: 'ORD_1',
  state: 'PENDING' as const,
  amountPaise: 50000,
  currency: 'INR',
  redirectUrl: 'https://api-preprod.phonepe.com/phonepe/pay/PP_1',
  expiresAt: null,
  completedAt: null,
  updatedAt: null
};

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  } as unknown as Response;
}

describe('PhonePe frontend helpers', () => {
  test('accepts only https PhonePe hosts for the checkout redirect', () => {
    expect(isSafePhonePeRedirectUrl('https://api-preprod.phonepe.com/phonepe/pay/abc')).toBe(true);
    expect(isSafePhonePeRedirectUrl('https://api.phonepe.com/apis/pg/checkout/abc')).toBe(true);
    expect(isSafePhonePeRedirectUrl('https://phonepe.com/pay')).toBe(true);

    expect(isSafePhonePeRedirectUrl('http://api-preprod.phonepe.com/phonepe/pay/abc')).toBe(false);
    expect(isSafePhonePeRedirectUrl('https://evilphonepe.com/pay')).toBe(false);
    expect(isSafePhonePeRedirectUrl('https://phonepe.com.evil.example/pay')).toBe(false);
    expect(isSafePhonePeRedirectUrl('https://user:pass@api.phonepe.com/pay')).toBe(false);
    expect(isSafePhonePeRedirectUrl('javascript:alert(1)')).toBe(false);
    expect(isSafePhonePeRedirectUrl('')).toBe(false);
    expect(isSafePhonePeRedirectUrl(null)).toBe(false);
  });

  test('builds the API base URL without a trailing /api/v1', () => {
    expect(getPhonePeApiBaseUrl({ NEXT_PUBLIC_API_GATEWAY_URL: 'https://api.harshadelights.com/' })).toBe(
      'https://api.harshadelights.com'
    );
    expect(getPhonePeApiBaseUrl({ NEXT_PUBLIC_API_URL: 'http://localhost:3000/api/v1' })).toBe('http://localhost:3000');
    expect(getPhonePeApiBaseUrl({})).toBe('http://localhost:3000');
  });

  test('generates a PhonePe-safe merchant order id (max 63 chars, allowed characters)', () => {
    const id = generateMerchantOrderId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,63}$/);
    expect(id.startsWith('HD_')).toBe(true);
    expect(generateMerchantOrderId()).not.toBe(id);
  });

  test('createPhonePePayment posts items only (no amount) and returns a validated payment', async () => {
    const fetchImpl = jest.fn(async () =>
      jsonResponse({ success: true, payment: PAYMENT }, 201)
    );
    const fetchSpy = fetchImpl as unknown as typeof fetch;

    const payment = await createPhonePePayment(
      {
        merchantOrderId: 'HD_TEST_1',
        items: [{ productId: 'prod-1', quantity: 2 }],
        customer: { name: 'Test', phone: '9999999999' }
      },
      { fetchImpl: fetchSpy, baseUrl: 'https://api.harshadelights.com' }
    );

    expect(payment).toEqual(PAYMENT);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.harshadelights.com/api/v1/phonepe/orders');
    expect(options.method).toBe('POST');
    const body = JSON.parse(String(options.body));
    expect(body.items).toEqual([{ productId: 'prod-1', quantity: 2 }]);
    expect(body.amount).toBeUndefined();
    expect(body.amountPaise).toBeUndefined();
  });

  test('createPhonePePayment rejects an unsafe redirect URL from the backend', async () => {
    const fetchImpl = jest.fn(async () =>
      jsonResponse({ success: true, payment: { ...PAYMENT, redirectUrl: 'https://evil.example.com/pay' } }, 201)
    );
    await expect(
      createPhonePePayment(
        { items: [{ productId: 'p', quantity: 1 }] },
        { fetchImpl: fetchImpl as unknown as typeof fetch, baseUrl: 'https://api.example.com' }
      )
    ).rejects.toMatchObject({ code: 'PHONEPE_UNSAFE_REDIRECT' });
  });

  test('createPhonePePayment surfaces backend errors as PhonePeRequestError', async () => {
    const fetchImpl = jest.fn(async () =>
      jsonResponse({ success: false, error: 'PhonePe is not configured. Missing: PHONEPE_CLIENT_ID', code: 'PHONEPE_NOT_CONFIGURED' }, 503)
    );
    await expect(
      createPhonePePayment(
        { items: [{ productId: 'p', quantity: 1 }] },
        { fetchImpl: fetchImpl as unknown as typeof fetch, baseUrl: 'https://api.example.com' }
      )
    ).rejects.toMatchObject({ code: 'PHONEPE_NOT_CONFIGURED', status: 503 });
    await expect(
      createPhonePePayment(
        { items: [{ productId: 'p', quantity: 1 }] },
        { fetchImpl: fetchImpl as unknown as typeof fetch, baseUrl: 'https://api.example.com' }
      )
    ).rejects.toBeInstanceOf(PhonePeRequestError);
  });

  test('createPhonePePayment reports network failure clearly', async () => {
    const fetchImpl = jest.fn(async () => {
      throw new Error('network down');
    });
    await expect(
      createPhonePePayment(
        { items: [{ productId: 'p', quantity: 1 }] },
        { fetchImpl: fetchImpl as unknown as typeof fetch, baseUrl: 'https://api.example.com' }
      )
    ).rejects.toMatchObject({ code: 'PHONEPE_UNREACHABLE' });
  });

  test('fetchPhonePePaymentStatus reads status from the backend endpoint', async () => {
    const completed = { ...PAYMENT, state: 'COMPLETED' as const, redirectUrl: null };
    const fetchImpl = jest.fn(async () => jsonResponse({ success: true, payment: completed }));
    const payment = await fetchPhonePePaymentStatus('HD_TEST_1', {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      baseUrl: 'https://api.harshadelights.com'
    });
    expect(payment.state).toBe('COMPLETED');
    const [url, options] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.harshadelights.com/api/v1/phonepe/orders/HD_TEST_1/status');
    expect(options.method).toBe('GET');
  });

  test('fetchPhonePePaymentStatus rejects on missing reference and on backend error', async () => {
    await expect(fetchPhonePePaymentStatus('')).rejects.toMatchObject({ code: 'PHONEPE_INVALID_ORDER' });
    const fetchImpl = jest.fn(async () => jsonResponse({ success: false, error: 'Payment not found', code: 'PHONEPE_PAYMENT_NOT_FOUND' }, 404));
    await expect(
      fetchPhonePePaymentStatus('HD_MISSING', { fetchImpl: fetchImpl as unknown as typeof fetch, baseUrl: 'https://api.example.com' })
    ).rejects.toMatchObject({ code: 'PHONEPE_PAYMENT_NOT_FOUND', status: 404 });
  });

  test('describePaymentState gives clear guidance for every state', () => {
    const completed = describePaymentState('COMPLETED');
    expect(completed.tone).toBe('success');
    expect(completed.canRetry).toBe(false);

    const pending = describePaymentState('PENDING');
    expect(pending.tone).toBe('pending');
    expect(pending.message).toMatch(/Do not pay a second time/);

    const failed = describePaymentState('FAILED');
    expect(failed.tone).toBe('error');
    expect(failed.canRetry).toBe(true);

    const expired = describePaymentState('EXPIRED');
    expect(expired.tone).toBe('error');
    expect(expired.canRetry).toBe(true);
  });
});
