/**
 * Medusa v2 payment provider service for PhonePe.
 *
 * Delegates every call to PhonePeMedusaPaymentProvider, which talks only to
 * the api-gateway. No PhonePe credentials live in Medusa.
 */

import { AbstractPaymentProvider } from "@medusajs/framework/utils";
import type {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  PaymentSessionStatus,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "@medusajs/framework/types";
import {
  loadPhonePeGatewayConfig,
  PhonePeGatewayClient,
  PhonePeMedusaPaymentProvider,
} from "./adapter";

export interface PhonePePaymentProviderOptions {
  gatewayUrl?: string;
  gatewayApiKey?: string;
  timeoutMs?: number;
  paymentEnabled?: boolean;
}

function toNumber(value: unknown): number {
  if (value && typeof value === "object" && "numeric" in value) {
    return Number((value as { numeric: unknown }).numeric);
  }
  return Number(value);
}

function toSessionStatus(state: unknown): PaymentSessionStatus {
  switch (state) {
    case "COMPLETED":
      return "authorized";
    case "PENDING":
      return "pending";
    case "EXPIRED":
    case "FAILED":
      return "error";
    default:
      return "pending";
  }
}

function readEnv(): Record<string, string | undefined> {
  const runtime = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process;
  return (runtime && runtime.env) || {};
}

export default class PhonePePaymentProviderService extends AbstractPaymentProvider<PhonePePaymentProviderOptions> {
  static identifier = "phonepe";

  protected readonly adapter_: PhonePeMedusaPaymentProvider;

  constructor(container: Record<string, unknown>, options: PhonePePaymentProviderOptions = {}) {
    super(container, options);
    const env: Record<string, string | undefined> = {
      ...readEnv(),
      ...(options.gatewayUrl ? { PHONEPE_GATEWAY_URL: options.gatewayUrl } : {}),
      ...(options.gatewayApiKey ? { PHONEPE_GATEWAY_API_KEY: options.gatewayApiKey } : {}),
      ...(options.timeoutMs ? { PHONEPE_GATEWAY_TIMEOUT_MS: String(options.timeoutMs) } : {}),
      ...(options.paymentEnabled === false ? { PHONEPE_PAYMENT_ENABLED: "false" } : {}),
    };
    this.adapter_ = new PhonePeMedusaPaymentProvider(
      new PhonePeGatewayClient(loadPhonePeGatewayConfig(env))
    );
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const result = await this.adapter_.initiatePayment({
      amount: toNumber(input.amount),
      currency_code: input.currency_code,
      data: input.data,
      context: input.context as Record<string, unknown> | undefined,
    });
    return {
      id: result.id,
      data: result.data,
      status: toSessionStatus(result.data.state),
    };
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const result = await this.adapter_.authorizePayment(input.data || {});
    return {
      status: result.status as PaymentSessionStatus,
      data: result.data,
    };
  }

  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const result = await this.adapter_.capturePayment(input.data || {});
    return { data: result.data };
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    // PhonePe Standard Checkout V2 has no cancel endpoint. The gateway state
    // machine and reconciliation own the final state of the attempt.
    return { data: input.data || {} };
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    return { data: input.data || {} };
  }

  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    const data = input.data || {};
    return { data, status: toSessionStatus(data.state) };
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const result = await this.adapter_.refundPayment(input.data || {}, toNumber(input.amount));
    return { data: result.data };
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const data = await this.adapter_.retrievePayment(input.data || {});
    return { data };
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const data = await this.adapter_.retrievePayment(input.data || {});
    return { status: toSessionStatus(data.state), data };
  }

  async getWebhookActionAndData(
    payload: ProviderWebhookPayload["payload"]
  ): Promise<WebhookActionResult> {
    const result = await this.adapter_.getWebhookActionAndData({
      data: (payload && payload.data) || {},
    });
    if (result.action === "not_supported" || !result.data) {
      return { action: "not_supported" };
    }
    return {
      action: result.action,
      data: {
        session_id: String(result.data.session_id || ""),
        amount: toNumber(result.data.amount),
      },
    };
  }
}
