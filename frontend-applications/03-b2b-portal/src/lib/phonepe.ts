/**
 * Frontend PhonePe helpers for the B2B portal.
 *
 * Security notes:
 *  - No PhonePe secret or webhook secret exists here. Only the public API
 *    gateway URL is used (NEXT_PUBLIC_*).
 *  - The amount is never sent by the browser; the gateway prices items from the
 *    catalog and returns the PhonePe hosted checkout URL.
 *  - The redirect URL returned by the backend is validated again before use:
 *    it must be https and on phonepe.com or a phonepe.com subdomain.
 *  - Status always comes from the backend status endpoint. Query params such as
 *    ?state=COMPLETED are ignored.
 */

export type PhonePePaymentState = 'PENDING' | 'COMPLETED' | 'FAILED' | 'EXPIRED';

export interface PhonePePaymentView {
  merchantOrderId: string;
  orderId: string;
  phonepeOrderId?: string | null;
  state: PhonePePaymentState;
  amountPaise: number;
  currency: string;
  redirectUrl?: string | null;
  failureReason?: string | null;
  expiresAt?: string | null;
  completedAt?: string | null;
  updatedAt?: string | null;
}

export interface PhonePeOrderItemInput {
  productId: string;
  variantId?: string;
  quantity: number;
}

export interface PhonePeCustomerInput {
  name: string;
  phone: string;
  email?: string;
}

export interface CreatePhonePePaymentInput {
  orderId?: string;
  merchantOrderId?: string;
  items: PhonePeOrderItemInput[];
  customer?: PhonePeCustomerInput;
}

export class PhonePeRequestError extends Error {
  code: string;
  status: number;

  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = 'PhonePeRequestError';
    this.code = code;
    this.status = status;
  }
}

type EnvLike = { [key: string]: string | undefined };

/** Base URL of the API gateway (no /api/v1 suffix). */
export function getPhonePeApiBaseUrl(env: EnvLike = process.env as EnvLike): string {
  const raw = env.NEXT_PUBLIC_API_GATEWAY_URL || env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';
  return String(raw).replace(/\/+$/, '').replace(/\/api\/v1$/i, '');
}

/** True only for https PhonePe hosts (phonepe.com or *.phonepe.com). */
export function isSafePhonePeRedirectUrl(url: unknown): boolean {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'phonepe.com' || host.slice(-'.phonepe.com'.length) === '.phonepe.com';
}

/** Stable merchant reference (max 63 chars, letters/digits/_/-) reused on retries. */
export function generateMerchantOrderId(): string {
  const time = Date.now().toString(36).toUpperCase();
  const random = Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, 'X');
  return `HD_${time}_${random}`;
}

export interface PaymentStateGuidance {
  title: string;
  message: string;
  tone: 'success' | 'pending' | 'error';
  canRetry: boolean;
}

export function describePaymentState(state: PhonePePaymentState): PaymentStateGuidance {
  if (state === 'COMPLETED') {
    return {
      title: 'Payment complete',
      message: 'PhonePe confirmed your payment. Your order is confirmed and will move to processing.',
      tone: 'success',
      canRetry: false
    };
  }
  if (state === 'FAILED') {
    return {
      title: 'Payment failed',
      message: 'PhonePe did not complete this payment. Start a new payment to try again. If money left your account, contact us with the payment reference.',
      tone: 'error',
      canRetry: true
    };
  }
  if (state === 'EXPIRED') {
    return {
      title: 'Payment expired',
      message: 'This payment was not completed before it expired. Start a new payment to try again.',
      tone: 'error',
      canRetry: true
    };
  }
  return {
    title: 'Waiting for payment confirmation',
    message: 'PhonePe has not sent a final result yet. Keep this page open or check again in a few seconds. Do not pay a second time.',
    tone: 'pending',
    canRetry: false
  };
}

interface RequestOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

async function parseJson(response: Response): Promise<any> {
  try {
    return await response.json();
  } catch (error) {
    return null;
  }
}

/** Create a payment on the server and return a validated PhonePe checkout view. */
export async function createPhonePePayment(
  input: CreatePhonePePaymentInput,
  options: RequestOptions = {}
): Promise<PhonePePaymentView> {
  const fetchImpl = options.fetchImpl || fetch;
  const baseUrl = (options.baseUrl || getPhonePeApiBaseUrl()).replace(/\/+$/, '');
  const timeoutMs = 15000;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/api/v1/phonepe/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(input),
      signal: controller ? controller.signal : undefined
    });
  } catch (error) {
    if (timer) clearTimeout(timer);
    throw new PhonePeRequestError('PHONEPE_UNREACHABLE', 'Could not reach the payment server. Check your connection and try again.');
  }
  if (timer) clearTimeout(timer);

  const json = await parseJson(response);
  if (!response.ok || !json || json.success !== true || !json.payment) {
    const code = json && typeof json.code === 'string' ? json.code : 'PHONEPE_ERROR';
    const message = json && typeof json.error === 'string' ? json.error : 'Could not start the PhonePe payment. Please try again.';
    throw new PhonePeRequestError(code, message, response.status);
  }

  const payment = json.payment as PhonePePaymentView;
  if (payment.state === 'PENDING' && !isSafePhonePeRedirectUrl(payment.redirectUrl)) {
    throw new PhonePeRequestError('PHONEPE_UNSAFE_REDIRECT', 'The payment server returned an unexpected checkout address. Payment was not started.');
  }
  return payment;
}

/** Ask the backend for the authoritative payment state. */
export async function fetchPhonePePaymentStatus(
  merchantOrderId: string,
  options: RequestOptions = {}
): Promise<PhonePePaymentView> {
  if (!merchantOrderId) {
    throw new PhonePeRequestError('PHONEPE_INVALID_ORDER', 'Missing payment reference.');
  }
  const fetchImpl = options.fetchImpl || fetch;
  const baseUrl = (options.baseUrl || getPhonePeApiBaseUrl()).replace(/\/+$/, '');
  const encoded = encodeURIComponent(merchantOrderId);

  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/api/v1/phonepe/orders/${encoded}/status`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    });
  } catch (error) {
    throw new PhonePeRequestError('PHONEPE_UNREACHABLE', 'Could not reach the payment server to check the status.');
  }

  const json = await parseJson(response);
  if (!response.ok || !json || json.success !== true || !json.payment) {
    const code = json && typeof json.code === 'string' ? json.code : 'PHONEPE_ERROR';
    const message = json && typeof json.error === 'string' ? json.error : 'Could not load the payment status.';
    throw new PhonePeRequestError(code, message, response.status);
  }
  return json.payment as PhonePePaymentView;
}

/** Format paise as Indian rupees for display only. */
export function formatPaise(amountPaise: number): string {
  const rupees = Number(amountPaise || 0) / 100;
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(rupees);
  } catch (error) {
    return `₹${rupees.toFixed(2)}`;
  }
}
