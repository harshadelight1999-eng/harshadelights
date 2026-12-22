/**
 * Typed errors for the PhonePe Payment Gateway integration.
 * Every error carries a stable machine-readable code and an HTTP status hint.
 */

class PhonePeError extends Error {
  /**
   * @param {string} code stable error code, e.g. PHONEPE_HTTP_ERROR
   * @param {string} message safe message (never contains secrets or tokens)
   * @param {object} [options]
   * @param {number} [options.httpStatus=502] HTTP status the API should return
   * @param {boolean} [options.retryable=false] true only for transient failures
   * @param {number} [options.vendorStatus] HTTP status returned by PhonePe
   * @param {string} [options.vendorCode] PhonePe response code, if any
   * @param {object} [options.details] extra non-secret details for logs/tests
   */
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'PhonePeError';
    this.code = code;
    this.httpStatus = options.httpStatus || 502;
    this.retryable = Boolean(options.retryable);
    this.vendorStatus = options.vendorStatus;
    this.vendorCode = options.vendorCode;
    this.details = options.details;
  }
}

const CODES = Object.freeze({
  NOT_CONFIGURED: 'PHONEPE_NOT_CONFIGURED',
  INVALID_INPUT: 'PHONEPE_INVALID_INPUT',
  INVALID_AMOUNT: 'PHONEPE_INVALID_AMOUNT',
  IDEMPOTENCY_CONFLICT: 'PHONEPE_IDEMPOTENCY_CONFLICT',
  ATTEMPT_NOT_FOUND: 'PHONEPE_PAYMENT_NOT_FOUND',
  INVALID_TRANSITION: 'PHONEPE_INVALID_STATE_TRANSITION',
  STATE_CONFLICT: 'PHONEPE_STATE_CONFLICT',
  ATTEMPT_NOT_PAYABLE: 'PHONEPE_PAYMENT_NOT_PAYABLE',
  PAYMENT_NOT_COMPLETED: 'PHONEPE_PAYMENT_NOT_COMPLETED',
  REFUND_EXCEEDS_PAYMENT: 'PHONEPE_REFUND_EXCEEDS_PAYMENT',
  REFUND_IN_PROGRESS: 'PHONEPE_REFUND_IN_PROGRESS',
  REFUND_NOT_FOUND: 'PHONEPE_REFUND_NOT_FOUND',
  WEBHOOK_AUTH_FAILED: 'PHONEPE_WEBHOOK_AUTH_FAILED',
  WEBHOOK_AUTH_NOT_CONFIGURED: 'PHONEPE_WEBHOOK_AUTH_NOT_CONFIGURED',
  WEBHOOK_HMAC_NOT_CONFIRMED: 'PHONEPE_WEBHOOK_HMAC_NOT_CONFIRMED',
  WEBHOOK_INVALID_BODY: 'PHONEPE_WEBHOOK_INVALID_BODY',
  WEBHOOK_PAYLOAD_MISMATCH: 'PHONEPE_WEBHOOK_PAYLOAD_MISMATCH',
  VENDOR_AUTH_ERROR: 'PHONEPE_VENDOR_AUTH_ERROR',
  VENDOR_REJECTED: 'PHONEPE_VENDOR_REJECTED',
  HTTP_ERROR: 'PHONEPE_HTTP_ERROR',
  TIMEOUT: 'PHONEPE_TIMEOUT',
  NETWORK_ERROR: 'PHONEPE_NETWORK_ERROR',
  BAD_RESPONSE: 'PHONEPE_BAD_RESPONSE'
});

module.exports = { PhonePeError, CODES };
