import { NextResponse } from 'next/server'
import { getCurrentUser } from '@/lib/auth'

const gateway = process.env.API_GATEWAY_URL || process.env.NEXT_PUBLIC_API_GATEWAY_URL

export async function POST(request: Request) {
  const user = await getCurrentUser()
  if (!user) return NextResponse.json({ error: 'Sign in to use the wholesale cart.' }, { status: 401 })
  if (!gateway) return NextResponse.json({ error: 'Cart service is not configured.' }, { status: 503 })
  const body = await request.json()
  const response = await fetch(`${gateway.replace(/\/$/, '')}/api/v1/carts/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json()
  return NextResponse.json(data, { status: response.status })
}
