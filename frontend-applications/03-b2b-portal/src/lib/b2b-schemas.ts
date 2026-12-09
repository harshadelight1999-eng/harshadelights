import { z } from 'zod'

export const gstinSchema = z.string().trim().optional().or(z.literal('')).refine((value) => !value || /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(value.toUpperCase()), 'Enter a valid 15-character GSTIN')

export const leadSchema = z.object({
  companyName: z.string().trim().min(2, 'Company name is required').max(160),
  gstin: gstinSchema,
  buyerType: z.enum(['Corporate', 'HoReCa', 'Retailer', 'Event']),
  pincode: z.string().regex(/^[1-9][0-9]{5}$/, 'Enter a valid 6-digit delivery pincode'),
  quantity: z.coerce.number().int().min(1, 'Quantity must be at least one'),
  customBranding: z.boolean().default(false),
  name: z.string().trim().min(2, 'Contact name is required').max(120),
  email: z.string().trim().email('Enter a valid email address'),
  phone: z.string().trim().regex(/^[6-9][0-9]{9}$/, 'Enter a valid 10-digit Indian mobile number'),
  productId: z.string().min(1),
  sku: z.string().min(1),
  intent: z.enum(['rfq', 'sample']),
})

export type B2BLeadInput = z.infer<typeof leadSchema>
