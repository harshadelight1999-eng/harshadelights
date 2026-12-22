/**
 * Medusa v2 PhonePe payment provider adapter.
 *
 * Architecture: the API gateway is the single owner of PhonePe credentials,
 * state machine, webhook verification, refunds and ERPNext gating. This module
 * lets Medusa treat PhonePe as a payment provider without duplicating any of
 * that logic or storing PhonePe secrets in the Medusa service.
 *
 * Flow:
 *   Medusa checkout -> this provider -> api-gateway /api/v1/phonepe/*
 *     -> PhonePe Standard Checkout V2
 *
 * Configuration (server-side env only, never NEXT_PUBLIC_*):
 *   PHONEPE_GATEWAY_URL          e.g. http://api-gateway:3000
 *   PHONEPE_GATEWAY_API_KEY      gateway API key (X-API-Key) for server calls
 *   PHONEPE_PAYMENT_ENABLED      "true" to expose the provider (default true)
 *   PHONEPE_GATEWAY_TIMEOUT_MS   default 10000
 *
 * Registration example in ecommerce-backend/medusa-config.js (modules array):
 *   {
 *     resolve: '@medusajs/payment',
 *     options: {
 *       providers: [
 *         { resolve: './src/modules/phonepe', id: 'phonepe' }
 *       ]
 *     }
 *   }
 * and expose `phonepeProvider` from this module as the Medusa provider service.
 *
 * This file intentionally has no runtime dependencies beyond Node/global fetch
 * and no @medusajs imports, so it type-checks on its own. The method set and
 * return shapes follow the Medusa v2 AbstractPaymentProvider contract.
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

export interface PhonePeRefundView {
  merchantRefundId: string;
  merchantOrderId: string;
  amountPaise: number;
  state: 'PENDING' | 'COMPLETED' | 'FAILED';
  completedAt?: string | null;
  createdAt?: string | null;
}

export interface PhonePeOrderItem {
  productId: string;
  variantId?: string;
  quantity: number;
}

export interface PhonePeCustomer {
  name: string;
  phone: string;
  email?: string;
}

export interface PhonePeGatewayConfig {
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
  enabled: boolean;
}

export class PhonePeGatewayError extends Error {
  code: string;
  status: number;
  retryable: boolean;

  constructor(code: string, message: string, status = 502, retryable = false) {
    super(message);
    this.name = 'PhonePeGatewayError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

export function loadPhonePeGatewayConfig(env: Record<string, string | undefined>): PhonePeGatewayConfig {
  const rawTimeout = Number(env.PHONEPE_GATEWAY_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 1000 ? Math.min(rawTimeout, 60000) : 10000;
  const baseUrl = (env.PHONEPE_GATEWAY_URL || 'http://localhost:3000').replace(/\/+$/, '');
  return {
    baseUrl,
    apiKey: env.PHONEPE_GATEWAY_API_KEY || undefined,
    timeoutMs,
    enabled: env.PHONEPE_PAYMENT_ENABLED !== 'false'
  };
}

export function assertPhonePeGatewayConfig(config: PhonePeGatewayConfig): void {
  if (!config.enabled) {
    throw new PhonePeGatewayError('PHONEPE_DISABLED', 'PhonePe payments are disabled', 503);
  }
  let parsed: URL;
  try {
    parsed = new URL(config.baseUrl);
  } catch {
    throw new PhonePeGatewayError('PHONEPE_NOT_CONFIGURED', 'PHONEPE_GATEWAY_URL is invalid', 503);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new PhonePeGatewayError('PHONEPE_NOT_CONFIGURED', 'PHONEPE_GATEWAY_URL must be http(s)', 503);
  }
}

/** Client for the api-gateway PhonePe endpoints. */
export class PhonePeGatewayClient {
  private readonly config: PhonePeGatewayConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: PhonePeGatewayConfig, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    assertPhonePeGatewayConfig(this.config);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.config.baseUrl}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(this.config.apiKey ? { 'X-API-Key': this.config.apiKey } : {})
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
    } catch (error) {
      clearTimeout(timer);
      const aborted = error instanceof Error && error.name === 'AbortError';
      throw new PhonePeGatewayError(
        aborted ? 'PHONEPE_GATEWAY_TIMEOUT' : 'PHONEPE_GATEWAY_UNREACHABLE',
        aborted ? 'PhonePe gateway request timed out' : 'PhonePe gateway is unreachable',
        aborted ? 504 : 503,
        true
      );
    }
    clearTimeout(timer);

    let json: any = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    if (!response.ok || !json || json.success === false) {
      const code = (json && typeof json.code === 'string' && json.code) || 'PHONEPE_GATEWAY_ERROR';
      const message = (json && typeof json.error === 'string' && json.error) || `PhonePe gateway returned ${response.status}`;
      throw new PhonePeGatewayError(code, message, response.status, response.status >= 500 || response.status === 429);
    }
    return json as T;
  }

  /** Create a payment. The gateway computes the amount server-side from items. */
  async createPayment(input: {
    orderId?: string;
    merchantOrderId?: string;
    items: PhonePeOrderItem[];
    customer?: PhonePeCustomer;
  }): Promise<PhonePePaymentView> {
    const json = await this.request<{ success: true; payment: PhonePePaymentView }>('POST', '/api/v1/phonepe/orders', input);
    return json.payment;
  }

  /** Fetch the authoritative payment state from our backend (never from a redirect). */
  async getPaymentStatus(merchantOrderId: string): Promise<PhonePePaymentView> {
    const encoded = encodeURIComponent(merchantOrderId);
    const json = await this.request<{ success: true; payment: PhonePePaymentView }>(
      'GET',
      `/api/v1/phonepe/orders/${encoded}/status`
    );
    return json.payment;
  }

  /** Admin-only endpoint; requires a gateway API key with admin rights. */
  async refund(input: {
    merchantOrderId: string;
    amountPaise: number;
    merchantRefundId?: string;
    reason?: string;
  }): Promise<PhonePeRefundView> {
    const json = await this.request<{ success: true; refund: PhonePeRefundView }>('POST', '/api/v1/phonepe/refunds', input);
    return json.refund;
  }
}

