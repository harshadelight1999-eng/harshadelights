/**
 * PhonePe persistence.
 *
 * Two implementations of the same interface:
 *   - KnexPhonePeRepository: PostgreSQL via the gateway's Knex connection.
 *   - InMemoryPhonePeRepository: deterministic behaviour for unit/integration tests.
 *
 * Tables (migration 010_create_phonepe_tables.js):
 *   phonepe_payment_attempts, phonepe_refund_attempts, phonepe_webhook_events
 *
 * Concurrency guarantees live in SQL:
 *   - UNIQUE (merchant_order_id) on payment attempts (idempotent create)
 *   - UNIQUE (merchant_refund_id) and a partial UNIQUE (merchant_order_id)
 *     WHERE state = 'PENDING' on refund attempts (one open refund per order)
 *   - UNIQUE (event_key) on webhook events (duplicate webhook no-op)
 *   - compare-and-set transitions (UPDATE ... WHERE state IN expected)
 *   - atomic ERP claim (erp_synced_at IS NULL AND claim free)
 */

const crypto = require('crypto');
const { PhonePeError, CODES } = require('./errors');

const PAYMENT_COLUMNS = [
  'id',
  'merchant_order_id',
  'phonepe_order_id',
  'order_id',
  'amount_paise',
  'currency',
  'state',
  'redirect_url',
  'expires_at',
  'customer',
  'items',
  'meta',
  'raw_last_response',
  'failure_reason',
  'source',
  'completed_at',
  'erp_synced_at',
  'erp_sync_claimed_at',
  'erp_sync_attempts',
  'erp_sync_error',
  'created_at',
  'updated_at'
];

const REFUND_COLUMNS = [
  'id',
  'merchant_refund_id',
  'merchant_order_id',
  'amount_paise',
  'state',
  'reason',
  'raw_last_response',
  'completed_at',
  'created_at',
  'updated_at'
];

const WEBHOOK_COLUMNS = [
  'id',
  'event_key',
  'event',
  'merchant_order_id',
  'payload',
  'status',
  'error',
  'received_at',
  'processed_at'
];

function asDate(value) {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function normalizeAttemptRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    merchantOrderId: row.merchant_order_id,
    phonepeOrderId: row.phonepe_order_id,
    orderId: row.order_id,
    amountPaise: Number(row.amount_paise),
    currency: row.currency,
    state: row.state,
    redirectUrl: row.redirect_url,
    expiresAt: row.expires_at ? new Date(row.expires_at) : null,
    customer: typeof row.customer === 'string' ? JSON.parse(row.customer) : row.customer,
    items: typeof row.items === 'string' ? JSON.parse(row.items) : row.items,
    meta: typeof row.meta === 'string' ? JSON.parse(row.meta) : row.meta,
    rawLastResponse: typeof row.raw_last_response === 'string' ? JSON.parse(row.raw_last_response) : row.raw_last_response,
    failureReason: row.failure_reason,
    source: row.source,
    completedAt: row.completed_at ? new Date(row.completed_at) : null,
    erpSyncedAt: row.erp_synced_at ? new Date(row.erp_synced_at) : null,
    erpSyncClaimedAt: row.erp_sync_claimed_at ? new Date(row.erp_sync_claimed_at) : null,
    erpSyncAttempts: Number(row.erp_sync_attempts || 0),
    erpSyncError: row.erp_sync_error,
    createdAt: row.created_at ? new Date(row.created_at) : null,
    updatedAt: row.updated_at ? new Date(row.updated_at) : null
  };
}

function normalizeRefundRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    merchantRefundId: row.merchant_refund_id,
    merchantOrderId: row.merchant_order_id,
    amountPaise: Number(row.amount_paise),
    state: row.state,
    reason: row.reason,
    rawLastResponse: typeof row.raw_last_response === 'string' ? JSON.parse(row.raw_last_response) : row.raw_last_response,
    completedAt: row.completed_at ? new Date(row.completed_at) : null,
    createdAt: row.created_at ? new Date(row.created_at) : null,
    updatedAt: row.updated_at ? new Date(row.updated_at) : null
  };
}

function normalizeWebhookRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    eventKey: row.event_key,
    event: row.event,
    merchantOrderId: row.merchant_order_id,
    payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload,
    status: row.status,
    error: row.error,
    receivedAt: row.received_at ? new Date(row.received_at) : null,
    processedAt: row.processed_at ? new Date(row.processed_at) : null
  };
}

// ---------------------------------------------------------------------------
// Knex (PostgreSQL) implementation
// ---------------------------------------------------------------------------

class KnexPhonePeRepository {
  constructor(db, { now = () => new Date() } = {}) {
    if (!db) throw new PhonePeError(CODES.NOT_CONFIGURED, 'Database connection is unavailable', { httpStatus: 503 });
    this.db = db;
    this.now = now;
  }

  _attemptQuery() {
    return this.db('phonepe_payment_attempts').select(PAYMENT_COLUMNS);
  }

  async createPaymentAttempt(record) {
    const timestamp = this.now();
    const insert = {
      merchant_order_id: record.merchantOrderId,
      phonepe_order_id: record.phonepeOrderId || null,
      order_id: record.orderId,
      amount_paise: record.amountPaise,
      currency: record.currency || 'INR',
      state: record.state,
      redirect_url: record.redirectUrl || null,
      expires_at: record.expiresAt || null,
      customer: record.customer ? JSON.stringify(record.customer) : null,
      items: record.items ? JSON.stringify(record.items) : null,
      meta: record.meta ? JSON.stringify(record.meta) : null,
      source: record.source || 'api',
      created_at: timestamp,
      updated_at: timestamp
    };
    const inserted = await this.db('phonepe_payment_attempts')
      .insert(insert)
      .onConflict('merchant_order_id')
      .ignore()
      .returning(PAYMENT_COLUMNS);
    if (inserted && inserted.length > 0) {
      return { attempt: normalizeAttemptRow(inserted[0]), created: true };
    }
    const existing = await this._attemptQuery().where('merchant_order_id', record.merchantOrderId).first();
    return { attempt: normalizeAttemptRow(existing), created: false };
  }

  async getPaymentAttemptByMerchantOrderId(merchantOrderId) {
    const row = await this._attemptQuery().where('merchant_order_id', merchantOrderId).first();
    return normalizeAttemptRow(row);
  }

  async getPaymentAttemptById(id) {
    const row = await this._attemptQuery().where('id', id).first();
    return normalizeAttemptRow(row);
  }

  async getLatestPaymentAttemptByOrderId(orderId) {
    const row = await this._attemptQuery().where('order_id', orderId).orderBy('created_at', 'desc').first();
    return normalizeAttemptRow(row);
  }

  async setPaymentAttemptFields(merchantOrderId, fields) {
    const update = this._paymentFieldsToRow(fields);
    update.updated_at = this.now();
    const rows = await this.db('phonepe_payment_attempts')
      .where('merchant_order_id', merchantOrderId)
      .update(update)
      .returning(PAYMENT_COLUMNS);
    return normalizeAttemptRow(rows && rows[0]);
  }

  async transitionPaymentAttempt({ merchantOrderId, expectedStates, to, fields = {} }) {
    const update = { ...this._paymentFieldsToRow(fields), state: to, updated_at: this.now() };
    const rows = await this.db('phonepe_payment_attempts')
      .where('merchant_order_id', merchantOrderId)
      .whereIn('state', expectedStates)
      .update(update)
      .returning(PAYMENT_COLUMNS);
    return normalizeAttemptRow(rows && rows[0]);
  }

  _paymentFieldsToRow(fields) {
    const map = {
      phonepeOrderId: 'phonepe_order_id',
      redirectUrl: 'redirect_url',
      expiresAt: 'expires_at',
      rawLastResponse: 'raw_last_response',
      failureReason: 'failure_reason',
      completedAt: 'completed_at',
      customer: 'customer',
      items: 'items',
      meta: 'meta',
      source: 'source'
    };
    const out = {};
    for (const [key, value] of Object.entries(fields || {})) {
      const column = map[key];
      if (!column) continue;
      if ((column === 'raw_last_response' || column === 'customer' || column === 'items' || column === 'meta') && value !== null) {
        out[column] = typeof value === 'string' ? value : JSON.stringify(value);
      } else {
        out[column] = value;
      }
    }
    return out;
  }

