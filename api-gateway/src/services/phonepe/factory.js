/**
 * Dependency wiring for the PhonePe service inside the API gateway.
 * Nothing here reads secrets from client input; everything comes from env and
 * the gateway database connection.
 */

const { PhonePeError, CODES } = require('./errors');
const { loadPhonePeConfig, assertPhonePeConfig } = require('./config');
const { PhonePeClient } = require('./client');
const { TokenManager } = require('./token-manager');
const { KnexPhonePeRepository } = require('./repository');
const { PhonePeService } = require('./service');
const { logger } = require('../../utils/logger');

/**
 * Compute the order amount in paise on the server from catalog prices.
 * items: [{ productId, variantId?, quantity }]
 * Returns { amountPaise, lines } where lines carry title/price for receipts.
 */
async function resolveOrderAmountFromCatalog(db, items) {
  if (!db) {
    throw new PhonePeError(CODES.NOT_CONFIGURED, 'Catalog database is unavailable', { httpStatus: 503 });
  }
  const lines = [];
  let totalPaise = 0;

  for (const item of items) {
    let query = db('products')
      .select(
        'products.id as product_id',
        'products.title as product_title',
        'variants.id as variant_id',
        'variants.title as variant_title',
        'variants.price as price'
      )
      .leftJoin('product_variants as variants', 'products.id', 'variants.product_id')
      .where('products.id', item.productId);

    if (item.variantId) {
      query = query.where('variants.id', item.variantId);
    } else {
      query = query.orderBy('variants.created_at', 'asc');
    }
    const row = await query.first();

    if (!row || row.price === null || row.price === undefined) {
      throw new PhonePeError(CODES.INVALID_INPUT, 'Product or variant not found or has no price', {
        httpStatus: 400,
        details: { productId: item.productId, variantId: item.variantId || null }
      });
    }
    const unitRupees = Number(row.price);
    if (!Number.isFinite(unitRupees) || unitRupees <= 0) {
      throw new PhonePeError(CODES.INVALID_AMOUNT, 'Product has an invalid price', {
        httpStatus: 400,
        details: { productId: item.productId }
      });
    }
    const unitPaise = Math.round(unitRupees * 100);
    const linePaise = unitPaise * item.quantity;
    totalPaise += linePaise;
    lines.push({
      productId: row.product_id,
      variantId: row.variant_id || null,
      productTitle: row.product_title,
      variantTitle: row.variant_title || null,
      quantity: item.quantity,
      unitPricePaise: unitPaise,
      lineTotalPaise: linePaise
    });
  }

  return { amountPaise: totalPaise, lines };
}

/**
 * Resolve optional shared token cache from the gateway Redis manager. Falls back
 * to in-memory caching when Redis is not connected.
 */
function getSharedTokenCache() {
  try {
    const redisManager = require('../../config/redis');
    if (!redisManager || !redisManager.isConnected || !redisManager.client) return null;
    return {
      get: (key) => redisManager.client.get(key),
      set: (key, value, ttlSeconds) => redisManager.client.set(key, value, { EX: ttlSeconds }),
      del: (key) => redisManager.client.del(key)
    };
  } catch (error) {
    return null;
  }
}

/**
 * ERPNext sync adapter. Detailed gating and idempotency live in the service
 * (_syncToErp). The adapter only calls ERPNext when ERPNEXT_SYNC_ENABLED=true;
 * otherwise it reports "skipped" and the attempt is marked synced so the
 * reconciliation loop does not retry forever.
 */
function createErpSyncAdapter() {
  return async function erpSync(attempt) {
    if (process.env.ERPNEXT_SYNC_ENABLED !== 'true') {
      return { skipped: true, reason: 'ERPNEXT_SYNC_ENABLED is not true' };
    }
    const ErpNextService = require('../ErpNextService');
    const erpService = new ErpNextService();
    const customer = (attempt.customer && attempt.customer.name) || 'Guest';
    const items = (attempt.items || []).map((line) => ({
      item_code: line.productId,
      qty: line.quantity,
      rate: line.unitPricePaise ? line.unitPricePaise / 100 : undefined
    }));
    const result = await erpService.createSalesOrder({
      customer,
      items,
      transaction_date: new Date().toISOString().slice(0, 10),
      harsha_phonepe_order_id: attempt.merchantOrderId,
      harsha_phonepe_payment_id: attempt.phonepeOrderId || undefined,
      notes: `Paid online via PhonePe (${attempt.merchantOrderId})`
    });
    if (!result || result.success !== true) {
      throw new Error((result && result.error) || 'ERPNext sales order creation failed');
    }
    return result;
  };
}

/**
 * WhatsApp notification adapter. Disabled unless WHATSAPP_NOTIFY_URL is set;
 * the service treats notification failures as non-fatal.
 */
function createWhatsAppNotifier() {
  return async function notifyWhatsApp(attempt) {
    const url = process.env.WHATSAPP_NOTIFY_URL;
    if (!url) return { skipped: true };
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.WHATSAPP_NOTIFY_TOKEN ? { Authorization: `Bearer ${process.env.WHATSAPP_NOTIFY_TOKEN}` } : {})
      },
      body: JSON.stringify({
        merchantOrderId: attempt.merchantOrderId,
        orderId: attempt.orderId,
        amountPaise: attempt.amountPaise,
        customer: attempt.customer
      })
    });
    if (!response.ok) throw new Error(`WhatsApp notify failed with status ${response.status}`);
    return { sent: true };
  };
}

const singleton = {
  service: null,
  config: null
};

/**
 * Build (once) the PhonePe service from process.env and the gateway DB.
 * Throws PHONEPE_NOT_CONFIGURED (503) when server secrets are missing.
 */
function getPhonePeService({ env = process.env, db } = {}) {
  const config = loadPhonePeConfig(env);
  assertPhonePeConfig(config);

  const database = db || require('../../config/database').getApiGatewayDB();
  if (!database) {
    throw new PhonePeError(CODES.NOT_CONFIGURED, 'Database connection is unavailable', { httpStatus: 503 });
  }

  if (!singleton.service || singleton.config !== config || singleton.db !== database) {
    const tokenManager = new TokenManager({ config, kvStore: getSharedTokenCache() });
    const client = new PhonePeClient({ config, tokenManager });
    const repository = new KnexPhonePeRepository(database);
    const service = new PhonePeService({
      config,
      client,
      repository,
      logger,
      resolveAmountPaise: async (items) => (await resolveOrderAmountFromCatalog(database, items)).amountPaise,
      erpSync: createErpSyncAdapter(),
      notifyWhatsApp: createWhatsAppNotifier()
    });
    singleton.service = service;
    singleton.config = config;
    singleton.db = database;
  }
  return singleton.service;
}

function resetPhonePeServiceSingleton() {
  singleton.service = null;
  singleton.config = null;
  singleton.db = null;
}

module.exports = {
  resolveOrderAmountFromCatalog,
  createErpSyncAdapter,
  createWhatsAppNotifier,
  getPhonePeService,
  resetPhonePeServiceSingleton
};
