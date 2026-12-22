/**
 * Migration 010: PhonePe Payment Gateway tables.
 *
 * phonepe_payment_attempts  one row per payment attempt, persisted BEFORE the
 *                           PhonePe create call. UNIQUE merchant_order_id gives
 *                           idempotent create. ERP sync columns enforce at-most-
 *                           once sync via an atomic claim.
 * phonepe_refund_attempts   UNIQUE merchant_refund_id, plus a partial UNIQUE
 *                           index allowing only ONE PENDING refund per order.
 * phonepe_webhook_events    inbox with UNIQUE event_key for duplicate webhooks.
 */

exports.up = async function up(knex) {
  await knex.schema.createTable('phonepe_payment_attempts', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.string('merchant_order_id', 63).notNullable().unique();
    table.string('phonepe_order_id', 100).nullable();
    table.string('order_id', 64).notNullable();
    table.bigInteger('amount_paise').notNullable();
    table.string('currency', 3).notNullable().defaultTo('INR');
    table.string('state', 20).notNullable();
    table.text('redirect_url').nullable();
    table.timestamp('expires_at', { useTz: true }).nullable();
    table.jsonb('customer').nullable();
    table.jsonb('items').nullable();
    table.jsonb('meta').nullable();
    table.jsonb('raw_last_response').nullable();
    table.text('failure_reason').nullable();
    table.string('source', 20).notNullable().defaultTo('api');
    table.timestamp('completed_at', { useTz: true }).nullable();
    table.timestamp('erp_synced_at', { useTz: true }).nullable();
    table.timestamp('erp_sync_claimed_at', { useTz: true }).nullable();
    table.integer('erp_sync_attempts').notNullable().defaultTo(0);
    table.text('erp_sync_error').nullable();
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

    table.index(['state', 'updated_at']);
    table.index(['order_id']);
    table.index(['completed_at']);
  });

  await knex.schema.createTable('phonepe_refund_attempts', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.string('merchant_refund_id', 63).notNullable().unique();
    table
      .string('merchant_order_id', 63)
      .notNullable()
      .references('merchant_order_id')
      .inTable('phonepe_payment_attempts');
    table.bigInteger('amount_paise').notNullable();
    table.string('state', 20).notNullable();
    table.text('reason').nullable();
    table.jsonb('raw_last_response').nullable();
    table.timestamp('completed_at', { useTz: true }).nullable();
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

    table.index(['merchant_order_id']);
  });

  // At most one open (PENDING) refund per order.
  await knex.raw(
    "CREATE UNIQUE INDEX phonepe_one_open_refund_per_order ON phonepe_refund_attempts (merchant_order_id) WHERE state = 'PENDING'"
  );

  await knex.schema.createTable('phonepe_webhook_events', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.string('event_key', 64).notNullable().unique();
    table.string('event', 64).notNullable();
    table.string('merchant_order_id', 63).nullable();
    table.jsonb('payload').nullable();
    table.string('status', 20).notNullable().defaultTo('received');
    table.text('error').nullable();
    table.timestamp('received_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('processed_at', { useTz: true }).nullable();

    table.index(['status']);
    table.index(['merchant_order_id']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('phonepe_webhook_events');
  await knex.schema.dropTableIfExists('phonepe_refund_attempts');
  await knex.schema.dropTableIfExists('phonepe_payment_attempts');
};
