import { Injectable } from '@nestjs/common';

/**
 * Payment gateway boundary (A2.6: online payments are a future integration). Phase 3 records manual / offline
 * payments only; the MANUAL gateway accepts the record and returns no external reference. A real gateway (Razorpay /
 * Stripe …) replaces this provider when the owner supplies an account (GAPS).
 */
export abstract class PaymentGateway {
  abstract record(p: {
    tenantId: string;
    subscriptionId: string;
    amount: string;
    currency: string;
  }): Promise<{ gateway: string; gatewayRef: string | null }>;
}

@Injectable()
export class ManualPaymentGateway extends PaymentGateway {
  record(): Promise<{ gateway: string; gatewayRef: string | null }> {
    return Promise.resolve({ gateway: 'MANUAL', gatewayRef: null });
  }
}
