// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The normalized events an adapter reports from a verified webhook — the provider's facts in one
 * vocabulary, declared once. The runtime maps each fact onto the outcome the contract declared for
 * the block that opened it; an adapter never names an outcome or a state of the tenant's record.
 *
 * An event is built from the state the provider answers when asked, never from the webhook's body:
 * the body only says that something changed and where to look.
 *
 * - `payment.*` — a single charge's checkout, or a subscription's first authorization, settled;
 * - `subscription.*` — what the provider ran on a live subscription. `changed` is reported when a
 *   change TAKES EFFECT, never when it is scheduled: at the provider's confirmation for one that is
 *   immediate, and at the period's renewal for one at the period's end;
 * - `refund.*` — a refund the provider settled.
 *
 * `event_id` is the provider's id of the event, the runtime's deduplication key.
 */

import { z } from 'zod';
import { MoneySchema } from './money.js';
import { PaymentIdempotencyKeySchema, ProviderRefSchema } from './wire.js';

export const PAYMENT_EVENT_TYPES = [
    'payment.succeeded',
    'payment.failed',
    'payment.expired',
    'subscription.activated',
    'subscription.renewed',
    'subscription.past_due',
    'subscription.canceled',
    'subscription.changed',
    'refund.succeeded',
    'refund.failed',
] as const;
export const PaymentEventTypeSchema = z.enum(PAYMENT_EVENT_TYPES);
export type PaymentEventType = z.infer<typeof PaymentEventTypeSchema>;

export const NormalizedPaymentEventSchema = z
    .object({
        event_id: z.string().min(1).max(256),
        type: PaymentEventTypeSchema,
        occurred_at: z.iso.datetime({ offset: true }),
        /** The provider's reference of the payment, subscription or refund the event is about. */
        provider_ref: ProviderRefSchema,
        /** The idempotency key it was created with, when the provider carries it back. */
        reference: PaymentIdempotencyKeySchema.optional(),
        /** The charge's amount, on an event that settles one. */
        amount: MoneySchema.optional(),
        /** What the provider kept, and what reached the merchant, when it says. */
        fee: MoneySchema.optional(),
        net: MoneySchema.optional(),
        /** The end of the period now paid for, on a subscription event. */
        current_period_end: z.iso.datetime({ offset: true }).optional(),
    })
    .strict();
export type NormalizedPaymentEvent = z.infer<typeof NormalizedPaymentEventSchema>;
