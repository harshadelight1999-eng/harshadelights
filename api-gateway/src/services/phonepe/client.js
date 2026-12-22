/**
 * PhonePe Standard Checkout V2 HTTP client.
 *
 * Endpoints (selected by PHONEPE_ENV, see config.js):
 *   POST {apiBaseUrl}/checkout/v2/pay
 *   GET  {apiBaseUrl}/checkout/v2/order/{merchantOrderId}/status
 *   POST {apiBaseUrl}/payments/v2/refund
 *   GET  {apiBaseUrl}/payments/v2/refund/{merchantRefundId}/status
 *
 * Headers: Content-Type: application/json, Authorization: O-Bearer <token>
 *
 * Retry policy:
 *   - Token, order status and refund status (idempotent reads) retry transient
 *     failures: network error, timeout, HTTP 408/429/5xx, with backoff.
 *   - Create payment and refund (non-idempotent writes) are NEVER retried
 *     automatically. A timed-out create keeps its stable merchantOrderId and
 *     the caller resolves it with the order status endpoint.
 *   - A 401 invalidates the cached token and the request is repeated once
 *     with a fresh token.
 */

const { PhonePeError, CODES } = require('./errors');
const {
  createPaymentRequestSchema,
  createPaymentResponseSchema,
  orderStatusResponseSchema,
  refundRequestSchema,
  refundStatusResponseSchema
} = require('./schemas');
const {
  normalizePhonePePaymentState,
  normalizePhonePeRefundState
} = require('./state-machine');
const { TokenManager, isTransientStatus } = require('./token-manager');

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function zodToPhonePeError(error, fallbackCode) {
  const details = (error.issues || []).map((issue) => ({
    field: issue.path.join('.'),
    message: issue.message
  }));
  const isAmount = details.some((d) => d.field === 'amount' && /paise/.test(d.message));
  return new PhonePeError(
    isAmount ? CODES.INVALID_AMOUNT : fallbackCode,
    'Invalid PhonePe input',
    { httpStatus: 400, details }
  );
}

function unwrapVendorPayload(json) {
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    if (typeof json.success === 'boolean' && json.success === false) {
      return json;
    }
    if (json.data && typeof json.data === 'object' && !Array.isArray(json.data)) {
      // Keep top-level flags available next to data fields.
      return { ...json.data, _meta: { code: json.code, message: json.message } };
    }
  }
  return json;
}

class PhonePeClient {
  /**
   * @param {object} options
   * @param {object} options.config PhonePe config
   * @param {TokenManager} [options.tokenManager]
   * @param {Function} [options.fetchImpl]
   * @param {Function} [options.now]
   * @param {Function} [options.sleep]
   */
  constructor({ config, tokenManager, fetchImpl, now = () => Date.now(), sleep = defaultSleep }) {
    this.config = config;
    this.fetchImpl = fetchImpl || global.fetch;
    this.now = now;
    this.sleep = sleep;
    this.tokenManager = tokenManager || new TokenManager({ config, fetchImpl: this.fetchImpl, now, sleep });
  }

