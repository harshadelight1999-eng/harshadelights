# PhonePe payment module (Medusa side)

Medusa does not talk to PhonePe directly. The `api-gateway` owns:

- PhonePe OAuth credentials and base URLs (sandbox / production)
- payment + refund state machines, idempotency and reconciliation
- webhook verification and processing
- ERPNext sync gating and WhatsApp notification

This module is the Medusa-side adapter. It calls the API gateway:

| Method | Gateway endpoint |
|---|---|
| `initiatePayment` | `POST /api/v1/phonepe/orders` |
| `authorizePayment`, `capturePayment`, `retrievePayment` | `GET /api/v1/phonepe/orders/:merchantOrderId/status` |
| `refundPayment` | `POST /api/v1/phonepe/refunds` |

## Configuration (server-side env only)

```
PHONEPE_PAYMENT_ENABLED=true
PHONEPE_GATEWAY_URL=http://api-gateway:3000
PHONEPE_GATEWAY_API_KEY=<gateway api key>
PHONEPE_GATEWAY_TIMEOUT_MS=10000
```

PhonePe client credentials stay only in the `api-gateway` environment.

## Register in Medusa v2

In `ecommerce-backend/medusa-config.js`, inside `modules`:

```js
payment: {
  resolve: '@medusajs/payment',
  options: {
    providers: [
      { resolve: './src/modules/phonepe', id: 'phonepe' }
    ]
  }
}
```

Files in this folder:

- `adapter.ts` — gateway client and `PhonePeMedusaPaymentProvider` (no
  `@medusajs` imports, so it type-checks on its own).
- `service.ts` — `PhonePePaymentProviderService`, which extends
  `AbstractPaymentProvider` from `@medusajs/framework/utils` and delegates each
  method to `PhonePeMedusaPaymentProvider`. Only COMPLETED payments authorize or
  capture; refunds go through the gateway so the one-open-refund rule and
  amount limits are enforced in one place.
- `index.ts` — default export `ModuleProvider(Modules.PAYMENT, { services: [
  PhonePePaymentProviderService ] })` that the Medusa provider loader expects.

Provider options (optional, override env): `gatewayUrl`, `gatewayApiKey`,
`timeoutMs`, `paymentEnabled`.

Cash on Delivery is a separate manual provider. Stripe and Razorpay mock
methods are removed from the B2C storefront; do not re-add them to this
provider.

## Tests

Gateway-side behaviour (OAuth cache, create/status/refund, webhook auth and
idempotency, state machine, ERP gate, reconciliation) is covered by the
`api-gateway` Jest suite.
