/**
 * Zod schemas for the PhonePe Standard Checkout V2 API and our own endpoints.
 * All amounts are integer paise. Vendor responses are parsed leniently so new
 * optional fields do not break the integration, but required fields are strict.
 */

const { z } = require('zod');

const MERCHANT_REF_REGEX = /^[A-Za-z0-9_-]+$/;

const merchantRefSchema = z
  .string()
  .min(1, 'Reference is required')
  .max(63, 'Reference must be at most 63 characters')
  .regex(MERCHANT_REF_REGEX, 'Reference may contain only letters, digits, "_" and "-"');

const paiseSchema = z
  .number({ invalid_type_error: 'amount must be an integer number of paise' })
  .int('amount must be an integer number of paise')
  .min(100, 'amount must be at least 100 paise')
  .max(1000000000, 'amount is too large');

const paymentModeConfigSchema = z
  .object({
    version: z.literal('V2'),
    options: z
      .array(
        z
          .object({
            type: z.string().min(1),
            flows: z.array(z.string().min(1)).optional(),
            apps: z.array(z.string().min(1)).optional()
          })
          .passthrough()
      )
      .optional()
  })
  .passthrough();

const createPaymentRequestSchema = z
  .object({
    merchantOrderId: merchantRefSchema,
    amount: paiseSchema,
    expireAfter: z.number().int().min(300).max(3600).optional(),
    redirectUrl: z.string().url(),
    metaInfo: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    paymentModeConfig: paymentModeConfigSchema.optional()
  })
  .strict();

const orderStateSchema = z.string().min(1);

const createPaymentResponseSchema = z
  .object({
    orderId: z.string().min(1, 'orderId missing in PhonePe response'),
    state: orderStateSchema.optional(),
    expireAt: z.union([z.number(), z.string()]).optional(),
    redirectUrl: z.string().url('redirectUrl missing in PhonePe response')
  })
  .passthrough();

const orderStatusResponseSchema = z
  .object({
    orderId: z.string().min(1),
    state: orderStateSchema,
    amount: z.number().int().optional(),
    expireAt: z.union([z.number(), z.string()]).optional(),
    errorCode: z.string().optional(),
    detailedErrorCode: z.union([z.string(), z.number()]).optional()
  })
  .passthrough();

const refundRequestSchema = z
  .object({
    merchantRefundId: merchantRefSchema,
    originalMerchantOrderId: merchantRefSchema,
    amount: paiseSchema
  })
  .strict();

const refundStatusResponseSchema = z
  .object({
    merchantRefundId: z.string().min(1),
    originalMerchantOrderId: z.string().min(1).optional(),
    amount: z.number().int().optional(),
    state: orderStateSchema
  })
  .passthrough();

const oauthTokenResponseSchema = z
  .object({
    access_token: z.string().min(1),
    expires_at: z.union([z.number(), z.string()]).optional(),
    expires_in: z.union([z.number(), z.string()]).optional(),
    token_type: z.string().optional()
  })
  .passthrough();

const WEBHOOK_EVENTS = Object.freeze([
  'checkout.order.completed',
  'checkout.order.failed',
  'pg.refund.completed',
  'pg.refund.failed'
]);

const webhookPayloadSchema = z
  .object({
    event: z.enum(WEBHOOK_EVENTS),
    payload: z.record(z.string(), z.unknown())
  })
  .passthrough();

// ---- Our public API body schemas -------------------------------------------

const orderItemSchema = z
  .object({
    productId: z.string().min(1).max(100),
    variantId: z.string().min(1).max(100).optional(),
    quantity: z.number().int().min(1).max(1000)
  })
  .strict();

const customerSchema = z
  .object({
    name: z.string().min(1).max(200),
    phone: z.string().min(6).max(20),
    email: z.string().email().max(254).optional()
  })
  .strict();

/**
 * Strict: an `amount`, `amountPaise` or `redirectUrl` in the request body is
 * rejected (400). The price is always computed on the server.
 */
const createOrderBodySchema = z
  .object({
    orderId: z
      .string()
      .min(1)
      .max(50)
      .regex(MERCHANT_REF_REGEX, 'orderId may contain only letters, digits, "_" and "-"')
      .optional(),
    merchantOrderId: merchantRefSchema.optional(),
    items: z.array(orderItemSchema).min(1, 'At least one item is required').max(100),
    customer: customerSchema.optional(),
    paymentModeConfig: paymentModeConfigSchema.optional()
  })
  .strict();

const createRefundBodySchema = z
  .object({
    merchantOrderId: merchantRefSchema,
    amountPaise: paiseSchema,
    merchantRefundId: merchantRefSchema.optional(),
    reason: z.string().max(300).optional()
  })
  .strict();

const statusParamsSchema = z.object({
  merchantOrderId: merchantRefSchema
});

module.exports = {
  MERCHANT_REF_REGEX,
  WEBHOOK_EVENTS,
  merchantRefSchema,
  paiseSchema,
  createPaymentRequestSchema,
  createPaymentResponseSchema,
  orderStatusResponseSchema,
  refundRequestSchema,
  refundStatusResponseSchema,
  oauthTokenResponseSchema,
  webhookPayloadSchema,
  createOrderBodySchema,
  createRefundBodySchema,
  statusParamsSchema,
  customerSchema,
  orderItemSchema
};
