const express = require('express')
const crypto = require('crypto')
const { body, param } = require('express-validator')
const { logger } = require('../utils/logger')
const { getApiGatewayDB } = require('../config/database')
const validationMiddleware = require('../middleware/validationMiddleware')
const rateLimitMiddleware = require('../middleware/rateLimitMiddleware')

let StandardCheckoutClient
let StandardCheckoutPayRequest
let RefundRequest
let Env
try {
  const sdk = require('@phonepe-pg/pg-sdk-node')
  StandardCheckoutClient = sdk.StandardCheckoutClient
  StandardCheckoutPayRequest = sdk.StandardCheckoutPayRequest
  RefundRequest = sdk.RefundRequest
  Env = sdk.Env
} catch (error) {
  logger.warn('PhonePe SDK is not installed; payment routes will return configuration errors.')
}

const router = express.Router()

function getClient() {
  if (!StandardCheckoutClient) throw new Error('PHONEPE_SDK_NOT_INSTALLED')
  const clientId = process.env.PHONEPE_CLIENT_ID
  const clientSecret = process.env.PHONEPE_CLIENT_SECRET
  const clientVersion = Number(process.env.PHONEPE_CLIENT_VERSION || 1)
  const env = process.env.PHONEPE_ENV === 'PRODUCTION' ? Env.PRODUCTION : Env.SANDBOX
  if (!clientId || !clientSecret) throw new Error('PHONEPE_CREDENTIALS_MISSING')
  return StandardCheckoutClient.getInstance(clientId, clientSecret, clientVersion, env)
}

router.post('/create', rateLimitMiddleware.basicRateLimit(), [
  body('amount_paise').isInt({ min: 100 }).withMessage('Amount must be at least ₹1'),
  body('medusa_cart_id').optional().isString(),
], validationMiddleware.validate, async (req, res) => {
  const db = getApiGatewayDB()
  try {
    const client = getClient()
    const merchantOrderId = `HD-PG-${crypto.randomUUID()}`
    const redirectUrl = process.env.PHONEPE_REDIRECT_URL
    if (!redirectUrl) throw new Error('PHONEPE_REDIRECT_URL_MISSING')
    const request = StandardCheckoutPayRequest.builder()
      .merchantOrderId(merchantOrderId)
      .amount(Number(req.body.amount_paise))
      .redirectUrl(redirectUrl)
      .build()
    const response = await client.pay(request)
    await db('phonepe_transactions').insert({
      merchant_order_id: merchantOrderId,
      phonepe_transaction_id: response.transactionId || null,
      medusa_cart_id: req.body.medusa_cart_id || null,
      status: 'PENDING',
      amount_paise: Number(req.body.amount_paise),
      request_metadata: JSON.stringify(req.body.metadata || {}),
    })
    res.status(201).json({ success: true, merchant_order_id: merchantOrderId, redirect_url: response.redirectUrl })
  } catch (error) {
    logger.error('PhonePe create payment error:', error)
    const status = ['PHONEPE_CREDENTIALS_MISSING', 'PHONEPE_REDIRECT_URL_MISSING', 'PHONEPE_SDK_NOT_INSTALLED'].includes(error.message) ? 503 : 502
    res.status(status).json({ success: false, error: status === 503 ? 'PhonePe is not configured.' : 'Unable to create PhonePe payment.' })
  }
})

router.get('/status/:merchantOrderId', rateLimitMiddleware.basicRateLimit(), [param('merchantOrderId').isString().isLength({ min: 3, max: 100 })], validationMiddleware.validate, async (req, res) => {
  const db = getApiGatewayDB()
  try {
    const client = getClient()
    const response = await client.getOrderStatus(req.params.merchantOrderId)
    const state = String(response.state || 'PENDING').toUpper
    await db('phonepe_transactions').where({ merchant_order_id: req.params.merchantOrderId }).update({
      status: state,
      phonepe_transaction_id: response.transactionId || undefined,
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

router.post('/callback', express.raw({ type: 'application/json' }), async (req, res) => {
  const db = getApiGatewayDB()
  try {
    const client = getClient()
    const username = process.env.PHONEPE_CALLBACK_USERNAME
    const password = process.env.PHONEPE_CALLBACK_PASSWORD
    const authorization = req.get('Authorization') || ''
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : JSON.stringify(req.body)
    if (!username || !password || !client.validateCallback(username, password, authorization, rawBody)) {
      return res.status(401).json({ success: false, error: 'Invalid PhonePe callback.' })
    }
    const payload = JSON.parse(rawBody)
    const merchantOrderId = payload.merchantOrderId || payload.data?.merchantOrderId
    if (!merchantOrderId) return res.status(400).json({ success: false, error: 'merchantOrderId is required.' })
    const state = String(payload.state || payload.data?.state || 'PENDING').toUpper
    await db.transaction(async (trx) => {
      await trx('phonepe_transactions').where({ merchant_order_id: merchantOrderId }).update({
        status: state,
        callback_payload: JSON.stringify(payload),
        verified_at: new Date(),
        updated_at: new Date(),
      })
    })
    res.status(200).json({ success: true })
  } catch (error) {
    logger.error('PhonePe callback error:', error)
    res.status(400).json({ success: false, error: 'Invalid PhonePe callback.' })
  }
})

router.post('/refund', rateLimitMiddleware.basicRateLimit(), [
  body('merchant_order_id').isString().isLength({ min: 3, max: 100 }),
  body('refund_id').isString().isLength({ min: 3, max: 100 }),
  body('amount_paise').isInt({ min: 100 }),
], validationMiddleware.validate, async (req, res) => {
  const db = getApiGatewayDB()
  try {
    const client = getClient()
    const refundRequest = RefundRequest.builder()
      .merchantOrderId(req.body.merchant_order_id)
      .refundId(req.body.refund_id)
      .amount(Number(req.body.amount_paise))
      .build()
    const response = await client.refund(refundRequest)
    await db('phonepe_refunds').insert({
      merchant_order_id: req.body.merchant_order_id,
      refund_id: req.body.refund_id,
      amount_paise: Number(req.body.amount_paise),
      status: String(response.state || 'PENDING').toUpper,
      response_payload: JSON.stringify(response),
    })
    res.status(201).json({ success: true, data: response })
  } catch (error) {
    logger.error('PhonePe refund error:', error)
    res.status(502).json({ success: false, error: 'Unable to create PhonePe refund.' })
  }
})

module.exports = router
