/**
 * PhonePe orchestration service.
 *
 * Responsibilities:
 *  - Create a persisted payment attempt BEFORE calling PhonePe, then call
 *    /checkout/v2/pay with an amount computed server-side in paise.
 *  - Enforce the strict payment/refund state machines with compare-and-set SQL.
 *  - Verify and process webhooks idempotently (inbox row first, fast 2xx).
 *  - Reconcile stuck PENDING/INITIATED payments with the order status API.
 *  - Gate ERPNext sync strictly on a verified COMPLETED payment and make it
 *    idempotent (atomic claim per attempt; duplicate webhooks never double-sync).
 *  - Enforce one open refund per order; a failed refund is retried with a NEW
 *    merchantRefundId.
 */

const crypto = require('crypto');
const { PhonePeError, CODES } = require('./errors');
const { assertPhonePeConfig, assertRedirectConfig, buildRedirectUrl, isAllowedPhonePeRedirect } = require('./config');
const { webhookPayloadSchema } = require('./schemas');
const {
  PAYMENT_STATES,
  REFUND_STATES,
  transitionPayment,
  transitionRefund,
  normalizePhonePePaymentState,
  normalizePhonePeRefundState
} = require('./state-machine');
const { verifyWebhook, sha256Hex } = require('./webhook-auth');

const ERP_CLAIM_STALE_MS = 5 * 60 * 1000;
const OPEN_STATES = [PAYMENT_STATES.INITIATED, PAYMENT_STATES.CREATED, PAYMENT_STATES.PENDING];

const silentLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {}
};

function parseVendorExpiry(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  const ms = num > 1e12 ? num : num * 1000;
  return new Date(ms);
}

function randomToken(bytes = 5) {
  return crypto.randomBytes(bytes).toString('hex').toUpperCase();
}

