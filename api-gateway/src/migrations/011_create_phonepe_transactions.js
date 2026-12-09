exports.up = async function(knex) {
  await knex.schema.createTable('phonepe_transactions', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'))
    table.string('merchant_order_id', 100).notNullable().unique()
    table.string('phonepe_transaction_id', 100).nullable()
    table.string('medusa_cart_id', 100).nullable()
    table.string('medusa_order_id', 100).nullable()
    table.string('provider', 20).notNullable().defaultTo('phonepe')
    table.string('status', 30).notNullable().defaultTo('PENDING')
    table.bigInteger('amount_paise').notNullable()
    table.jsonb('request_metadata').nullable()
    table.jsonb('callback_payload').nullable()
    table.timestamp('verified_at').nullable()
    table.timestamps(true, true)
    table.index(['status'])
    table.index(['phonepe_transaction_id'])
  })

  await knex.schema.createTable('phonepe_refunds', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'))
    table.string('merchant_order_id', 100).notNullable()
    table.string('refund_id', 100).notNullable().unique()
    table.bigInteger('amount_paise').notNullable()
    table.string('status', 30).notNullable().defaultTo('PENDING')
    table.jsonb('response_payload').nullable()
    table.timestamps(true, true)
  })
}

exports.down = async function(knex) {
  await knex.schema.dropTableIfExists('phonepe_refunds')
  await knex.schema.dropTableIfExists('phonepe_transactions')
}
