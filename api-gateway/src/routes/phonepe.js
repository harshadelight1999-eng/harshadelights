/**
 * PhonePe Payment Gateway routes (Standard Checkout V2).
 *
 * Mounted at /api/v1/phonepe:
 *   POST /orders                          create payment (amount computed server-side)
 *   GET  /orders/:merchantOrderId/status  payment status (never trusts query params)
 *   POST /refunds                         admin only, full or partial refund
 *   GET  /refunds/:merchantRefundId       admin only, refund status
 *   POST /webhook                         PhonePe webhook (Basic/SHA256 verified, fail closed)
 *
 * The webhook route is also mounted directly in server.js before the global
 * rate limiter so PhonePe is never throttled on callbacks.
 */

const express = require('express');
const { PhonePeError, CODES } = require('../services/phonepe/errors');
const {
  createOrderBodySchema,
  createRefundBodySchema,
  statusParamsSchema,
  merchantRefSchema
} = require('../services/phonepe/schemas');
const { getPhonePeService } = require('../services/phonepe/factory');
const { logger: appLogger } = require('../utils/logger');

function validationError(error) {
  return new PhonePeError(CODES.INVALID_INPUT, 'Invalid request data', {
    httpStatus: 400,
    details: error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message }))
  });
}

function sendError(res, error, logger) {
  if (error instanceof PhonePeError) {
    const status = error.httpStatus || 502;
    return res.status(status).json({
      success: false,
      error: error.message,
      code: error.code,
      details: error.details
    });
  }
  (logger || appLogger).error('Unexpected PhonePe route error', { message: error && error.message });
  return res.status(500).json({
    success: false,
    error: 'Internal server error',
    code: 'INTERNAL_SERVER_ERROR'
  });
}

function defaultAdminGuard() {
  try {
    const authMiddleware = require('../middleware/auth');
    return [
      authMiddleware.authenticate(),
      authMiddleware.authorizeRole(['administrator', 'manager', 'business_admin'])
    ];
  } catch (error) {
    // Fail closed if auth middleware cannot be loaded.
    return [
      (req, res) => {
        res.status(503).json({ success: false, error: 'Admin authentication is unavailable', code: 'AUTH_UNAVAILABLE' });
      }
    ];
  }
}

/**
 * Webhook handler. Must receive the exact raw body (server stores req.rawBody).
 * Verification happens inside the service and fails closed on any problem.
 */
function createWebhookHandler({ getService = getPhonePeService, logger } = {}) {
  return async (req, res) => {
    try {
      const service = getService();
      if (!service) {
        return res.status(503).json({ success: false, error: 'PhonePe is not configured', code: CODES.NOT_CONFIGURED });
      }
      const result = await service.handleWebhook({
        headers: req.headers,
        rawBody: req.rawBody
      });
      return res.status(200).json({ success: true, received: true, duplicate: Boolean(result.duplicate) });
    } catch (error) {
      (logger || appLogger).warn('PhonePe webhook rejected', {
        code: error && error.code,
        message: error && error.message
      });
      return sendError(res, error, logger);
    }
  };
}

function createPhonePeRouter({ getService = getPhonePeService, adminGuard, logger } = {}) {
  const router = express.Router();
  const guards = adminGuard ? (Array.isArray(adminGuard) ? adminGuard : [adminGuard]) : defaultAdminGuard();
  const log = logger || appLogger;

  router.post('/orders', async (req, res) => {
    try {
      const parsed = createOrderBodySchema.safeParse(req.body);
      if (!parsed.success) throw validationError(parsed.error);
      const service = getService();
      if (!service) {
        throw new PhonePeError(CODES.NOT_CONFIGURED, 'PhonePe is not configured', { httpStatus: 503 });
      }
      const payment = await service.createPayment(parsed.data);
      return res.status(201).json({ success: true, payment });
    } catch (error) {
      return sendError(res, error, log);
    }
  });

  router.get('/orders/:merchantOrderId/status', async (req, res) => {
    try {
      const parsed = statusParamsSchema.safeParse(req.params);
      if (!parsed.success) throw validationError(parsed.error);
      const service = getService();
      if (!service) {
        throw new PhonePeError(CODES.NOT_CONFIGURED, 'PhonePe is not configured', { httpStatus: 503 });
      }
      const refresh = String(req.query.refresh || 'true').toLowerCase() !== 'false';
      const payment = await service.getPaymentStatus(parsed.data.merchantOrderId, { refresh });
      return res.status(200).json({ success: true, payment });
    } catch (error) {
      return sendError(res, error, log);
    }
  });

  router.post('/refunds', ...guards, async (req, res) => {
    try {
      const parsed = createRefundBodySchema.safeParse(req.body);
      if (!parsed.success) throw validationError(parsed.error);
      const service = getService();
      if (!service) {
        throw new PhonePeError(CODES.NOT_CONFIGURED, 'PhonePe is not configured', { httpStatus: 503 });
      }
      const refund = await service.initiateRefund(parsed.data);
      return res.status(200).json({ success: true, refund });
    } catch (error) {
      return sendError(res, error, log);
    }
  });

  router.get('/refunds/:merchantRefundId', ...guards, async (req, res) => {
    try {
      const parsed = merchantRefSchema.safeParse(req.params.merchantRefundId);
      if (!parsed.success) {
        throw new PhonePeError(CODES.INVALID_INPUT, 'Invalid merchantRefundId', { httpStatus: 400 });
      }
      const service = getService();
      if (!service) {
        throw new PhonePeError(CODES.NOT_CONFIGURED, 'PhonePe is not configured', { httpStatus: 503 });
      }
      const refresh = String(req.query.refresh || 'true').toLowerCase() !== 'false';
      const refund = await service.getRefundStatus(parsed.data, { refresh });
      return res.status(200).json({ success: true, refund });
    } catch (error) {
      return sendError(res, error, log);
    }
  });

  router.post('/webhook', createWebhookHandler({ getService, logger: log }));

  return router;
}

module.exports = createPhonePeRouter();
module.exports.createPhonePeRouter = createPhonePeRouter;
module.exports.createWebhookHandler = createWebhookHandler;