  async _request({ method, path, body, idempotent = false, schema, normalize }) {
    let token = await this.tokenManager.getToken();
    const maxAttempts = idempotent ? this.config.maxRetries + 1 : 1;
    let authRetried = false;
    let lastError = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
      let response;
      let text;
      try {
        response = await this.fetchImpl(`${this.config.apiBaseUrl}${path}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `O-Bearer ${token}`
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal
        });
        text = await response.text();
      } catch (error) {
        clearTimeout(timer);
        const aborted = error && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
        const wrapped = new PhonePeError(
          aborted ? CODES.TIMEOUT : CODES.NETWORK_ERROR,
          aborted
            ? `PhonePe ${method} request timed out`
            : `PhonePe ${method} request failed (network)`,
          { httpStatus: aborted ? 504 : 503, retryable: true, details: { path } }
        );
        if (idempotent && attempt < maxAttempts - 1) {
          lastError = wrapped;
          await this.sleep(this.config.retryBaseDelayMs * 2 ** attempt);
          continue;
        }
        throw wrapped;
      }
      clearTimeout(timer);

      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch (error) {
        json = null;
      }

      if (response.status === 401 && !authRetried) {
        // Token rejected: get a fresh one once and repeat the same request.
        authRetried = true;
        this.tokenManager.invalidate();
        token = await this.tokenManager.getToken();
        attempt -= 1;
        continue;
      }

      if (!response.ok) {
        const transient = isTransientStatus(response.status);
        const vendorCode = json && typeof json === 'object' ? json.code || json.error : undefined;
        const vendorMessage = json && typeof json === 'object' ? json.message : undefined;
        const wrapped = new PhonePeError(
          response.status === 401
            ? CODES.VENDOR_AUTH_ERROR
            : response.status >= 400 && response.status < 500
              ? CODES.VENDOR_REJECTED
              : CODES.HTTP_ERROR,
          `PhonePe ${method} ${path.split('?')[0]} failed with status ${response.status}${vendorCode ? ` (${vendorCode})` : ''}`,
          {
            httpStatus: response.status === 401 ? 502 : 502,
            retryable: transient,
            vendorStatus: response.status,
            vendorCode,
            details: { vendorMessage: typeof vendorMessage === 'string' ? vendorMessage : undefined }
          }
        );
        if (idempotent && transient && attempt < maxAttempts - 1) {
          lastError = wrapped;
          await this.sleep(this.config.retryBaseDelayMs * 2 ** attempt);
          continue;
        }
        throw wrapped;
      }

      const payload = unwrapVendorPayload(json);
      if (payload && typeof payload === 'object' && payload.success === false) {
        throw new PhonePeError(
          CODES.VENDOR_REJECTED,
          `PhonePe rejected the request: ${payload.code || 'UNKNOWN'}`,
          {
            httpStatus: 502,
            vendorCode: payload.code,
            details: { vendorMessage: payload.message }
          }
        );
      }

      const parsed = schema.safeParse(payload);
      if (!parsed.success) {
        throw new PhonePeError(CODES.BAD_RESPONSE, `Unexpected PhonePe ${method} response shape`, {
          httpStatus: 502,
          details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }
        });
      }

      return normalize ? normalize(parsed.data) : parsed.data;
    }

    throw lastError || new PhonePeError(CODES.NETWORK_ERROR, `PhonePe ${method} request failed`, { httpStatus: 503 });
  }

  /**
   * Create a PhonePe order. No automatic retry: the caller must persist the
   * attempt first and, after a timeout, resolve it with getOrderStatus() using
   * the same merchantOrderId.
   */
  async createPayment(input) {
    const parsedInput = createPaymentRequestSchema.safeParse(input);
    if (!parsedInput.success) {
      throw zodToPhonePeError(parsedInput.error, CODES.INVALID_INPUT);
    }
    const req = parsedInput.data;

    const paymentFlow = {
      type: 'PG_CHECKOUT',
      merchantUrls: { redirectUrl: req.redirectUrl }
    };
    if (req.paymentModeConfig) {
      paymentFlow.paymentModeConfig = req.paymentModeConfig;
    }
    const body = {
      merchantOrderId: req.merchantOrderId,
      amount: req.amount,
      expireAfter: req.expireAfter,
      paymentFlow
    };
    if (req.metaInfo) body.metaInfo = req.metaInfo;

    return this._request({
      method: 'POST',
      path: '/checkout/v2/pay',
      body,
      idempotent: false,
      schema: createPaymentResponseSchema,
      normalize: (data) => ({
        orderId: data.orderId,
        state: normalizePhonePePaymentState(data.state || 'PENDING'),
        redirectUrl: data.redirectUrl,
        expireAt: data.expireAt,
        raw: data
      })
    });
  }

  async getOrderStatus(merchantOrderId) {
    const id = String(merchantOrderId || '');
    if (!/^[A-Za-z0-9_-]{1,63}$/.test(id)) {
      throw new PhonePeError(CODES.INVALID_INPUT, 'Invalid merchantOrderId', { httpStatus: 400 });
    }
    return this._request({
      method: 'GET',
      path: `/checkout/v2/order/${encodeURIComponent(id)}/status`,
      idempotent: true,
      schema: orderStatusResponseSchema,
      normalize: (data) => ({
        orderId: data.orderId,
        state: normalizePhonePePaymentState(data.state),
        rawState: data.state,
        amount: data.amount,
        expireAt: data.expireAt,
        raw: data
      })
    });
  }

  /** Refund (full or partial). No automatic retry; use a new merchantRefundId for a new try. */
  async refund(input) {
    const parsedInput = refundRequestSchema.safeParse(input);
    if (!parsedInput.success) {
      throw zodToPhonePeError(parsedInput.error, CODES.INVALID_INPUT);
    }
    const req = parsedInput.data;
    return this._request({
      method: 'POST',
      path: '/payments/v2/refund',
      body: req,
      idempotent: false,
      schema: refundStatusResponseSchema,
      normalize: (data) => ({
        merchantRefundId: data.merchantRefundId,
        originalMerchantOrderId: data.originalMerchantOrderId,
        amount: data.amount,
        state: normalizePhonePeRefundState(data.state),
        rawState: data.state,
        raw: data
      })
    });
  }

  async getRefundStatus(merchantRefundId) {
    const id = String(merchantRefundId || '');
    if (!/^[A-Za-z0-9_-]{1,63}$/.test(id)) {
      throw new PhonePeError(CODES.INVALID_INPUT, 'Invalid merchantRefundId', { httpStatus: 400 });
    }
    return this._request({
      method: 'GET',
      path: `/payments/v2/refund/${encodeURIComponent(id)}/status`,
      idempotent: true,
      schema: refundStatusResponseSchema,
      normalize: (data) => ({
        merchantRefundId: data.merchantRefundId,
        originalMerchantOrderId: data.originalMerchantOrderId,
        amount: data.amount,
        state: normalizePhonePeRefundState(data.state),
        rawState: data.state,
        raw: data
      })
    });
  }
}

module.exports = { PhonePeClient, unwrapVendorPayload };