/** Convert Date/ISO string/epoch value to epoch milliseconds (null when invalid). */
function toEpochMs(value) {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

class PhonePeService {
  /**
   * @param {object} options
   * @param {object} options.config PhonePe config
   * @param {object} options.client PhonePeClient-compatible object
   * @param {object} options.repository repository implementation
   * @param {Function} [options.resolveAmountPaise] async (items) => integer paise
   * @param {Function} [options.erpSync] async (attempt) => any
   * @param {Function} [options.notifyWhatsApp] async (attempt) => any
   * @param {object} [options.logger]
   * @param {Function} [options.now]
   */
  constructor({
    config,
    client,
    repository,
    resolveAmountPaise,
    erpSync,
    notifyWhatsApp,
    logger = silentLogger,
    now = () => new Date()
  }) {
    this.config = config;
    this.client = client;
    this.repository = repository;
    this.resolveAmountPaise = resolveAmountPaise || (async () => { throw new PhonePeError(CODES.NOT_CONFIGURED, 'Amount resolver is not configured', { httpStatus: 503 }); });
    this.erpSync = erpSync || null;
    this.notifyWhatsApp = notifyWhatsApp || null;
    this.logger = logger;
    this.now = now;
    this.pendingWork = new Set();
  }

  _iso(value) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  _track(promise) {
    const tracked = Promise.resolve(promise).catch((error) => {
      this.logger.error('PhonePe background task failed', { code: error && error.code, message: error && error.message });
    });
    this.pendingWork.add(tracked);
    tracked.finally(() => this.pendingWork.delete(tracked));
    return tracked;
  }

  /** Wait for queued webhook processing and completion side effects. */
  async flushPending() {
    while (this.pendingWork.size > 0) {
      await Promise.allSettled([...this.pendingWork]);
    }
  }

  toPublicStatus(attempt) {
    let state = 'PENDING';
    if (attempt.state === PAYMENT_STATES.COMPLETED) state = 'COMPLETED';
    else if (attempt.state === PAYMENT_STATES.FAILED) state = 'FAILED';
    else if (attempt.state === PAYMENT_STATES.EXPIRED) state = 'EXPIRED';
    return {
      merchantOrderId: attempt.merchantOrderId,
      orderId: attempt.orderId,
      phonepeOrderId: attempt.phonepeOrderId || null,
      state,
      amountPaise: attempt.amountPaise,
      currency: attempt.currency || 'INR',
      redirectUrl: state === 'PENDING' ? attempt.redirectUrl || null : null,
      failureReason: state === 'FAILED' ? attempt.failureReason || 'PAYMENT_FAILED' : null,
      expiresAt: this._iso(attempt.expiresAt),
      completedAt: this._iso(attempt.completedAt),
      updatedAt: this._iso(attempt.updatedAt)
    };
  }

  toPublicRefund(refund) {
    return {
      merchantRefundId: refund.merchantRefundId,
      merchantOrderId: refund.merchantOrderId,
      amountPaise: refund.amountPaise,
      state: refund.state,
      completedAt: this._iso(refund.completedAt),
      createdAt: this._iso(refund.createdAt)
    };
  }

  generateMerchantOrderId() {
    return `HD_${Date.now().toString(36).toUpperCase()}_${randomToken(4)}`;
  }

  generateRefundId() {
    return `RF_${Date.now().toString(36).toUpperCase()}_${randomToken(4)}`;
  }

  // -------------------------------------------------------------------------
  // Payment creation and status
  // -------------------------------------------------------------------------

  /**
   * Create (or resume) a payment for an order.
   * The amount is calculated by `resolveAmountPaise(items)` on the server.
   * Never accepts an amount from the caller.
   */
  async createPayment({ orderId, merchantOrderId, items, customer, paymentModeConfig }) {
    assertPhonePeConfig(this.config);
    assertRedirectConfig(this.config);

    if (!Array.isArray(items) || items.length === 0) {
      throw new PhonePeError(CODES.INVALID_INPUT, 'At least one item is required', { httpStatus: 400 });
    }
    const amountPaise = await this.resolveAmountPaise(items);
    if (!Number.isInteger(amountPaise) || amountPaise < 100) {
      throw new PhonePeError(CODES.INVALID_AMOUNT, 'Computed order amount is invalid (must be at least 100 paise)', {
        httpStatus: 400
      });
    }

    const effectiveOrderId = orderId || this.generateMerchantOrderId();
    const effectiveMerchantOrderId = merchantOrderId || this.generateMerchantOrderId();

    // 1. Persist BEFORE calling PhonePe (unique merchant_order_id = idempotent).
    const { attempt, created } = await this.repository.createPaymentAttempt({
      merchantOrderId: effectiveMerchantOrderId,
      orderId: effectiveOrderId,
      amountPaise,
      state: PAYMENT_STATES.INITIATED,
      customer: customer || null,
      items,
      source: 'api'
    });

    if (!created) {
      if (attempt.orderId !== effectiveOrderId || attempt.amountPaise !== amountPaise) {
        throw new PhonePeError(CODES.IDEMPOTENCY_CONFLICT, 'merchantOrderId is already used by a different order or amount', {
          httpStatus: 409
        });
      }
      if (attempt.state === PAYMENT_STATES.INITIATED) {
        // A previous create call may have timed out. Resolve with the status API
        // instead of blindly creating a second order.
        const resolved = await this._refreshAttemptWithVendor(attempt, 'create-retry');
        if (resolved.state === PAYMENT_STATES.INITIATED) {
          throw new PhonePeError(
            CODES.STATE_CONFLICT,
            'Payment creation is still pending with PhonePe. Poll the status endpoint with this merchantOrderId.',
            { httpStatus: 409 }
          );
        }
        return this.toPublicStatus(resolved);
      }
      // CREATED/PENDING (return the same checkout URL), or terminal (return state).
      return this.toPublicStatus(attempt);
    }

    // 2. Call PhonePe create payment (no blind retries; stable merchantOrderId).
    let redirectUrl;
    try {
      redirectUrl = buildRedirectUrl(this.config, effectiveMerchantOrderId);
      const createdPayment = await this.client.createPayment({
        merchantOrderId: effectiveMerchantOrderId,
        amount: amountPaise,
        expireAfter: this.config.defaultExpireAfterSeconds,
        redirectUrl,
        metaInfo: { orderId: effectiveOrderId },
        paymentModeConfig
      });

      if (!isAllowedPhonePeRedirect(this.config, createdPayment.redirectUrl)) {
        throw new PhonePeError(CODES.BAD_RESPONSE, 'PhonePe returned a redirect URL with an unexpected host', {
          httpStatus: 502
        });
      }

      const expiresAt = parseVendorExpiry(createdPayment.expireAt) || new Date(this.now().getTime() + this.config.defaultExpireAfterSeconds * 1000);
      const updated = await this.repository.transitionPaymentAttempt({
        merchantOrderId: effectiveMerchantOrderId,
        expectedStates: [PAYMENT_STATES.INITIATED],
        to: PAYMENT_STATES.CREATED,
        fields: {
          phonepeOrderId: createdPayment.orderId,
          redirectUrl: createdPayment.redirectUrl,
          expiresAt,
          rawLastResponse: createdPayment.raw
        }
      });
      if (!updated) {
        const latest = await this.repository.getPaymentAttemptByMerchantOrderId(effectiveMerchantOrderId);
        return this.toPublicStatus(latest);
      }
      return this.toPublicStatus(updated);
    } catch (error) {
      if (error instanceof PhonePeError && error.retryable) {
        // Outcome unknown (timeout/network/5xx). Keep INITIATED so reconciliation
        // and retries resolve it through the order status API.
        this.logger.warn('PhonePe create payment outcome is unknown; attempt kept INITIATED', {
          merchantOrderId: effectiveMerchantOrderId,
          code: error.code
        });
        throw error;
      }
      // Definite rejection: close the attempt as FAILED.
      await this.repository.transitionPaymentAttempt({
        merchantOrderId: effectiveMerchantOrderId,
        expectedStates: [PAYMENT_STATES.INITIATED],
        to: PAYMENT_STATES.FAILED,
        fields: { failureReason: (error && error.code) || 'CREATE_FAILED' }
      });
      throw error;
    }
  }

  /**
   * Apply a normalized target payment state with CAS and schedule side effects
   * only when the state actually changes to COMPLETED.
   */
  async _applyPaymentState(attempt, targetState, { source, raw, failureReason }) {
    if (!attempt) return { changed: false, attempt: null };
    let current = attempt;
    let move = transitionPayment(current.state, targetState);

    if (!move.changed) {
      return { changed: false, attempt: current };
    }

    const fields = {
      rawLastResponse: raw !== undefined ? raw : current.rawLastResponse,
      completedAt: targetState === PAYMENT_STATES.COMPLETED ? this.now() : null,
      failureReason: targetState === PAYMENT_STATES.FAILED ? failureReason || 'PAYMENT_FAILED' : null,
      source: source || current.source
    };

    let updated = await this.repository.transitionPaymentAttempt({
      merchantOrderId: current.merchantOrderId,
      expectedStates: [current.state],
      to: targetState,
      fields
    });

    if (!updated) {
      // Lost a race. Reload and decide from the latest persisted state.
      current = await this.repository.getPaymentAttemptByMerchantOrderId(current.merchantOrderId);
      if (!current) return { changed: false, attempt: null };
      move = transitionPayment(current.state, targetState);
      if (!move.changed) return { changed: false, attempt: current };
      updated = await this.repository.transitionPaymentAttempt({
        merchantOrderId: current.merchantOrderId,
        expectedStates: [current.state],
        to: targetState,
        fields
      });
      if (!updated) {
        return { changed: false, attempt: current };
      }
    }

    if (targetState === PAYMENT_STATES.COMPLETED) {
      this._track(this._runCompletionSideEffects(updated));
    }
    return { changed: true, attempt: updated };
  }

  async _applyRefundState(refund, targetState, { raw, source }) {
    if (!refund) return { changed: false, refund: null };
    const current = refund;
    const move = transitionRefund(current.state, targetState);
    if (!move.changed) return { changed: false, refund: current };

    let updated = await this.repository.transitionRefundAttempt({
      merchantRefundId: current.merchantRefundId,
      expectedStates: [current.state],
      to: targetState,
      fields: {
        rawLastResponse: raw !== undefined ? raw : current.rawLastResponse,
        completedAt: targetState === REFUND_STATES.COMPLETED ? this.now() : null
      }
    });
    if (!updated) {
      const latest = await this.repository.getRefundAttemptByRefundId(current.merchantRefundId);
      return { changed: false, refund: latest };
    }
    this.logger.info('PhonePe refund state updated', {
      merchantRefundId: updated.merchantRefundId,
      state: updated.state,
      source
    });
    return { changed: true, refund: updated };
  }

  async _refreshAttemptWithVendor(attempt, source) {
    assertPhonePeConfig(this.config);
    try {
      const status = await this.client.getOrderStatus(attempt.merchantOrderId);
      if (!this._vendorAmountMatches(attempt, status.amount)) {
        throw new PhonePeError(CODES.WEBHOOK_PAYLOAD_MISMATCH, 'PhonePe status amount does not match the payment attempt', {
          httpStatus: 502
        });
      }
      const applied = await this._applyPaymentState(attempt, status.state, {
        source,
        raw: status.raw,
        failureReason: status.raw && (status.raw.errorCode || status.raw.detailedErrorCode)
      });
      return applied.attempt || attempt;
    } catch (error) {
      if (error instanceof PhonePeError && error.code === CODES.NOT_CONFIGURED) throw error;
      this.logger.warn('PhonePe order status refresh failed', {
        merchantOrderId: attempt.merchantOrderId,
        code: error && error.code
      });
      return attempt;
    }
  }

  _vendorAmountMatches(attempt, vendorAmount) {
    if (vendorAmount === undefined || vendorAmount === null) return true;
    return Number(vendorAmount) === Number(attempt.amountPaise);
  }

  async getPaymentStatus(merchantOrderId, { refresh = true } = {}) {
    assertPhonePeConfig(this.config);
    let attempt = await this.repository.getPaymentAttemptByMerchantOrderId(merchantOrderId);
    if (!attempt) {
      throw new PhonePeError(CODES.ATTEMPT_NOT_FOUND, 'Payment not found for merchantOrderId', { httpStatus: 404 });
    }
    if (refresh && OPEN_STATES.includes(attempt.state)) {
      attempt = await this._refreshAttemptWithVendor(attempt, 'status');
      attempt = (await this.repository.getPaymentAttemptByMerchantOrderId(merchantOrderId)) || attempt;
    }
    return this.toPublicStatus(attempt);
  }

  // -------------------------------------------------------------------------
  // Completion side effects: ERPNext gate + WhatsApp notification
  // -------------------------------------------------------------------------

  async _runCompletionSideEffects(attempt) {
    try {
      await this._syncToErp(attempt);
    } catch (error) {
      this.logger.error('PhonePe ERP sync side effect error', { merchantOrderId: attempt.merchantOrderId });
    }
    if (this.notifyWhatsApp) {
      try {
        await this.notifyWhatsApp(attempt);
      } catch (error) {
        this.logger.warn('PhonePe WhatsApp notification failed', { merchantOrderId: attempt.merchantOrderId });
      }
    }
  }

  /**
   * ERPNext sync gate.
   * - Only runs when the persisted payment state is COMPLETED.
   * - Atomic claim per attempt (erp_synced_at NULL and claim free) makes it safe
   *   against duplicate webhooks and concurrent workers: sync runs at most once.
   */
  async _syncToErp(attempt) {
    if (!this.erpSync) return { synced: false, skipped: true, reason: 'no_adapter' };
    const nowDate = this.now();
    const claim = await this.repository.claimErpSync(attempt.merchantOrderId, {
      now: nowDate,
      staleClaimBefore: new Date(nowDate.getTime() - ERP_CLAIM_STALE_MS)
    });
    if (!claim) {
      return { synced: false, skipped: true, reason: 'not_completed_or_already_synced_or_claimed' };
    }
    try {
      const result = await this.erpSync(claim);
      await this.repository.markErpSynced(claim.id, nowDate);
      this.logger.info('PhonePe order ERP sync complete', { merchantOrderId: claim.merchantOrderId });
      return { synced: true, result };
    } catch (error) {
      await this.repository.releaseErpClaim(claim.id, (error && error.message) || 'ERP sync failed');
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Webhooks
  // -------------------------------------------------------------------------

  /**
   * Verify, store and enqueue a webhook. Returns immediately (fast 2xx) after
   * the inbox row is written. Processing runs asynchronously; duplicates are
   * detected by the unique event_key and acknowledged without side effects.
   */
  async handleWebhook({ headers, rawBody }) {
    verifyWebhook({ headers, rawBody, config: this.config });

    const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
    let json;
    try {
      json = rawText ? JSON.parse(rawText) : null;
    } catch (error) {
      throw new PhonePeError(CODES.WEBHOOK_INVALID_BODY, 'Webhook body is not valid JSON', { httpStatus: 400 });
    }
    const parsed = webhookPayloadSchema.safeParse(json);
    if (!parsed.success) {
      throw new PhonePeError(CODES.WEBHOOK_INVALID_BODY, 'Webhook body does not match the expected schema', {
        httpStatus: 400,
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
      });
    }

    const { event, payload } = parsed.data;
    const merchantOrderId = payload.merchantOrderId || payload.originalMerchantOrderId || null;
    const eventKey = sha256Hex(
      [event, String(merchantOrderId || ''), String(payload.state || ''), sha256Hex(rawText)].join('|')
    ).slice(0, 64);

    const inbox = await this.repository.insertWebhookEvent({
      eventKey,
      event,
      merchantOrderId: merchantOrderId ? String(merchantOrderId) : null,
      payload: parsed.data
    });

    if (!inbox.inserted) {
      return { accepted: true, duplicate: true, eventId: inbox.event && inbox.event.id };
    }

    // Acknowledge 2xx now; process state transitions and side effects async.
    const eventId = inbox.event.id;
    this._track(this.processWebhookEvent(eventId));
    return { accepted: true, duplicate: false, eventId };
  }

  async processWebhookEvent(eventId) {
    const eventRow = await this.repository.getWebhookEventById(eventId);
    if (!eventRow) return;
    if (eventRow.status === 'processed') return;

    try {
      const { event, payload } = eventRow.payload;

      if (event === 'checkout.order.completed' || event === 'checkout.order.failed') {
        await this._processOrderWebhook(event, payload);
      } else if (event === 'pg.refund.completed' || event === 'pg.refund.failed') {
        await this._processRefundWebhook(event, payload);
      } else {
        throw new PhonePeError(CODES.WEBHOOK_INVALID_BODY, `Unsupported webhook event: ${event}`, { httpStatus: 400 });
      }
      await this.repository.markWebhookEvent(eventId, { status: 'processed' });
    } catch (error) {
      this.logger.error('PhonePe webhook processing failed', {
        eventId,
        code: error && error.code,
        message: error && error.message
      });
      await this.repository.markWebhookEvent(eventId, {
        status: 'failed',
        error: (error && `${error.code || 'ERROR'}: ${error.message}`) || 'Unknown error'
      });
    }
  }

  async _processOrderWebhook(event, payload) {
    const isCompleted = event === 'checkout.order.completed';
    const merchantOrderId = payload.merchantOrderId;
    if (!merchantOrderId || typeof merchantOrderId !== 'string') {
      throw new PhonePeError(CODES.WEBHOOK_PAYLOAD_MISMATCH, 'Webhook payload has no merchantOrderId', { httpStatus: 400 });
    }
    const attempt = await this.repository.getPaymentAttemptByMerchantOrderId(merchantOrderId);
    if (!attempt) {
      throw new PhonePeError(CODES.ATTEMPT_NOT_FOUND, 'Webhook references an unknown merchantOrderId', { httpStatus: 404 });
    }

    if (this.config.merchantId) {
      if (!payload.merchantId || payload.merchantId !== this.config.merchantId) {
        throw new PhonePeError(CODES.WEBHOOK_PAYLOAD_MISMATCH, 'Webhook merchantId does not match this merchant', { httpStatus: 400 });
      }
    }

    const rawState = String(payload.state || '').toUpperCase();
    const expectedRawState = isCompleted ? 'COMPLETED' : 'FAILED';
    if (rawState !== expectedRawState) {
      throw new PhonePeError(CODES.WEBHOOK_PAYLOAD_MISMATCH, `Webhook event ${event} has conflicting state ${rawState || '(missing)'}`, {
        httpStatus: 400
      });
    }

    if (typeof payload.amount !== 'number' || !Number.isInteger(payload.amount)) {
      throw new PhonePeError(CODES.WEBHOOK_PAYLOAD_MISMATCH, 'Webhook payload has no integer amount in paise', { httpStatus: 400 });
    }
    if (payload.amount !== attempt.amountPaise) {
      throw new PhonePeError(CODES.WEBHOOK_PAYLOAD_MISMATCH, 'Webhook amount does not match the payment attempt', {
        httpStatus: 400,
        details: { expected: attempt.amountPaise, received: payload.amount }
      });
    }

    const targetState = isCompleted ? PAYMENT_STATES.COMPLETED : PAYMENT_STATES.FAILED;
    const normalizedFromVendor = normalizePhonePePaymentState(rawState);
    if (normalizedFromVendor !== targetState) {
      throw new PhonePeError(CODES.WEBHOOK_PAYLOAD_MISMATCH, 'Webhook state does not match its event type', { httpStatus: 400 });
    }

    await this._applyPaymentState(attempt, targetState, {
      source: 'webhook',
      raw: payload,
      failureReason: payload.errorCode || payload.detailedErrorCode || undefined
    });
  }

  async _processRefundWebhook(event, payload) {
    const isCompleted = event === 'pg.refund.completed';
    const merchantRefundId = payload.merchantRefundId;
    if (!merchantRefundId || typeof merchantRefundId !== 'string') {
      throw new PhonePeError(CODES.WEBHOOK_PAYLOAD_MISMATCH, 'Refund webhook has no merchantRefundId', { httpStatus: 400 });
    }
    const refund = await this.repository.getRefundAttemptByRefundId(merchantRefundId);
    if (!refund) {
      throw new PhonePeError(CODES.REFUND_NOT_FOUND, 'Refund webhook references an unknown merchantRefundId', { httpStatus: 404 });
    }

    const originalOrder = payload.originalMerchantOrderId || payload.merchantOrderId;
    if (originalOrder && originalOrder !== refund.merchantOrderId) {
      throw new PhonePeError(CODES.WEBHOOK_PAYLOAD_MISMATCH, 'Refund webhook order id does not match the refund', { httpStatus: 400 });
    }
    if (typeof payload.amount === 'number' && payload.amount !== refund.amountPaise) {
      throw new PhonePeError(CODES.WEBHOOK_PAYLOAD_MISMATCH, 'Refund webhook amount does not match the refund', { httpStatus: 400 });
    }

    const rawState = String(payload.state || '').toUpperCase();
    const expectedRawState = isCompleted ? 'COMPLETED' : 'FAILED';
    if (rawState !== expectedRawState) {
      throw new PhonePeError(CODES.WEBHOOK_PAYLOAD_MISMATCH, `Refund webhook event ${event} has conflicting state ${rawState || '(missing)'}`, {
        httpStatus: 400
      });
    }

    const targetState = normalizePhonePeRefundState(rawState);
    await this._applyRefundState(refund, targetState, { raw: payload, source: 'webhook' });
  }

  // -------------------------------------------------------------------------
  // Refunds
  // -------------------------------------------------------------------------

  async initiateRefund({ merchantOrderId, amountPaise, merchantRefundId, reason }) {
    assertPhonePeConfig(this.config);

    if (!Number.isInteger(amountPaise) || amountPaise < 100) {
      throw new PhonePeError(CODES.INVALID_AMOUNT, 'Refund amount must be an integer of at least 100 paise', { httpStatus: 400 });
    }
    const attempt = await this.repository.getPaymentAttemptByMerchantOrderId(merchantOrderId);
    if (!attempt) {
      throw new PhonePeError(CODES.ATTEMPT_NOT_FOUND, 'Payment not found for merchantOrderId', { httpStatus: 404 });
    }
    if (attempt.state !== PAYMENT_STATES.COMPLETED) {
      throw new PhonePeError(CODES.PAYMENT_NOT_COMPLETED, 'Only a COMPLETED payment can be refunded', { httpStatus: 409 });
    }

    const refundId = merchantRefundId || this.generateRefundId();

    const existing = await this.repository.getRefundAttemptByRefundId(refundId);
    if (existing) {
      if (existing.merchantOrderId !== merchantOrderId || existing.amountPaise !== amountPaise) {
        throw new PhonePeError(CODES.IDEMPOTENCY_CONFLICT, 'merchantRefundId is already used by a different refund request', {
          httpStatus: 409
        });
      }
      return this.toPublicRefund(existing);
    }

    // One open refund per order (also enforced by a partial unique index in SQL).
    if (await this.repository.openRefundAttemptExists(merchantOrderId)) {
      throw new PhonePeError(CODES.REFUND_IN_PROGRESS, 'A refund is already in progress for this payment', { httpStatus: 409 });
    }

    const reserved = await this.repository.sumReservedRefundPaise(merchantOrderId);
    if (reserved + amountPaise > attempt.amountPaise) {
      throw new PhonePeError(CODES.REFUND_EXCEEDS_PAYMENT, 'Refund total would exceed the original payment amount', {
        httpStatus: 409,
        details: { paidPaise: attempt.amountPaise, reservedPaise: reserved, requestedPaise: amountPaise }
      });
    }

    const created = await this.repository.createRefundAttempt({
      merchantRefundId: refundId,
      merchantOrderId,
      amountPaise,
      state: REFUND_STATES.PENDING,
      reason
    });
    if (!created) {
      const raced = await this.repository.getRefundAttemptByRefundId(refundId);
      if (raced && raced.merchantOrderId === merchantOrderId && raced.amountPaise === amountPaise) {
        return this.toPublicRefund(raced);
      }
      throw new PhonePeError(CODES.IDEMPOTENCY_CONFLICT, 'merchantRefundId conflict', { httpStatus: 409 });
    }

    try {
      const result = await this.client.refund({
        merchantRefundId: refundId,
        originalMerchantOrderId: merchantOrderId,
        amount: amountPaise
      });
      const updated = await this.repository.transitionRefundAttempt({
        merchantRefundId: refundId,
        expectedStates: [REFUND_STATES.PENDING],
        to: result.state,
        fields: {
          rawLastResponse: result.raw,
          completedAt: result.state === REFUND_STATES.COMPLETED ? this.now() : null
        }
      });
      return this.toPublicRefund(updated || (await this.repository.getRefundAttemptByRefundId(refundId)));
    } catch (error) {
      if (error instanceof PhonePeError && error.retryable) {
        // Outcome unknown: keep PENDING; reconciliation/webhook resolves it.
        this.logger.warn('PhonePe refund outcome is unknown; refund kept PENDING', { merchantRefundId: refundId, code: error.code });
        throw error;
      }
      await this.repository.transitionRefundAttempt({
        merchantRefundId: refundId,
        expectedStates: [REFUND_STATES.PENDING],
        to: REFUND_STATES.FAILED,
        fields: { rawLastResponse: error && error.details ? error.details : null }
      });
      throw error;
    }
  }

  async getRefundStatus(merchantRefundId, { refresh = true } = {}) {
    assertPhonePeConfig(this.config);
    let refund = await this.repository.getRefundAttemptByRefundId(merchantRefundId);
    if (!refund) {
      throw new PhonePeError(CODES.REFUND_NOT_FOUND, 'Refund not found', { httpStatus: 404 });
    }
    if (refresh && refund.state === REFUND_STATES.PENDING) {
      try {
        const status = await this.client.getRefundStatus(merchantRefundId);
        await this._applyRefundState(refund, status.state, { raw: status.raw, source: 'refund-status' });
        refund = (await this.repository.getRefundAttemptByRefundId(merchantRefundId)) || refund;
      } catch (error) {
        if (error instanceof PhonePeError && error.code === CODES.NOT_CONFIGURED) throw error;
        this.logger.warn('PhonePe refund status refresh failed', { merchantRefundId, code: error && error.code });
      }
    }
    return this.toPublicRefund(refund);
  }

  // -------------------------------------------------------------------------
  // Reconciliation
  // -------------------------------------------------------------------------

  /**
   * Scheduled reconciliation for stuck payments:
   *  - Checks PhonePe order status for stale INITIATED/CREATED/PENDING attempts.
   *  - Marks an attempt EXPIRED only when PhonePe explicitly reports PENDING
   *    (or the order does not exist for an INITIATED attempt) after expiry.
   *  - Retries ERP sync for COMPLETED attempts that are not yet synced.
   */
  async reconcile({ now, limit } = {}) {
    assertPhonePeConfig(this.config);
    const nowDate = now ? new Date(now) : this.now();
    const staleBefore = new Date(nowDate.getTime() - this.config.reconciliation.staleAfterMs);
    const batchSize = limit || this.config.reconciliation.batchSize;
    const summary = {
      checked: 0,
      completed: 0,
      failed: 0,
      expired: 0,
      errors: 0,
      pending: 0,
      erpSynced: 0,
      erpErrors: 0
    };

    const attempts = await this.repository.listAttemptsForReconciliation({ staleBefore, now: nowDate, limit: batchSize });
    for (const attempt of attempts) {
      summary.checked += 1;
      try {
        const status = await this.client.getOrderStatus(attempt.merchantOrderId);
        if (!this._vendorAmountMatches(attempt, status.amount)) {
          throw new PhonePeError(CODES.WEBHOOK_PAYLOAD_MISMATCH, 'PhonePe status amount does not match the payment attempt', { httpStatus: 502 });
        }
        const applied = await this._applyPaymentState(attempt, status.state, {
          source: 'reconcile',
          raw: status.raw,
          failureReason: status.raw && (status.raw.errorCode || status.raw.detailedErrorCode)
        });
        let latest = applied.attempt || attempt;
        if (applied.changed) {
          if (latest.state === PAYMENT_STATES.COMPLETED) summary.completed += 1;
          else if (latest.state === PAYMENT_STATES.FAILED) summary.failed += 1;
        }

        if (OPEN_STATES.includes(latest.state)) {
          const referenceExpiry = toEpochMs(latest.expiresAt) ||
            ((toEpochMs(latest.createdAt) || nowDate.getTime()) + this.config.defaultExpireAfterSeconds * 1000);
          const grace = this.config.reconciliation.expiryGraceMs;
          if (status.state === PAYMENT_STATES.PENDING && nowDate.getTime() > referenceExpiry + grace) {
            const expired = await this.repository.transitionPaymentAttempt({
              merchantOrderId: latest.merchantOrderId,
              expectedStates: [latest.state],
              to: PAYMENT_STATES.EXPIRED,
              fields: { rawLastResponse: status.raw, source: 'reconcile' }
            });
            if (expired) {
              summary.expired += 1;
              latest = expired;
            }
          }
        }
        if (OPEN_STATES.includes(latest.state)) summary.pending += 1;
      } catch (error) {
        // Only mark INITIATED attempts failed/expired when PhonePe says the order
        // is unknown and the attempt has outlived the order expiry window.
        const vendorUnknown = error instanceof PhonePeError && [400, 404].includes(error.vendorStatus);
        const referenceExpiry = (toEpochMs(attempt.createdAt) || nowDate.getTime()) +
          this.config.defaultExpireAfterSeconds * 1000;
        if (vendorUnknown && attempt.state === PAYMENT_STATES.INITIATED && nowDate.getTime() > referenceExpiry + this.config.reconciliation.expiryGraceMs) {
          const expired = await this.repository.transitionPaymentAttempt({
            merchantOrderId: attempt.merchantOrderId,
            expectedStates: [PAYMENT_STATES.INITIATED],
            to: PAYMENT_STATES.EXPIRED,
            fields: { source: 'reconcile' }
          });
          if (expired) summary.expired += 1;
        } else {
          summary.errors += 1;
          this.logger.warn('PhonePe reconciliation check failed', {
            merchantOrderId: attempt.merchantOrderId,
            code: error && error.code
          });
        }
      }
    }

    // Retry ERPNext sync for COMPLETED payments that have not synced yet.
    if (this.erpSync) {
      const pendingErp = await this.repository.listErpPending({
        staleClaimBefore: new Date(nowDate.getTime() - ERP_CLAIM_STALE_MS),
        limit: batchSize
      });
      for (const attempt of pendingErp) {
        try {
          const result = await this._syncToErp(attempt);
          if (result.synced) summary.erpSynced += 1;
        } catch (error) {
          summary.erpErrors += 1;
        }
      }
    }

    return summary;
  }
}

module.exports = { PhonePeService, parseVendorExpiry, ERP_CLAIM_STALE_MS };
