const express = require('express')
const crypto = require('crypto')
const { body, param } = require('express-validator')
const { logger } = require('../utils/logger')
const { getApiGatewayDB } = require('../config/database')
const validationMiddleware = require('../middleware/validationMiddleware')
const rateLimitMiddleware = require('../middleware/rateLimitMiddleware')

const router = express.Router()

let sdk
try { sdk = require('@phonepe-pg/pg-sdk-node') } catch (error) { logger.warn('PhonePe SDK is unavailable') }

function getClient() {
  if (!sdk) throw new Error('PHONEPE_SDK_NOT_INSTALLED')
  const clientId = process.env.PHONEPE_CLIENT_ID
  const clientSecret = process.env.PHONEPE_CLIENT_SECRET
  const clientVersion = Number(process.env.PHONEPE_CLIENT_VERSION || 1)
  const env = process.env.PHONEPE_ENV === 'PRODUCTION' ? sdk.Env.PRODUCTION : sdk.Env.SANDBOX
  if (!clientId || !clientSecret) throw new Error('PHONEPE_CREDENTIALS_MISSING')
  return sdk.StandardCheckoutClient.getInstance(clientId, clientSecret, clientVersion, env)
}

router.post('/create', rateLimitMiddleware.basicRateLimit(), [
  body('amount_paise').isInt({ min: 100 }).toInt(),
  body('medusa_cart_id').optional().isString().trim().isLength({ max: 100 }),
], validationMiddleware.validate, async (req, res) => {
  try {
    const client = getClient()
    const merchantOrderId = `HD-PG-${crypto.randomUUID()}`
    const redirectUrl = process.env.PHONEPE_REDIRECT_URL
    if (!redirectUrl) throw new Error('PHONEPE_REDIRECT_URL_MISSING')
    const paymentRequest = sdk.StandardCheckoutPayRequest.builder()
      .merchantOrderId(merchantOrderId)
      .amount(req.body.amount_paise)
      .redirectUrl(redirectUrl)
      .build()
    const response = await client.pay(paymentRequest)
    const db = getApiGatewayDB()
    await db('phonepe_transactions').insert({
      merchant_order_id: merchantOrderId,
      phonepe_transaction_id: response.transactionId || null,
      medusa_cart_id: req.body.medusa_cart_id || null,
      status: 'PENDING',
      amount_paise: req.body.amount_paise,
      request_metadata: JSON.stringify(req.body.metadata || {}),
    })
    res.status(201).json({ success: true, merchant_order_id: merchantOrderId, redirect_url: response.redirectUrl })
  } catch (error) {
    logger.error('PhonePe create payment error:', error)
    const configurationError = ['PHONEPE_CREDENTIALS_MISSING', 'PHONEPE_REDIRECT_URL_MISSING', 'PHONEPE_SDK_NOT_INSTALLED'].includes(error.message)
    res.status(configurationError ? 503 : 502).json({ success: false, error: configurationError ? 'PhonePe is not configured.' : 'Unable to create PhonePe payment.' })
  }
})

router.get('/status/:merchantOrderId', rateLimitMiddleware.basicRateLimit(), [param('merchantOrderId').isString().trim().isLength({ min: 3, max: 100 })], validationMiddleware.validate, async (req, res) => {
  try {
    const client = getClient()
    const response = await client.getOrderStatus(req.params.merchantOrderId)
    const state = String(response.state || 'PENDING').toUpperCase()
    const db = getApiGatewayDB()
    await db('phonepe_transactions').where({ merchant_order_id: req.params.merchantOrderId }).update({
      status: state,
      phonepe_transaction_id: response.transactionId || null,
      callback_payload: JSON.stringify(response),
      verified_at: new Date(),
      updated_at: new Date(),
    })
    res.json({ success: true, merchant_order_id: req.params.merchantOrderId, state, data: response })
  } catch (error) {
    logger.error('PhonePe status error:', error)
    res.status(502).json({ success: false, error: 'Unable to verify PhonePe payment.' })
  }
})

router.post('/refund', rateLimitMiddleware.basicRateLimit(), [
  body('merchant_order_id').isString().trim().isLength({ min: 3, max: 100 }),
  body('refund_id').isString().trim().isLength({ min: 3, max: 100 }),
  body('amount_paise').isInt({ min: 100 }).toInt(),
], validationMiddleware.validate, async (req, res) => {
  try {
    const client = getClient()
    const refundRequest = sdk.RefundRequest.builder()
      .merchantOrderId(req.body.merchant_order_id)
      .refundId(req.body.refund_id)
      .amount(req.body.amount_paise)
      .build()
    const response = await client.refund(refundRequest)
    const db = getApiGatewayDB()
    await db('phonepe_refunds').insert({
      merchant_order_id: req.body.merchant_order_id,
      refund_id: req.body.refund_id,
      amount_paise: req.body.amount_paise,
      status: String(response.state || 'PENDING').toUpperCase(),
      response_payload: JSON.stringify(response),
    })
    res.status(201).json({ success: true, data: response })
  } catch (error) {
    logger.error('PhonePe refund error:', error)
    res.status(502).json({ success: false, error: 'Unable to create PhonePe refund.' })
  }
})

module.exports = router
