import { NextResponse } from 'next/server'
import { getCurrentUser } from '@/lib/auth'
import { leadSchema } from '@/lib/b2b-schemas'

const gateway = process.env.API_GATEWAY_URL || process.env.NEXT_PUBLIC_API_GATEWAY_URL

export async function POST(request: Request) {
  const user = await getCurrentUser()
  if (!user) return NextResponse.json({ error: 'Sign in to submit a wholesale request.' }, { status: 401 })
  if (!gateway) return NextResponse.json({ error: 'Wholesale request service is not configured.' }, { status: 503 })

  const parsed = leadSchema.safeParse(await request.json())
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message || 'Invalid request.' }, { status: 400 })
  const lead = parsed.data
  if (lead.intent === 'rfq' && lead.quantity < 1) return NextResponse.json({ error: 'Enter a valid quantity.' }, { status: 400 })

  const apiKey = process.env.API_GATEWAY_API_KEY
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' }
  if (apiKey) headers['X-API-Key'] = apiKey

  try {
    const response = await fetch(`${gateway.replace(/\/$/, '')}/api/v1/whatsapp/generate-order-link`, {
      method: 'POST', headers, cache: 'no-store',
      body: JSON.stringify({
        items: [{ product_id: lead.productId, quantity: lead.quantity, title: lead.sku }],
        customer_details: { name: lead.name, phone: lead.phone, email: lead.email },
        special_instructions: JSON.stringify({ lead_type: lead.intent, company_name: lead.companyName, gstin: lead.gstin || null, buyer_type: lead.buyerType, delivery_pincode: lead.pincode, custom_branding: lead.customBranding, organization_id: user.organizationId, user_id: user.id }),
      }),
    })
    const result = await response.json()
    if (!response.ok) return NextResponse.json({ error: result.error || 'Unable to save the request.' }, { status: response.status })
    return NextResponse.json({ success: true, category: lead.buyerType, requestId: result.order_id, whatsappLink: result.whatsapp_link })
  } catch {
    return NextResponse.json({ error: 'Wholesale request service is unavailable.' }, { status: 502 })
  }
}
