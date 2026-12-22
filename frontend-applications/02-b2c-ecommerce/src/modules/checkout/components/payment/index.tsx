'use client';

import { useState } from 'react';
import { HttpTypes } from '@medusajs/types';
import { createPaymentSession } from '@/lib/data/payment';

type PaymentProps = {
  cart: HttpTypes.StoreCart;
  availablePaymentMethods?: any[] | null;
  onPaidChange?: (paid: boolean) => void;
};

type Method = { id: string; name: string; provider_id: string };

const DEFAULT_METHODS: Method[] = [{ id: 'phonepe', name: 'PhonePe (UPI, Cards, Netbanking)', provider_id: 'phonepe' }];

const Payment = ({ cart, availablePaymentMethods }: PaymentProps) => {
  const methods: Method[] =
    availablePaymentMethods && availablePaymentMethods.length > 0
      ? availablePaymentMethods.map((method: any) => ({
          id: String(method.id || method.provider_id),
          name: String(method.name || method.id),
          provider_id: String(method.provider_id || method.id)
        }))
      : DEFAULT_METHODS;

  const [selected, setSelected] = useState<string>(methods[0] ? methods[0].provider_id : 'phonepe');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleContinue = async () => {
    setError(null);
    if (!cart || !cart.id) {
      setError('Your cart is not ready yet. Please reload the page.');
      return;
    }
    setBusy(true);
    try {
      const session = await createPaymentSession(cart.id, selected);
      if (selected === 'cod') {
        setError('Cash on Delivery selected. Continue to place your order.');
        return;
      }
      if (session.redirect_url) {
        window.location.assign(session.redirect_url);
        return;
      }
      setError('Could not open the PhonePe checkout page. Please try again.');
    } catch (paymentError) {
      setError(paymentError instanceof Error ? paymentError.message : 'Could not start the PhonePe payment.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <h3 className="text-lg font-semibold">Payment</h3>
      <div className="space-y-2">
        {methods.map((method) => (
          <label
            key={method.provider_id}
            className="flex items-center gap-3 rounded-lg border px-4 py-3 cursor-pointer"
          >
            <input
              type="radio"
              name="payment-method"
              value={method.provider_id}
              checked={selected === method.provider_id}
              onChange={() => setSelected(method.provider_id)}
            />
            <span>{method.name}</span>
          </label>
        ))}
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
      <button
        type="button"
        onClick={handleContinue}
        disabled={busy}
        className="w-full rounded-lg bg-slate-900 px-4 py-3 text-white font-medium disabled:opacity-50"
      >
        {busy ? 'Starting payment...' : selected === 'cod' ? 'Use Cash on Delivery' : 'Pay securely with PhonePe'}
      </button>
      <p className="text-xs text-slate-500">
        You will finish payment on PhonePe&apos;s hosted page. The amount is calculated by the server.
      </p>
    </div>
  );
};

export default Payment;