  async listAttemptsForReconciliation({ staleBefore, now, limit = 50 }) {
    const nowDate = now ? new Date(now) : this.now();
    const rows = await this._attemptQuery()
      .whereIn('state', ['INITIATED', 'CREATED', 'PENDING'])
      .andWhere((qb) => {
        qb.where('updated_at', '<=', staleBefore).orWhere('expires_at', '<=', nowDate);
      })
      .orderBy('updated_at', 'asc')
      .limit(limit);
    return (rows || []).map(normalizeAttemptRow);
  }

  async claimErpSync(merchantOrderId, { now, staleClaimBefore }) {
    const nowDate = now ? new Date(now) : this.now();
    const rows = await this.db('phonepe_payment_attempts')
      .where('merchant_order_id', merchantOrderId)
      .where('state', 'COMPLETED')
      .whereNull('erp_synced_at')
      .andWhere((qb) => {
        qb.whereNull('erp_sync_claimed_at').orWhere('erp_sync_claimed_at', '<=', staleClaimBefore);
      })
      .update({ erp_sync_claimed_at: nowDate, erp_sync_error: null })
      .returning(PAYMENT_COLUMNS);
    return normalizeAttemptRow(rows && rows[0]);
  }

  async markErpSynced(attemptId, now) {
    const nowDate = now ? new Date(now) : this.now();
    const rows = await this.db('phonepe_payment_attempts')
      .where('id', attemptId)
      .update({ erp_synced_at: nowDate, erp_sync_claimed_at: null, erp_sync_error: null })
      .returning(PAYMENT_COLUMNS);
    return normalizeAttemptRow(rows && rows[0]);
  }

  async releaseErpClaim(attemptId, errorMessage) {
    const rows = await this.db('phonepe_payment_attempts')
      .where('id', attemptId)
      .update({
        erp_sync_claimed_at: null,
        erp_sync_error: String(errorMessage || 'ERP sync failed').slice(0, 500),
        erp_sync_attempts: this.db.raw('erp_sync_attempts + 1')
      })
      .returning(PAYMENT_COLUMNS);
    return normalizeAttemptRow(rows && rows[0]);
  }

  async listErpPending({ staleClaimBefore, limit = 50 }) {
    const rows = await this._attemptQuery()
      .where('state', 'COMPLETED')
      .whereNull('erp_synced_at')
      .andWhere((qb) => {
        qb.whereNull('erp_sync_claimed_at').orWhere('erp_sync_claimed_at', '<=', staleClaimBefore);
      })
      .orderBy('completed_at', 'asc')
      .limit(limit);
    return (rows || []).map(normalizeAttemptRow);
  }

  async createRefundAttempt({ merchantRefundId, merchantOrderId, amountPaise, state, reason }) {
    const timestamp = this.now();
    try {
      const rows = await this.db('phonepe_refund_attempts')
        .insert({
          merchant_refund_id: merchantRefundId,
          merchant_order_id: merchantOrderId,
          amount_paise: amountPaise,
          state,
          reason: reason || null,
          created_at: timestamp,
          updated_at: timestamp
        })
        .returning(REFUND_COLUMNS);
      return normalizeRefundRow(rows && rows[0]);
    } catch (error) {
      if (error && (error.code === '23505' || /unique|duplicate/i.test(String(error.message)))) {
        if (String(error.constraint || error.detail || error.message).includes('one_open_refund')) {
          throw new PhonePeError(CODES.REFUND_IN_PROGRESS, 'A refund is already in progress for this payment', {
            httpStatus: 409
          });
        }
        // Unique merchant_refund_id conflict: let caller read the existing row.
        return null;
      }
      throw error;
    }
  }

  async getRefundAttemptByRefundId(merchantRefundId) {
    const row = await this.db('phonepe_refund_attempts').select(REFUND_COLUMNS).where('merchant_refund_id', merchantRefundId).first();
    return normalizeRefundRow(row);
  }

  async getRefundAttemptsByOrderId(merchantOrderId) {
    const rows = await this.db('phonepe_refund_attempts')
      .select(REFUND_COLUMNS)
      .where('merchant_order_id', merchantOrderId)
      .orderBy('created_at', 'asc');
    return (rows || []).map(normalizeRefundRow);
  }

