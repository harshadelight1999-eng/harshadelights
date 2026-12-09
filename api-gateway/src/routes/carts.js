const express = require('express')
const axios = require('axios')
const { body } = require('express-validator')
const validationMiddleware = require('../middleware/validationMiddleware')
const rateLimitMiddleware = require('../middleware/rateLimitMiddleware')

const router = express.Router()

function medusaUrl(path) {
  return `${process.env.MEDUSA_BACKEND_URL || 'http://localhost:9000'}${path}`
}

router.post('/create', rateLimitMiddleware.basicRateLimit(), [
  body('region_id').optional().isString(),
], validationMiddleware.validate, async (req, res) => {
  try {
    const response = await axios.post(medusaUrl('/store/carts'), { region_id: req.body.region_id }, { headers: req.headers.authorization ? { Authorization: req.headers.authorization } : {} })
    res.status(201).json({ success: true, cart: response.data.cart })
  } catch (error) {
    res.status(502).json({ success: false, error: 'Unable to create the Medusa cart.' })
  }
})

router.post('/:cartId/line-items', rateLimitMiddleware.basicRateLimit(), [
  body('variant_id').isString().notEmpty(),
  body('quantity').isInt({ min: 1 }),
], validationMiddleware.validate, async (req, res) => {
  try {
    const response = await axios.post(medusaUrl(`/store/carts/${encodeURIComponent(req.params.cartId}/line-items`), { variant_id: req.body.variant_id, quantity: Number(req.body.quantity) })
    res.json({ success: true, cart: response.data.cart })
  } catch (error) {
    const status = error.response?.status >= 400 && error.response?.status < 500 ? 400 : 502
    res.status(status).json({ success: false, error: 'Unable to update the Medusa cart.' })
  }
})

router.patch('/:cartId/line-items/:lineId', rateLimitMiddleware.basicRateLimit(), [body('quantity').isInt({ min: 1 })], validationMiddleware.validate, async (req, res) => {
  try {
    const response = await axios.post(medusaUrl(`/store/carts/${encodeURIComponent(req.params.cartId)}/line-items/${encodeURIComponent(req.params.lineId)}`), { quantity: Number(req.body.quantity) })
    res.json({ success: true, cart: response.data.cart })
  } catch (error) {
    res.status(502).json({ success: false, error: 'Unable to update cart quantity.' })
  }
})

router.delete('/:cartId/line-items/:lineId', rateLimitMiddleware.basicRateLimit(), async (req, res) => {
  try {
    const response = await axios.delete(medusaUrl(`/store/carts/${encodeURIComponent(req.params.cartId)}/line-items/${encodeURIComponent(req.params.lineId)}`))
    res.json({ success: true, cart: response.data.cart })
  } catch (error) {
    res.status(502).json({ success: false, error: 'Unable to remove cart line.' })
  }
})

router.post('/:cartId/complete', rateLimitMiddleware.basicRateLimit(), async (req, res) => {
  try {
    const response = await axios.post(medusaUrl(`/store/carts/${encodeURIComponent(req.params.cartId)}/complete`), {})
    res.status(201).json({ success: true, order: response.data.order || response.data })
  } catch (error) {
    res.status(502).json({ success: false, error: 'Unable to complete the Medusa order.' })
  }
})

module.exports = router
