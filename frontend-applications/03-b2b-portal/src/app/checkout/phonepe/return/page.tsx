import { redirect } from 'next/navigation';
import { getCurrentUser } from '@/lib/auth';
import { Navbar } from '@/components/layout/navbar';
import { PhonePeReturnStatus } from '@/components/checkout/phonepe-return-status';

export const dynamic = 'force-dynamic';

export default async function PhonePeReturnPage({
  searchParams
}: {
  searchParams: { merchantOrderId?: string };
}) {
  const user = await getCurrentUser();

  if (!user) {
    redirect('/auth/sign-in');
  }

  return (
    <div className="min-h-screen bg-gray-50">
      <Navbar />
      <main className="container mx-auto px-4 py-8 max-w-2xl">
        <PhonePeReturnStatus merchantOrderId={searchParams.merchantOrderId || ''} />
      </main>
    </div>
  );
}
