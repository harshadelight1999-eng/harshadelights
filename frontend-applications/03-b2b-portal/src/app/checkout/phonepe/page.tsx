import { redirect } from 'next/navigation';
import { getCurrentUser } from '@/lib/auth';
import { Navbar } from '@/components/layout/navbar';
import { PhonePeCheckout } from '@/components/checkout/phonepe-checkout';

export const dynamic = 'force-dynamic';

export default async function PhonePeCheckoutPage() {
  const user = await getCurrentUser();

  if (!user) {
    redirect('/auth/sign-in');
  }

  return (
    <div className="min-h-screen bg-gray-50">
      <Navbar />
      <main className="container mx-auto px-4 py-8 max-w-3xl">
        <div className="mb-6">
          <h1 className="text-3xl font-bold text-gray-900 mb-2">PhonePe Checkout</h1>
          <p className="text-gray-600">Create a secure PhonePe payment for your order.</p>
        </div>
        <PhonePeCheckout />
      </main>
    </div>
  );
}
