'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { CreditCard, Loader2, Lock, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  PhonePeRequestError,
  createPhonePePayment,
  generateMerchantOrderId,
  getPhonePeApiBaseUrl,
  type PhonePeOrderItemInput
} from '@/lib/phonepe';

interface CatalogProduct {
  id: string;
  title: string;
  price?: number;
}

interface PhonePeCheckoutProps {
  /** Optional fixed order id (for example from a B2B order). */
  orderId?: string;
  /** Optional pre-selected items; when set the catalog picker is hidden. */
  fixedItems?: PhonePeOrderItemInput[];
}

export function PhonePeCheckout({ orderId, fixedItems }: PhonePeCheckoutProps) {
  const router = useRouter();
  const [products, setProducts] = useState<CatalogProduct[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(!fixedItems || fixedItems.length === 0);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Reused on retries so the same checkout never creates a second PhonePe order.
  const merchantOrderIdRef = useRef<string>('');

  useEffect(() => {
    if (fixedItems && fixedItems.length > 0) return;
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch(`${getPhonePeApiBaseUrl()}/api/v1/products?limit=50&status=active`, {
          headers: { Accept: 'application/json' },
          cache: 'no-store'
        });
        const json = await response.json();
        if (cancelled) return;
        if (!response.ok || !json || json.success !== true || !Array.isArray(json.products)) {
          setCatalogError('Could not load products. Please try again later.');
          return;
        }
        setProducts(
          json.products.map((p: any) => ({
            id: String(p.id),
            title: String(p.title || 'Product'),
            price: typeof p.price === 'number' ? p.price : undefined
          }))
        );
      } catch (loadError) {
        if (!cancelled) setCatalogError('Could not reach the catalog service. Please try again later.');
      } finally {
        if (!cancelled) setCatalogLoading(false);
      }
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [fixedItems]);

  const items: PhonePeOrderItemInput[] = useMemo(() => {
    if (fixedItems && fixedItems.length > 0) return fixedItems;
    const result: PhonePeOrderItemInput[] = [];
    Object.keys(quantities).forEach((productId) => {
      const qty = quantities[productId];
      if (qty > 0) result.push({ productId, quantity: qty });
    });
    return result;
  }, [fixedItems, quantities]);

  const estimatedTotal = useMemo(() => {
    return items.reduce((sum, item) => {
      const product = products.find((p) => p.id === item.productId);
      if (!product || product.price === undefined) return sum;
      return sum + product.price * item.quantity;
    }, 0);
  }, [items, products]);

  const setQuantity = (productId: string, raw: string) => {
    const parsed = parseInt(raw, 10);
    const value = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 100) : 0;
    setQuantities((prev) => ({ ...prev, [productId]: value }));
  };

  const handlePay = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    if (items.length === 0) {
      setError('Select at least one product before you pay.');
      return;
    }
    if (!name.trim() || !phone.trim()) {
      setError('Enter the customer name and phone number.');
      return;
    }
    setSubmitting(true);
    try {
      if (!merchantOrderIdRef.current) {
        merchantOrderIdRef.current = generateMerchantOrderId();
      }
      const payment = await createPhonePePayment({
        orderId: orderId || undefined,
        merchantOrderId: merchantOrderIdRef.current,
        items,
        customer: {
          name: name.trim(),
          phone: phone.trim(),
          ...(email.trim() ? { email: email.trim() } : {})
        }
      });

      if (payment.state === 'PENDING' && payment.redirectUrl) {
        // Redirect URL was validated as https PhonePe host inside createPhonePePayment.
        window.location.assign(payment.redirectUrl);
        return;
      }
      if (payment.state === 'COMPLETED') {
        router.push(`/checkout/phonepe/return?merchantOrderId=${encodeURIComponent(payment.merchantOrderId)}`);
        return;
      }
      setError('This payment did not start. Please try again.');
    } catch (payError) {
      if (payError instanceof PhonePeRequestError) {
        setError(payError.message);
      } else {
        setError('Could not start the PhonePe payment. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={handlePay} className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <CreditCard className="h-5 w-5" /> Pay with PhonePe
          </CardTitle>
          <CardDescription>
            Pay by UPI, card, net banking or wallet on PhonePe&apos;s secure page. The amount is calculated by the
            server from catalog prices.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {(!fixedItems || fixedItems.length === 0) && (
            <div>
              <h3 className="font-semibold mb-3">Select products</h3>
              {catalogLoading ? (
                <p className="text-sm text-gray-500 flex items-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin" /> Loading catalog...
                </p>
              ) : catalogError ? (
                <p className="text-sm text-red-600">{catalogError}</p>
              ) : products.length === 0 ? (
                <p className="text-sm text-gray-500">No products are available right now.</p>
              ) : (
                <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                  {products.map((product) => (
                    <div key={product.id} className="flex items-center justify-between gap-3 border rounded-lg px-3 py-2">
                      <div>
                        <p className="font-medium text-sm">{product.title}</p>
                        {product.price !== undefined && (
                          <p className="text-xs text-gray-500">₹{product.price} each</p>
                        )}
                      </div>
                      <Input
                        aria-label={`Quantity for ${product.title}`}
                        type="number"
                        min={0}
                        max={100}
                        className="w-20"
                        value={quantities[product.id] ?? 0}
                        onChange={(e) => setQuantity(product.id, e.target.value)}
                      />
                    </div>
                  ))}
                </div>
              )}
              {estimatedTotal > 0 && (
                <p className="text-sm text-gray-600 mt-3">
                  Approx. total: <span className="font-semibold">₹{estimatedTotal.toFixed(2)}</span> (final amount is
                  confirmed by the server)
                </p>
              )}
            </div>
          )}

          <div className="grid md:grid-cols-2 gap-4">
            <div>
              <Label htmlFor="phonepe-name">Customer name</Label>
              <Input id="phonepe-name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
            </div>
            <div>
              <Label htmlFor="phonepe-phone">Phone number</Label>
              <Input id="phonepe-phone" value={phone} onChange={(e) => setPhone(e.target.value)} autoComplete="tel" />
            </div>
            <div className="md:col-span-2">
              <Label htmlFor="phonepe-email">Email (optional)</Label>
              <Input id="phonepe-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
            </div>
          </div>

          {error && (
            <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {error}
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <p className="text-xs text-gray-500 flex items-center gap-1">
              <Lock className="h-3 w-3" /> You will finish payment on PhonePe&apos;s hosted page.
            </p>
            <Button type="submit" disabled={submitting} className="sm:min-w-48">
              {submitting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Starting PhonePe...
                </>
              ) : (
                <>
                  <ShieldCheck className="mr-2 h-4 w-4" /> Pay securely with PhonePe
                </>
              )}
            </Button>
          </div>
        </CardContent>
      </Card>

      <p className="text-sm text-gray-500">
        Need help? <Link href="/orders" className="text-royal-600 underline">Back to orders</Link>
      </p>
    </form>
  );
}