// ---- Medusa v2 payment provider shape --------------------------------------

export interface MedusaPaymentSessionInput {
  amount: number; // Medusa passes the major-unit amount; PhonePe uses paise.
  currency_code?: string;
  data?: Record<string, unknown>;
  context?: Record<string, unknown>;
}

export interface MedusaPaymentSessionData {
  id: string;
  data: Record<string, unknown>;
}

export interface MedusaAuthorizeResult {
  status: 'authorized' | 'pending' | 'requires_more' | 'error';
  data: Record<string, unknown>;
  error?: string;
}

function currencyToPaise(amount: number, currencyCode = 'inr'): number {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new PhonePeGatewayError('PHONEPE_INVALID_AMOUNT', 'Payment amount must be a positive number', 400);
  }
  if (currencyCode.toLowerCase() !== 'inr') {
    throw new PhonePeGatewayError('PHONEPE_UNSUPPORTED_CURRENCY', 'PhonePe supports INR only', 400);
  }
  return Math.round(amount * 100);
}

/**
 * Structural Medusa v2 payment provider.
 * Sessions store only our merchantOrderId and the returned checkout URL.
 */
export class PhonePeMedusaPaymentProvider {
  static readonly identifier = 'phonepe';

  private readonly client: PhonePeGatewayClient;

  constructor(client: PhonePeGatewayClient) {
    this.client = client;
  }

  /** Start a payment attempt for a Medusa cart/session. */
  async initiatePayment(input: MedusaPaymentSessionInput): Promise<MedusaPaymentSessionData> {
    const context = (input.context || {}) as {
      orderId?: string;
      items?: PhonePeOrderItem[];
      customer?: PhonePeCustomer;
      merchantOrderId?: string;
    };
    const data = (input.data || {}) as { merchantOrderId?: string };
    if (!Array.isArray(context.items) || context.items.length === 0) {
      throw new PhonePeGatewayError(
        'PHONEPE_ITEMS_REQUIRED',
        'PhonePe initiation needs cart items so the gateway can price the order on the server',
        400
      );
    }
    // Medusa already validates the cart total; the gateway recomputes it from
    // catalog prices and rejects mismatches by design. Amount is passed only as
    // a sanity log field, never trusted for charging.
    currencyToPaise(input.amount, input.currency_code);

    const payment = await this.client.createPayment({
      orderId: context.orderId,
      merchantOrderId: data.merchantOrderId || context.merchantOrderId,
      items: context.items,
      customer: context.customer
    });

    return {
      id: payment.merchantOrderId,
      data: {
        merchantOrderId: payment.merchantOrderId,
        orderId: payment.orderId,
        phonepeOrderId: payment.phonepeOrderId || null,
        state: payment.state,
        amountPaise: payment.amountPaise,
        redirectUrl: payment.redirectUrl || null,
        expiresAt: payment.expiresAt || null
      }
    };
  }

