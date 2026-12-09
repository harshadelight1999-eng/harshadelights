export type SourcingType = 'branded_resale' | 'white_label' | 'curated_hamper'

export interface TierPrice {
  min_quantity: number
  max_quantity: number | null
  unit_price: number
}

export interface B2BProductSpec {
  pack_size: string
  master_carton_qty: number
  moq: number
  shelf_life_months: number
  hsn_code: string
  gst_rate: number
  supplier_brand: string
  sourcing_type: SourcingType
  tier_pricing: TierPrice[]
}

export function validateB2BProduct(spec: Partial<B2BProductSpec>): string[] {
  const errors: string[] = []
  if (!spec.pack_size?.trim()) errors.push('pack_size is required')
  if (!Number.isInteger(spec.master_carton_qty) || Number(spec.master_carton_qty) < 1) errors.push('master_carton_qty must be a positive integer')
  if (!Number.isInteger(spec.moq) || Number(spec.moq) < 1) errors.push('moq must be a positive integer')
  if (!Number.isInteger(spec.shelf_life_months) || Number(spec.shelf_life_months) < 1) errors.push('shelf_life_months must be a positive integer')
  if (!/^\d{4,8}$/.test(spec.hsn_code || '')) errors.push('hsn_code must contain 4 to 8 digits')
  if (typeof spec.gst_rate !== 'number' || spec.gst_rate < 0 || spec.gst_rate > 100) errors.push('gst_rate must be between 0 and 100')
  if (!spec.supplier_brand?.trim()) errors.push('supplier_brand is required')
  if (!['branded_resale', 'white_label', 'curated_hamper'].includes(spec.sourcing_type || '')) errors.push('sourcing_type is invalid')
  const tiers = spec.tier_pricing
  if (!Array.isArray(tiers) || tiers.length !== 3) errors.push('exactly three tier_pricing entries are required')
  else {
    const ordered = [...tiers].sort((a, b) => a.min_quantity - b.min_quantity)
    if (ordered[0].min_quantity !== spec.moq) errors.push('the first pricing tier must start at MOQ')
    ordered.forEach((tier, index) => {
      if (!Number.isInteger(tier.min_quantity) || tier.min_quantity < 1 || !Number.isFinite(tier.unit_price) || tier.unit_price <= 0) errors.push(`tier ${index + 1} has invalid quantity or price`)
      if (index < ordered.length - 1 && (tier.max_quantity === null || tier.max_quantity < tier.min_quantity || tier.max_quantity + 1 !== ordered[index + 1].min_quantity)) errors.push(`tier ${index + 1} quantity bounds must be contiguous`)
      if (index === ordered.length - 1 && tier.max_quantity !== null) errors.push('the final tier must have no maximum quantity')
    })
  }
  return errors
}

export function getTierPrice(spec: B2BProductSpec, quantity: number) {
  const errors = validateB2BProduct(spec)
  if (errors.length) throw new Error(errors.join('; '))
  if (!Number.isInteger(quantity) || quantity < spec.moq) throw new Error(`Quantity must be at least ${spec.moq}`)
  const tier = spec.tier_pricing.find((item) => quantity >= item.min_quantity && (item.max_quantity === null || quantity <= item.max_quantity))
  if (!tier) throw new Error('Quantity is outside the configured pricing tiers')
  const subtotal = tier.unit_price * quantity
  const tax = Math.round(subtotal * spec.gst_rate) / 100
  return { unit_price: tier.unit_price, subtotal, gst: tax, total: subtotal + tax, hsn_code: spec.hsn_code, gst_rate: spec.gst_rate }
}
