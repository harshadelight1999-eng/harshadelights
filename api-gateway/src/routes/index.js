// Harsha Delights API Gateway - Route Registry
const express = require('express')
const { logger } = require('../utils/logger')
const router = express.Router()

const authRoutes = require('./auth')
const adminRoutes = require('./admin')
const proxyRoutes = require('./proxy')
const productsRoutes = require('./products')
const categoriesRoutes = require('./categories')
const whatsappRoutes = require('./whatsapp')
const phonepeRoutes = require('./phonepe')
const cartsRoutes = require('./carts')

const authMiddleware = require('../middleware/auth')
const rateLimitMiddleware = require('../middleware/rateLimitMiddleware')

router.get('/', (req, res) => res.json({ success: true, service: 'Harsha Delights API Gateway', timestamp: new Date().toISOString() }))
router.get('/health', (req, res) => res.json({ success: true, status: 'healthy', timestamp: new Date().toISOString() }))

const v1Router = express.Router()
v1Router.use(authMiddleware.applicationContext)
v1Router.use('/auth', authRoutes)
v1Router.use('/products', productsRoutes)
v1Router.use('/categories', categoriesRoutes)
v1Router.use('/whatsapp', whatsappRoutes)
v1Router.use('/carts', cartsRoutes)
v1Router.use('/payments/phonepe', phonepeRoutes)
v1Router.use('/admin', authMiddleware.authenticate(), authMiddleware.authorizeRole(['administrator']), adminRoutes)

router.use('/api/v1', v1Router)
router.use((req, res) => res.status(404).json({ success: false, error: 'Endpoint not found', code: 'ENDPOINT_NOT_FOUND', path: req.path }))
router.use((error, req, res, next) => {
  logger.error('API route error:', error)
  res.status(error.statusCode || 500).json({ success: false, error: error.statusCode ? error.message : 'Internal server error', code: error.code || 'INTERNAL_SERVER_ERROR' })
})

module.exports = router