  async openRefundAttemptExists(merchantOrderId) {
    const row = await this.db('phonepe_refund_attempts')
      .where('merchant_order_id', merchantOrderId)
      .where('state', 'PENDING')
      .first();
    return Boolean(row);
  }

  async transitionRefundAttempt({ merchantRefundId, expectedStates, to, fields = {} }) {
    const update = {
      state: to,
      updated_at: this.now()
    };
    if (fields.rawLastResponse !== undefined) {
      update.raw_last_response = fields.rawLastResponse ? JSON.stringify(fields.rawLastResponse) : null;
    }
    if (fields.completedAt !== undefined) update.completed_at = fields.completedAt;
    const rows = await this.db('phonepe_refund_attempts')
      .where('merchant_refund_id', merchantRefundId)
      .whereIn('state', expectedStates)
      .update(update)
      .returning(REFUND_COLUMNS);
    return normalizeRefundRow(rows && rows[0]);
  }

  async sumReservedRefundPaise(merchantOrderId) {
    const result = await this.db('phonepe_refund_attempts')
      .where('merchant_order_id', merchantOrderId)
      .whereIn('state', ['PENDING', 'COMPLETED'])
      .sum('amount_paise as total')
      .first();
    return Number((result && result.total) || 0);
  }

  async insertWebhookEvent({ eventKey, event, merchantOrderId, payload }) {
    const inserted = await this.db('phonepe_webhook_events')
      .insert({
        event_key: eventKey,
        event,
        merchant_order_id: merchantOrderId || null,
        payload: payload ? JSON.stringify(payload) : null,
        status: 'received',
        received_at: this.now()
      })
      .onConflict('event_key')
      .ignore()
      .returning(WEBHOOK_COLUMNS);
    if (inserted && inserted.length > 0) {
      return { inserted: true, event: normalizeWebhookRow(inserted[0]) };
    }
    const existing = await this.db('phonepe_webhook_events').select(WEBHOOK_COLUMNS).where('event_key', eventKey).first();
    return { inserted: false, event: normalizeWebhookRow(existing) };
  }

  async getWebhookEventById(id) {
    const row = await this.db('phonepe_webhook_events').select(WEBHOOK_COLUMNS).where('id', id).first();
    return normalizeWebhookRow(row);
  }

  async markWebhookEvent(id, { status, error = null }) {
    const rows = await this.db('phonepe_webhook_events')
      .where('id', id)
      .update({
        status,
        error: error ? String(error).slice(0, 500) : null,
        processed_at: this.now()
      })
      .returning(WEBHOOK_COLUMNS);
    return normalizeWebhookRow(rows && rows[0]);
  }
}

// ---------------------------------------------------------------------------
// In-memory implementation (tests, local tooling)
// ---------------------------------------------------------------------------

class InMemoryPhonePeRepository {
  constructor({ now = () => new Date() } = {}) {
    this.now = now;
    this.attempts = new Map();
    this.refunds = new Map();
    this.refundOrderIndex = new Map(); // merchantOrderId -> [merchantRefundId]
    this.webhooks = new Map();
    this.webhookByKey = new Map();
    this.calls = [];
  }

  _clone(obj) {
    return obj ? JSON.parse(JSON.stringify(obj)) : obj;
  }

  _normalizeAttemptDates(attempt) {
    attempt.expiresAt = asDate(attempt.expiresAt);
    attempt.completedAt = asDate(attempt.completedAt);
    attempt.erpSyncedAt = asDate(attempt.erpSyncedAt);
    attempt.erpSyncClaimedAt = asDate(attempt.erpSyncClaimedAt);
    attempt.createdAt = asDate(attempt.createdAt);
    attempt.updatedAt = asDate(attempt.updatedAt);
    return attempt;
  }

  _normalizeRefundDates(refund) {
    refund.completedAt = asDate(refund.completedAt);
    refund.createdAt = asDate(refund.createdAt);
    refund.updatedAt = asDate(refund.updatedAt);
    return refund;
  }

