exports.up = async function(knex) {
  await knex.schema.alterTable('products', (table) => {
    table.string('pack_size', 100).nullable();
    table.integer('master_carton_qty').nullable();
    table.integer('moq').nullable();
    table.integer('shelf_life_months').nullable();
    table.string('hsn_code', 20).nullable();
    table.decimal('gst_rate', 5, 2).nullable();
    table.string('supplier_brand', 255).nullable();
    table.enum('sourcing_type', ['branded_resale', 'white_label', 'curated_hamper']).nullable();
    table.jsonb('tier_pricing').nullable();
  });

  await knex.schema.alterTable('whatsapp_orders', (table) => {
    table.string('lead_type', 30).defaultTo('b2b_inquiry').notNullable();
    table.string('company_name', 255).nullable();
    table.string('gstin', 15).nullable();
    table.string('buyer_type', 30).nullable();
    table.string('delivery_pincode', 6).nullable();
    table.integer('target_quantity').nullable();
    table.boolean('custom_branding').defaultTo(false);
  });
};

exports.down = async function(knex) {
  await knex.schema.alterTable('whatsapp_orders', (table) => {
    table.dropColumn('custom_branding');
    table.dropColumn('target_quantity');
    table.dropColumn('delivery_pincode');
    table.dropColumn('buyer_type');
    table.dropColumn('gstin');
    table.dropColumn('company_name');
    table.dropColumn('lead_type');
  });

  await knex.schema.alterTable('products', (table) => {
    table.dropColumn('tier_pricing');
    table.dropColumn('sourcing_type');
    table.dropColumn('supplier_brand');
    table.dropColumn('gst_rate');
    table.dropColumn('hsn_code');
    table.dropColumn('shelf_life_months');
    table.dropColumn('moq');
    table.dropColumn('master_carton_qty');
    table.dropColumn('pack_size');
  });
};