  /** Check status; complete only when the backend confirms COMPLETED. */
  async authorizePayment(sessionData: Record<string, unknown>): Promise<MedusaAuthorizeResult> {
    const merchantOrderId = String(sessionData.merchantOrderId || '');
    if (!merchantOrderId) {
      return { status: 'error', data: {}, error: 'Missing merchantOrderId in payment session' };
    }
    const payment = await this.client.getPaymentStatus(merchantOrderId);
    if (payment.state === 'COMPLETED') {
      return {
        status: 'authorized',
        data: {
          ...sessionData,
          state: payment.state,
          amountPaise: payment.amountPaise,
          completedAt: payment.completedAt || null
        }
      };
    }
    if (payment.state === 'PENDING') {
      return { status: 'pending', data: { ...sessionData, state: payment.state } };
    }
    return {
      status: 'error',
      data: { ...sessionData, state: payment.state },
      error: payment.failureReason || `PhonePe payment ${payment.state.toLowerCase()}`
    };
  }

  /** PhonePe captures on successful completion; verify again before capture. */
  async capturePayment(sessionData: Record<string, unknown>): Promise<MedusaAuthorizeResult> {
    return this.authorizePayment(sessionData);
  }

  async refundPayment(
    sessionData: Record<string, unknown>,
    refundAmount: number
  ): Promise<{ data: Record<string, unknown> }> {
    const merchantOrderId = String(sessionData.merchantOrderId || '');
    if (!merchantOrderId) {
      throw new PhonePeGatewayError('PHONEPE_INVALID_INPUT', 'Missing merchantOrderId for refund', 400);
    }
    const refund = await this.client.refund({
      merchantOrderId,
      amountPaise: currencyToPaise(refundAmount),
      merchantRefundId: (sessionData.merchantRefundId as string | undefined) || undefined
    });
    return { data: { ...sessionData, refund } };
  }

  async retrievePayment(sessionData: Record<string, unknown>): Promise<Record<string, unknown>> {
    const merchantOrderId = String(sessionData.merchantOrderId || '');
    if (!merchantOrderId) return { ...sessionData };
    const payment = await this.client.getPaymentStatus(merchantOrderId);
    return { ...sessionData, state: payment.state, amountPaise: payment.amountPaise };
  }

  /**
   * Webhooks are verified and processed by the api-gateway webhook route, which
   * returns Medusa an action hint derived from our stored attempt state only.
   */
  async getWebhookActionAndData(payload: { data: Record<string, unknown> }): Promise<{
    action: 'not_supported' | 'authorized' | 'failed';
    data?: Record<string, unknown>;
  }> {
    const merchantOrderId = payload && payload.data && typeof payload.data.merchantOrderId === 'string'
      ? payload.data.merchantOrderId
      : '';
    if (!merchantOrderId) return { action: 'not_supported' };
    const result = await this.authorizePayment({ merchantOrderId });
    if (result.status === 'authorized') {
      return { action: 'authorized', data: { session_id: merchantOrderId, amount: result.data.amountPaise } };
    }
    if (result.status === 'error') {
      return { action: 'failed', data: { session_id: merchantOrderId } };
    }
    return { action: 'not_supported' };
  }
}

/** Provider factory used by medusa-config / the Medusa provider loader. */
export function createPhonePeProvider(env?: Record<string, string | undefined>): PhonePeMedusaPaymentProvider {
  const runtime = (globalThis as any).process;
  const source = env || ((runtime && runtime.env) || {}) as Record<string, string | undefined>;
  const config = loadPhonePeGatewayConfig(source);
  return new PhonePeMedusaPaymentProvider(new PhonePeGatewayClient(config));
}
