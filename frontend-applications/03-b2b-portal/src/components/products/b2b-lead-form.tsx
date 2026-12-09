'use client'

import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { leadSchema, type B2BLeadInput } from '@/lib/b2b-schemas'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

interface LeadFormProps { productId: string; sku: string; moq: number; onClose: () => void }

export function B2BLeadForm({ productId, sku, moq, onClose }: LeadFormProps) {
  const [status, setStatus] = useState('')
  const { register, handleSubmit, watch, formState: { errors, isSubmitting } } = useForm<B2BLeadInput>({
    resolver: zodResolver(leadSchema),
    defaultValues: { productId, sku, intent: 'rfq', buyerType: 'Corporate', quantity: moq, customBranding: false },
  })
  const intent = watch('intent')

  const submit = async (values: B2BLeadInput) => {
    const response = await fetch('/api/b2b/leads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) })
    const data = await response.json()
    if (!response.ok) { setStatus(data.error || 'Unable to submit. Please try again.'); return }
    window.dispatchEvent(new CustomEvent('b2b-analytics', { detail: { name: intent === 'sample' ? 'sample_kit_ordered' : 'rfq_submitted', category: data.category, sku } }))
    setStatus('Request received. Our wholesale team will contact you shortly.')
  }

  if (status.startsWith('Request received')) return <div role="status" className="space-y-4 p-6"><p>{status}</p><Button onClick={onClose}>Close</Button></div>

  return <form onSubmit={handleSubmit(submit)} className="grid gap-4 p-5 sm:grid-cols-2" noValidate>
    <div className="sm:col-span-2"><h2 className="text-xl font-semibold text-slate-900">{intent === 'sample' ? 'Order a sample kit' : 'Request a bulk quote'}</h2><p className="mt-1 text-sm text-slate-600">SKU {sku} · Minimum order {moq} units</p></div>
    <label className="grid gap-1 text-sm">Request type<select {...register('intent')} className="h-10 rounded-md border bg-white px-3"><option value="rfq">Bulk quote</option><option value="sample">Sample kit (₹500–₹1,000)</option></select></label>
    <label className="grid gap-1 text-sm">Buyer type<select {...register('buyerType')} className="h-10 rounded-md border bg-white px-3"><option>Corporate</option><option>HoReCa</option><option>Retailer</option><option>Event</option></select></label>
    <label className="grid gap-1 text-sm">Company name<Input {...register('companyName')} autoComplete="organization" />{errors.companyName && <span className="text-red-700">{errors.companyName.message}</span>}</label>
    <label className="grid gap-1 text-sm">Contact name<Input {...register('name')} autoComplete="name" />{errors.name && <span className="text-red-700">{errors.name.message}</span>}</label>
    <label className="grid gap-1 text-sm">Work email<Input type="email" {...register('email')} autoComplete="email" />{errors.email && <span className="text-red-700">{errors.email.message}</span>}</label>
    <label className="grid gap-1 text-sm">Mobile number<Input inputMode="numeric" {...register('phone')} autoComplete="tel" />{errors.phone && <span className="text-red-700">{errors.phone.message}</span>}</label>
    <label className="grid gap-1 text-sm">GSTIN (optional)<Input {...register('gstin')} autoCapitalize="characters" />{errors.gstin && <span className="text-red-700">{errors.gstin.message}</span>}</label>
    <label className="grid gap-1 text-sm">Delivery pincode<Input inputMode="numeric" {...register('pincode')} />{errors.pincode && <span className="text-red-700">{errors.pincode.message}</span>}</label>
    <label className="grid gap-1 text-sm">Quantity<Input type="number" min={intent === 'sample' ? 1 : moq} {...register('quantity')} />{errors.quantity && <span className="text-red-700">{errors.quantity.message}</span>}</label>
    <div className="flex items-center gap-2 self-end pb-2"><input id="customBranding" type="checkbox" {...register('customBranding')} /><Label htmlFor="customBranding">Custom branding required</Label></div>
    {status && <p role="alert" className="text-sm text-red-700 sm:col-span-2">{status}</p>}
    <div className="flex justify-end gap-3 sm:col-span-2"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button disabled={isSubmitting}>{isSubmitting ? 'Sending…' : intent === 'sample' ? 'Request sample kit' : 'Send quote request'}</Button></div>
  </form>
}
