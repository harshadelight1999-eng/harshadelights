import { NextResponse } from 'next/server'

const gateway = process.env.API_GATEWAY_URL || process.env.NEXT_PUBLIC_API_GATEWAY_URL

export async function GET(request: Request) {
  if (!gateway) return NextResponse.json({ error: 'Payment service is not configured.' }, { status: 503 })
  const merchantOrderId = new URL(request.url).searchParams.get('merchantOrderId')
  if (!merchantOrderId) return NextResponse.json({ error: 'merchantOrderId is required.' }, { status: 400 })
  const response = await fetch(`${gateway.replace(/\/$/, '')}/api/v1/payments/phonepe/status/${encodeURIComponent(merchantOrderId)}`, { cache: 'no-store' })
  const data = await response.json()
  return NextResponse.json(data, { status: response.status })
}
