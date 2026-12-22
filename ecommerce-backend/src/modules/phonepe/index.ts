/**
 * Medusa v2 payment provider module entry for PhonePe.
 *
 * Register in ecommerce-backend/medusa-config.js:
 *   modules: {
 *     payment: {
 *       resolve: "@medusajs/payment",
 *       options: { providers: [{ resolve: "./src/modules/phonepe", id: "phonepe" }] }
 *     }
 *   }
 *
 * The adapter (gateway client + provider logic) lives in ./adapter and has no
 * @medusajs imports, so it can still be type-checked on its own.
 */

import { ModuleProvider, Modules } from "@medusajs/framework/utils";
import PhonePePaymentProviderService from "./service";

export * from "./adapter";

export default ModuleProvider(Modules.PAYMENT, {
  services: [PhonePePaymentProviderService],
});
