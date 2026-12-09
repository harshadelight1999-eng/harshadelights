import { createColumnHelper, getCoreRowModel, useReactTable } from '@tanstack/react-table'
import type { ProductWithPricing } from '@/types'

const column = createColumnHelper<ProductWithPricing>()
const columns = [
  column.accessor('sku', { header: 'SKU' }),
  column.accessor('name', { header: 'Product' }),
  column.accessor('pack_size', { header: 'Pack size' }),
  column.accessor('minimumOrderQuantity', { header: 'MOQ' }),
  column.accessor((row) => row.tier_pricing?.[0]?.unit_price, { id: 'tier1', header: '10+ units' }),
  column.accessor((row) => row.tier_pricing?.[1]?.unit_price, { id: 'tier2', header: '50+ units' }),
  column.accessor((row) => row.tier_pricing?.[2]?.unit_price, { id: 'tier3', header: '200+ units' }),
  column.accessor('gst_rate', { header: 'GST' }),
]

export function RateCardTable({ products }: { products: ProductWithPricing[] }) {
  const table = useReactTable({ data: products, columns, getCoreRowModel: getCoreRowModel() })
  return <div className="overflow-x-auto rounded-lg border bg-white"><table className="w-full text-left text-sm"><thead className="bg-slate-50 text-slate-700">{table.getHeaderGroups().map(group => <tr key={group.id}>{group.headers.map(header => <th key={header.id} className="whitespace-nowrap px-4 py-3 font-semibold">{header.isPlaceholder ? null : typeof header.column.columnDef.header === 'string' ? header.column.columnDef.header : header.id}</th>)}</tr>)}</thead><tbody>{table.getRowModel().rows.map(row => <tr key={row.id} className="border-t">{row.getVisibleCells().map(cell => <td key={cell.id} className="whitespace-nowrap px-4 py-3">{String(cell.getValue() ?? '—')}</td>)}</tr>)}</tbody></table></div>
}
