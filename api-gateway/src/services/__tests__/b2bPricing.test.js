const { getTierPrice, validateB2BProduct } = require('./b2bPricing');

describe('B2B product pricing validation', () => {
  const spec = {
    pack_size: '200 g pouch', master_carton_qty: 24, moq: 10, shelf_life_months: 6,
    hsn_code: '210690', gst_rate: 5, supplier_brand: 'Harsha Delights', sourcing_type: 'branded_resale',
    tier_pricing: [
      { min_quantity: 10, max_quantity: 49, unit_price: 80 },
      { min_quantity: 50, max_quantity: 199, unit_price: 72 },
      { min_quantity: 200, max_quantity: null, unit_price: 65 },
    ],
  };

  test('validates required data and tier boundaries', () => expect(validateB2BProduct(spec)).toEqual([]));
  test('computes server-owned tier price and GST', () => expect(getTierPrice(spec, 50)).toEqual({ unit_price: 72, subtotal: 3600, gst: 180, total: 3780, hsn_code: '210690', gst_rate: 5 }));
  test('rejects below-MOQ quantities', () => expect(() => getTierPrice(spec, 9)).toThrow('Quantity must be at least 10'));
  test('rejects invalid tax metadata', () => expect(validateB2BProduct({ ...spec, gst_rate: 101 })).toContain('gst_rate must be between 0 and 100'));
});
