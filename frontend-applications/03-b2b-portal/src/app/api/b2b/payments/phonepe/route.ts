import { NextResponse } from 'next/server'

const gateway = process.env.API_GATEWAY_URL || process.env.NEXT_PUBLIC_API_GATEWAY_URL

export async function POST(request: Request) {
  if (!gateway) return NextResponse.json({ error: 'Payment service is not configured.' }, { status: 503 })
  const body = await request.json()
  const response = await fetch(`${gateway.replace(/\/$/, '')}/api/v1/payments/phonepe/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json()
  return NextResponse.json(data, { status: response.status })
}
