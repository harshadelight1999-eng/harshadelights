import { BeforeInsert, Column, Entity, Index, JoinColumn, OneToOne } from "typeorm";
import { Product as MedusaProduct } from "@medusajs/medusa";
import { generateEntityId } from "@medusajs/medusa/dist/utils";

@Entity()
export class ProductConfectionery {
  @Column({ type: "varchar", primary: true })
  id: string;

  @OneToOne(() => MedusaProduct, { onDelete: "CASCADE" })
  @JoinColumn({ name: "product_id" })
  product: MedusaProduct;

  @Index()
  @Column({ type: "varchar" })
  product_id: string;

  @Column({ type: "varchar", nullable: true })
  category_type: string;

  @Column({ type: "varchar", nullable: true })
  subcategory: string;

  @Column({ type: "text", nullable: true })
  ingredients: string;

  @Column({ type: "text", nullable: true })
  nutritional_info: string;

  @Column({ type: "text", nullable: true })
  allergen_info: string;

  @Column({ type: "varchar", nullable: true })
  shelf_life_days: string;

  @Column({ type: "integer", nullable: true })
  shelf_life_months: number;

  @Column({ type: "varchar", nullable: true })
  storage_instructions: string;

  @Column({ type: "varchar", nullable: true })
  packaging_type: string;

  @Column({ type: "varchar", nullable: true })
  pack_size: string;

  @Column({ type: "integer", nullable: true })
  master_carton_qty: number;

  @Column({ type: "decimal", precision: 10, scale: 3, nullable: true })
  net_weight_grams: number;

  @Column({ type: "decimal", precision: 10, scale: 3, nullable: true })
  gross_weight_grams: number;

  @Column({ type: "varchar", nullable: true })
  origin_country: string;

  @Column({ type: "varchar", nullable: true })
  brand_name: string;

  @Column({ type: "varchar", nullable: true })
  supplier_brand: string;

  @Column({ type: "varchar", nullable: true })
  sourcing_type: "branded_resale" | "white_label" | "curated_hamper";

  @Column({ type: "varchar", nullable: true })
  manufacturer_name: string;

  @Column({ type: "varchar", nullable: true })
  fssai_license: string;

  @Column({ type: "boolean", default: false })
  is_organic: boolean;

  @Column({ type: "boolean", default: false })
  is_vegan: boolean;

  @Column({ type: "boolean", default: false })
  is_gluten_free: boolean;

  @Column({ type: "boolean", default: false })
  is_sugar_free: boolean;

  @Column({ type: "varchar", nullable: true })
  taste_profile: string;

  @Column({ type: "varchar", nullable: true })
  texture: string;

  @Column({ type: "integer", nullable: true })
  minimum_order_quantity: number;

  @Column({ type: "integer", nullable: true })
  moq: number;

  @Column({ type: "integer", nullable: true })
  maximum_order_quantity: number;

  @Column({ type: "boolean", default: true })
  requires_batch_tracking: boolean;

  @Column({ type: "boolean", default: true })
  requires_expiry_tracking: boolean;

  @Column({ type: "varchar", nullable: true })
  hsn_code: string;

  @Column({ type: "decimal", precision: 5, scale: 2, nullable: true })
  gst_rate: number;

  @Column({ type: "text", nullable: true })
  tier_pricing: string;

  @Column({ type: "text", nullable: true })
  special_handling_instructions: string;

  @Column({ type: "varchar", nullable: true })
  temperature_requirements: string;

  @Column({ type: "text", nullable: true })
  marketing_description: string;

  @Column({ type: "text", nullable: true })
  serving_suggestions: string;

  @Column({ type: "varchar", nullable: true })
  seasonal_availability: string;

  @Column({ type: "text", nullable: true })
  recipe_notes: string;

  @Column({ type: "decimal", precision: 10, scale: 2, nullable: true })
  cost_price: number;

  @Column({ type: "varchar", nullable: true })
  supplier_code: string;

  @Column({ type: "boolean", default: false })
  is_made_to_order: boolean;

  @Column({ type: "integer", nullable: true })
  preparation_time_hours: number;

  @Column({ type: "text", nullable: true })
  quality_parameters: string;

  @Column({ type: "varchar", nullable: true })
  certification: string;

  @Column({ type: "timestamp with time zone", default: () => "CURRENT_TIMESTAMP" })
  created_at: Date;

  @Column({ type: "timestamp with time zone", default: () => "CURRENT_TIMESTAMP" })
  updated_at: Date;

  @BeforeInsert()
  private beforeInsert(): void {
    this.id = generateEntityId(this.id, "pc");
  }
}

export default ProductConfectionery;