  async createPaymentAttempt(record) {
    this.calls.push({ op: 'createPaymentAttempt', merchantOrderId: record.merchantOrderId });
    if (this.attempts.has(record.merchantOrderId)) {
      return { attempt: this._clone(this.attempts.get(record.merchantOrderId)), created: false };
    }
    const timestamp = this.now();
    const attempt = {
      id: crypto.randomUUID(),
      merchantOrderId: record.merchantOrderId,
      phonepeOrderId: record.phonepeOrderId || null,
      orderId: record.orderId,
      amountPaise: record.amountPaise,
      currency: record.currency || 'INR',
      state: record.state,
      redirectUrl: record.redirectUrl || null,
      expiresAt: asDate(record.expiresAt),
      customer: record.customer || null,
      items: record.items || null,
      meta: record.meta || null,
      rawLastResponse: null,
      failureReason: null,
      source: record.source || 'api',
      completedAt: null,
      erpSyncedAt: null,
      erpSyncClaimedAt: null,
      erpSyncAttempts: 0,
      erpSyncError: null,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.attempts.set(attempt.merchantOrderId, attempt);
    return { attempt: this._clone(attempt), created: true };
  }

  async getPaymentAttemptByMerchantOrderId(merchantOrderId) {
    return this._clone(this.attempts.get(merchantOrderId) || null);
  }

  async getPaymentAttemptById(id) {
    for (const attempt of this.attempts.values()) {
      if (attempt.id === id) return this._clone(attempt);
    }
    return null;
  }

  async getLatestPaymentAttemptByOrderId(orderId) {
    const list = [...this.attempts.values()]
      .filter((a) => a.orderId === orderId)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return this._clone(list[0] || null);
  }

  async setPaymentAttemptFields(merchantOrderId, fields) {
    const attempt = this.attempts.get(merchantOrderId);
    if (!attempt) return null;
    Object.assign(attempt, this._clone(fields), { updatedAt: this.now() });
    this._normalizeAttemptDates(attempt);
    return this._clone(attempt);
  }

  async transitionPaymentAttempt({ merchantOrderId, expectedStates, to, fields = {} }) {
    const attempt = this.attempts.get(merchantOrderId);
    if (!attempt || !expectedStates.includes(attempt.state)) return null;
    Object.assign(attempt, this._clone(fields), { state: to, updatedAt: this.now() });
    this._normalizeAttemptDates(attempt);
    return this._clone(attempt);
  }

  async listAttemptsForReconciliation({ staleBefore, now, limit = 50 }) {
    const nowDate = now ? new Date(now) : this.now();
    return [...this.attempts.values()]
      .filter((a) => ['INITIATED', 'CREATED', 'PENDING'].includes(a.state))
      .filter((a) => new Date(a.updatedAt) <= new Date(staleBefore) || (a.expiresAt && new Date(a.expiresAt) <= nowDate))
      .sort((a, b) => new Date(a.updatedAt) - new Date(b.updatedAt))
      .slice(0, limit)
      .map((a) => this._clone(a));
  }

  async claimErpSync(merchantOrderId, { now, staleClaimBefore }) {
    const attempt = this.attempts.get(merchantOrderId);
    if (!attempt) return null;
    if (attempt.state !== 'COMPLETED') return null;
    if (attempt.erpSyncedAt) return null;
    if (attempt.erpSyncClaimedAt && new Date(attempt.erpSyncClaimedAt) > new Date(staleClaimBefore)) return null;
    attempt.erpSyncClaimedAt = now ? new Date(now) : this.now();
    attempt.erpSyncError = null;
    return this._clone(attempt);
  }

  async markErpSynced(attemptId, now) {
    for (const attempt of this.attempts.values()) {
      if (attempt.id === attemptId) {
        attempt.erpSyncedAt = now ? new Date(now) : this.now();
        attempt.erpSyncClaimedAt = null;
        attempt.erpSyncError = null;
        return this._clone(attempt);
      }
    }
    return null;
  }

  async releaseErpClaim(attemptId, errorMessage) {
    for (const attempt of this.attempts.values()) {
      if (attempt.id === attemptId) {
        attempt.erpSyncClaimedAt = null;
        attempt.erpSyncError = String(errorMessage || 'ERP sync failed').slice(0, 500);
        attempt.erpSyncAttempts = (attempt.erpSyncAttempts || 0) + 1;
        return this._clone(attempt);
      }
    }
    return null;
  }

  async listErpPending({ staleClaimBefore, limit = 50 }) {
    return [...this.attempts.values()]
      .filter((a) => a.state === 'COMPLETED' && !a.erpSyncedAt)
      .filter((a) => !a.erpSyncClaimedAt || new Date(a.erpSyncClaimedAt) <= new Date(staleClaimBefore))
      .slice(0, limit)
      .map((a) => this._clone(a));
  }

  async createRefundAttempt({ merchantRefundId, merchantOrderId, amountPaise, state, reason }) {
    this.calls.push({ op: 'createRefundAttempt', merchantRefundId, merchantOrderId });
    const open = [...this.refunds.values()].find((r) => r.merchantOrderId === merchantOrderId && r.state === 'PENDING');
    if (open) {
      throw new PhonePeError(CODES.REFUND_IN_PROGRESS, 'A refund is already in progress for this payment', {
        httpStatus: 409
      });
    }
    if (this.refunds.has(merchantRefundId)) return null;
    const timestamp = this.now();
    const refund = {
      id: crypto.randomUUID(),
      merchantRefundId,
      merchantOrderId,
      amountPaise,
      state,
      reason: reason || null,
      rawLastResponse: null,
      completedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.refunds.set(merchantRefundId, refund);
    if (!this.refundOrderIndex.has(merchantOrderId)) this.refundOrderIndex.set(merchantOrderId, []);
    this.refundOrderIndex.get(merchantOrderId).push(merchantRefundId);
    return this._clone(refund);
  }

  async getRefundAttemptByRefundId(merchantRefundId) {
    return this._clone(this.refunds.get(merchantRefundId) || null);
  }

  async getRefundAttemptsByOrderId(merchantOrderId) {
    return (this.refundOrderIndex.get(merchantOrderId) || []).map((id) => this._clone(this.refunds.get(id)));
  }

  async openRefundAttemptExists(merchantOrderId) {
    return [...this.refunds.values()].some((r) => r.merchantOrderId === merchantOrderId && r.state === 'PENDING');
  }

  async transitionRefundAttempt({ merchantRefundId, expectedStates, to, fields = {} }) {
    const refund = this.refunds.get(merchantRefundId);
    if (!refund || !expectedStates.includes(refund.state)) return null;
    Object.assign(refund, this._clone(fields), { state: to, updatedAt: this.now() });
    this._normalizeRefundDates(refund);
    return this._clone(refund);
  }

  async sumReservedRefundPaise(merchantOrderId) {
    return [...this.refunds.values()]
      .filter((r) => r.merchantOrderId === merchantOrderId && ['PENDING', 'COMPLETED'].includes(r.state))
      .reduce((sum, r) => sum + r.amountPaise, 0);
  }

  async insertWebhookEvent({ eventKey, event, merchantOrderId, payload }) {
    if (this.webhookByKey.has(eventKey)) {
      const existing = this.webhooks.get(this.webhookByKey.get(eventKey));
      return { inserted: false, event: this._clone(existing) };
    }
    const row = {
      id: crypto.randomUUID(),
      eventKey,
      event,
      merchantOrderId: merchantOrderId || null,
      payload: payload || null,
      status: 'received',
      error: null,
      receivedAt: this.now(),
      processedAt: null
    };
    this.webhooks.set(row.id, row);
    this.webhookByKey.set(eventKey, row.id);
    return { inserted: true, event: this._clone(row) };
  }

  async getWebhookEventById(id) {
    return this._clone(this.webhooks.get(id) || null);
  }

  async markWebhookEvent(id, { status, error = null }) {
    const row = this.webhooks.get(id);
    if (!row) return null;
    row.status = status;
    row.error = error ? String(error).slice(0, 500) : null;
    row.processedAt = this.now();
    return this._clone(row);
  }
}

module.exports = {
  KnexPhonePeRepository,
  InMemoryPhonePeRepository,
  normalizeAttemptRow,
  normalizeRefundRow,
  normalizeWebhookRow
};
