import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() })
}));
import { PhonePeCheckout } from '../phonepe-checkout';
import { PhonePeReturnStatus } from '../phonepe-return-status';

const assignMock = jest.fn();
const fetchMock = jest.fn();

beforeEach(() => {
  assignMock.mockReset();
  fetchMock.mockReset();
  // jsdom does not provide fetch; components use the global fetch.
  (global as any).fetch = fetchMock;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...window.location, assign: assignMock }
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function payment(overrides: Record<string, unknown> = {}) {
  return {
    merchantOrderId: 'HD_TEST_1',
    orderId: 'ORD_1',
    state: 'PENDING',
    amountPaise: 50000,
    currency: 'INR',
    redirectUrl: 'https://api-preprod.phonepe.com/phonepe/pay/PP_1',
    failureReason: null,
    expiresAt: null,
    completedAt: null,
    updatedAt: null,
    ...overrides
  };
}

function mockFetch(handler: (url: string, init?: RequestInit) => { status?: number; body: unknown }) {
  fetchMock.mockImplementation(async (input: any, init?: RequestInit) => {
    const url = String(input);
    const { status = 200, body } = handler(url, init);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body
    } as Response;
  });
  return fetchMock;
}

describe('PhonePeCheckout', () => {
  test('submits items (not amount) and redirects to the validated PhonePe URL', async () => {
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 201,
      json: async () => ({ success: true, payment: payment() })
    } as Response));

    render(<PhonePeCheckout orderId="ORD_1" fixedItems={[{ productId: 'prod-1', quantity: 2 }]} />);

    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Asha Rao' } });
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '9876543210' } });
    fireEvent.click(screen.getByRole('button', { name: /Pay securely with PhonePe/i }));

    await waitFor(() => expect(assignMock).toHaveBeenCalledWith('https://api-preprod.phonepe.com/phonepe/pay/PP_1'));

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toMatch(/\/api\/v1\/phonepe\/orders$/);
    const body = JSON.parse(String(init.body));
    expect(body.items).toEqual([{ productId: 'prod-1', quantity: 2 }]);
    expect(body.orderId).toBe('ORD_1');
    expect(body.customer).toEqual({ name: 'Asha Rao', phone: '9876543210' });
    expect(body.amount).toBeUndefined();
    expect(body.amountPaise).toBeUndefined();
    expect(typeof body.merchantOrderId).toBe('string');
  });

  test('does not redirect when the backend returns an unsafe redirect URL', async () => {
    mockFetch(() => ({
      status: 201,
      body: { success: true, payment: payment({ redirectUrl: 'https://evil.example.com/pay' }) }
    }));

    render(<PhonePeCheckout orderId="ORD_1" fixedItems={[{ productId: 'prod-1', quantity: 1 }]} />);
    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Asha Rao' } });
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '9876543210' } });
    fireEvent.click(screen.getByRole('button', { name: /Pay securely with PhonePe/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/unexpected checkout address/i);
    expect(assignMock).not.toHaveBeenCalled();
  });

  test('requires items and customer details before calling the backend', async () => {
    render(<PhonePeCheckout orderId="ORD_1" fixedItems={[{ productId: 'prod-1', quantity: 1 }]} />);
    fireEvent.click(screen.getByRole('button', { name: /Pay securely with PhonePe/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/customer name and phone/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('PhonePeReturnStatus', () => {
  test('polls until COMPLETED and shows the confirmed state', async () => {
    let calls = 0;
    mockFetch((url) => {
      expect(url).toContain('/api/v1/phonepe/orders/HD_TEST_1/status');
      calls += 1;
      return {
        body: { success: true, payment: payment(calls < 2 ? { state: 'PENDING' } : { state: 'COMPLETED', redirectUrl: null }) }
      };
    });

    render(<PhonePeReturnStatus merchantOrderId="HD_TEST_1" pollIntervalMs={10} maxAutoPolls={5} />);

    expect(await screen.findByText('Payment complete')).toBeInTheDocument();
    expect(screen.getByText(/PhonePe confirmed your payment/i)).toBeInTheDocument();
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  test('shows FAILED state with retry guidance', async () => {
    mockFetch(() => ({
      body: { success: true, payment: payment({ state: 'FAILED', redirectUrl: null, failureReason: 'DECLINED' }) }
    }));

    render(<PhonePeReturnStatus merchantOrderId="HD_TEST_2" pollIntervalMs={10} maxAutoPolls={3} />);

    expect(await screen.findByText('Payment failed')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Start a new payment/i })).toHaveAttribute('href', '/checkout/phonepe');
  });

  test('shows the missing reference message without calling the backend', async () => {
    render(<PhonePeReturnStatus merchantOrderId="" />);
    expect(await screen.findByText('Missing payment reference')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('manual Check again retries the status request after an error', async () => {
    let fail = true;
    mockFetch(() =>
      fail
        ? { status: 500, body: { success: false, error: 'Temporary status failure', code: 'PHONEPE_ERROR' } }
        : { body: { success: true, payment: payment({ state: 'PENDING' }) } }
    );

    render(<PhonePeReturnStatus merchantOrderId="HD_TEST_3" pollIntervalMs={50} maxAutoPolls={2} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Temporary status failure');

    fail = false;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Check again/i }));
    });
    await waitFor(() => expect(screen.getByText('Waiting for payment confirmation')).toBeInTheDocument());
  });
});
