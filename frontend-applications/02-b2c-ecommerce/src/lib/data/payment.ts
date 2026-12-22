/**
 * Payment data helpers for the B2C shop.
 *
 * PhonePe Standard Checkout is the online payment provider. All PhonePe secrets
 * and the amount calculation live in the api-gateway; the browser only asks the
 * gateway to create a checkout for cart items.
 *
 * Cash on Delivery is available only when NEXT_PUBLIC_COD_ENABLED=true.
 */

import medusa from '@/lib/medusa';

export interface CartPaymentMethod {
  id: string;
  name: string;
  provider_id: string;
}

export interface PhonePeSessionResult {
  id: string;
  provider_id: string;
  status: 'pending' | 'completed';
  redirect_url?: string | null;
  state?: string;
}

function getGatewayBaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_API_GATEWAY_URL || process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';
  return String(raw).replace(/\/+$/, '').replace(/\/api\/v1$/i, '');
}

export const listCartPaymentMethods = async (_cartId: string): Promise<CartPaymentMethod[]> => {
  const methods: CartPaymentMethod[] = [];
  if (process.env.NEXT_PUBLIC_PHONEPE_ENABLED !== 'false') {
    methods.push({ id: 'phonepe', name: 'PhonePe (UPI, Cards, Netbanking)', provider_id: 'phonepe' });
  }
  if (process.env.NEXT_PUBLIC_COD_ENABLED === 'true') {
    methods.push({ id: 'cod', name: 'Cash on Delivery', provider_id: 'cod' });
  }
  return methods;
};

/**
 * Start a payment for a Medusa cart.
 * - phonepe: creates a payment on the api-gateway (amount is recomputed there
 *   from catalog prices) and returns the PhonePe hosted checkout URL.
 * - cod: returns a pending COD marker for the order flow.
 */
export const createPaymentSession = async (cartId: string, providerId: string): Promise<PhonePeSessionResult> => {
  if (providerId === 'cod') {
    return { id: `cod_${cartId}`, provider_id: 'cod', status: 'pending' };
  }
  if (providerId !== 'phonepe') {
    throw new Error(`Unsupported payment provider: ${providerId}`);
  }

  const { cart } = await medusa.store.cart.retrieve(cartId);
  const cartItems = ((cart && (cart as any).items) || []) as any[];
  const items = cartItems
    .map((item) => ({
      productId: String(item.product_id || (item.variant && item.variant.product_id) || ''),
      variantId: item.variant_id ? String(item.variant_id) : undefined,
      quantity: Number(item.quantity) || 0
    }))
    .filter((item) => item.productId && item.quantity > 0);

  if (items.length === 0) {
    throw new Error('Cart has no items to pay for');
  }

  const address = (cart as any).shipping_address || {};
  const customerName = [address.first_name, address.last_name].filter(Boolean).join(' ').trim();
  const customerPhone = address.phone || (cart as any).email || '';

  const merchantOrderId = `CART_${String(cartId).replace(/[^A-Za-z0-9_-]/g, '')}`.slice(0, 63);

  const response = await fetch(`${getGatewayBaseUrl()}/api/v1/phonepe/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      merchantOrderId,
      items,
      customer:
        customerName && customerPhone
          ? {
              name: customerName,
              phone: String(customerPhone),
              ...((cart as any).email ? { email: String((cart as any).email) } : {})
            }
          : undefined
    })
  });

  const json = await response.json().catch(() => null);
  if (!response.ok || !json || json.success !== true || !json.payment) {
    const message = (json && json.error) || 'Could not start the PhonePe payment';
    throw new Error(message);
  }

  const payment = json.payment;
  if (payment.state === 'PENDING' && !/^https:\/\/([a-z0-9-]+\.)*phonepe\.com\//i.test(String(payment.redirectUrl || ''))) {
    throw new Error('Payment server returned an unexpected checkout address');
  }

  return {
    id: payment.merchantOrderId,
    provider_id: 'phonepe',
    status: payment.state === 'COMPLETED' ? 'completed' : 'pending',
    redirect_url: payment.redirectUrl || null,
    state: payment.state
  };
};

/**
 * PhonePe sessions are driven by the backend (webhook + status check).
 * The browser must never write a paid state, so this call is not supported.
 */
export const updatePaymentSession = async (_cartId: string, _providerId: string, _data: unknown): Promise<never> => {
  throw new Error('Payment status is updated only by the server (PhonePe webhook or status check)');
};
