// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * What the payments edge hands an adapter, and what an adapter answers.
 *
 * Every request that creates or changes something carries an IDEMPOTENCY KEY, the id of the
 * directive the edge claimed. The adapter sends it to the provider as that provider's idempotency
 * key, when the provider has one, and always as its external reference, so a reconciliation can find
 * what was created even when the provider's answer never arrived.
 *
 * Every call answers one of three things, and the difference between the last two is the whole
 * point of the protocol: a call that may have gone out is NEVER sent again without its key.
 *
 * - `accepted`: the provider answered and did it;
 * - `refused`: the provider answered and did not do it — nothing happened;
 * - `unknown`: no answer the adapter can read — it may or may not have happened.
 */

import { z } from 'zod';
import { CurrencyCodeSchema, DecimalAmountSchema, MoneySchema } from './money.js';

export const PaymentIdempotencyKeySchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/, 'an idempotency key is 8 to 128 letters, digits, `_` or `-`');
export type PaymentIdempotencyKey = z.infer<typeof PaymentIdempotencyKeySchema>;

/** What the provider calls the thing it created, opaque to everyone else. */
export const ProviderRefSchema = z.string().min(1).max(256);
export type ProviderRef = z.infer<typeof ProviderRefSchema>;

const IsoInstantSchema = z.iso.datetime({ offset: true });

/** An ISO 8601 period of whole days, weeks, months or years (`P1M`, `P1Y`, `P2W`). */
export const BillingIntervalSchema = z.string().regex(/^P(?:[1-9]\d*[DWMY])$/, 'an ISO 8601 period of days, weeks, months or years');
export type BillingInterval = z.infer<typeof BillingIntervalSchema>;

export const LineItemSchema = z
    .object({
        description: z.string().min(1).max(256),
        quantity: z.number().int().min(1),
        unit_amount: DecimalAmountSchema,
    })
    .strict();
export type LineItem = z.infer<typeof LineItemSchema>;

/**
 * Who pays, as far as the provider needs to know. The runtime keeps no address; when the provider
 * asks for an email, the edge reads a verified one from custody, and otherwise the payer types it
 * on the provider's page.
 */
export const PayerSchema = z.object({ email: z.email().optional() }).strict();
export type Payer = z.infer<typeof PayerSchema>;

export const CheckoutRequestSchema = z
    .object({
        idempotency_key: PaymentIdempotencyKeySchema,
        currency_code: CurrencyCodeSchema,
        lines: z.array(LineItemSchema).min(1),
        payer: PayerSchema,
        /** Where the provider's page sends the payer back. */
        return_url: z.url(),
        expires_at: IsoInstantSchema,
    })
    .strict();
export type CheckoutRequest = z.infer<typeof CheckoutRequestSchema>;

export const SubscriptionRequestSchema = z
    .object({
        idempotency_key: PaymentIdempotencyKeySchema,
        currency_code: CurrencyCodeSchema,
        item: LineItemSchema,
        interval: BillingIntervalSchema,
        /** The first charge's date, when it is not the authorization's (a change a provider cannot prorate). */
        starts_at: IsoInstantSchema.optional(),
        payer: PayerSchema,
        return_url: z.url(),
        expires_at: IsoInstantSchema,
    })
    .strict();
export type SubscriptionRequest = z.infer<typeof SubscriptionRequestSchema>;

/** When a change or a cancellation takes effect. */
export const EffectiveSchema = z.enum(['immediately', 'period_end']);
export type Effective = z.infer<typeof EffectiveSchema>;

export const SubscriptionChangeRequestSchema = z
    .object({
        idempotency_key: PaymentIdempotencyKeySchema,
        subscription: ProviderRefSchema,
        item: LineItemSchema,
        effective: EffectiveSchema,
    })
    .strict();
export type SubscriptionChangeRequest = z.infer<typeof SubscriptionChangeRequestSchema>;

export const SubscriptionCancelRequestSchema = z
    .object({
        idempotency_key: PaymentIdempotencyKeySchema,
        subscription: ProviderRefSchema,
        effective: EffectiveSchema,
    })
    .strict();
export type SubscriptionCancelRequest = z.infer<typeof SubscriptionCancelRequestSchema>;

export const RefundRequestSchema = z
    .object({
        idempotency_key: PaymentIdempotencyKeySchema,
        /** The provider's reference of the payment (or the subscription's charge) it returns. */
        payment: ProviderRefSchema,
        amount: MoneySchema,
    })
    .strict();
export type RefundRequest = z.infer<typeof RefundRequestSchema>;

/** A hosted checkout the payer completes on the provider's page. */
export const CheckoutOpenedSchema = z
    .object({
        provider_ref: ProviderRefSchema,
        checkout_url: z.url(),
        expires_at: IsoInstantSchema,
    })
    .strict();
export type CheckoutOpened = z.infer<typeof CheckoutOpenedSchema>;

/** A change, cancellation or refund the provider took; its effect arrives as an event. */
export const OperationAcceptedSchema = z.object({ provider_ref: ProviderRefSchema }).strict();
export type OperationAccepted = z.infer<typeof OperationAcceptedSchema>;

/** What to look up: by the provider's own reference, or by the idempotency key it was created with. */
export type StateQuery =
    | { readonly by: 'provider_ref'; readonly kind: 'payment' | 'subscription'; readonly provider_ref: ProviderRef }
    | { readonly by: 'reference'; readonly kind: 'payment' | 'subscription'; readonly reference: PaymentIdempotencyKey };

export const PAYMENT_STATES = ['open', 'succeeded', 'failed', 'expired', 'partially_refunded', 'refunded'] as const;
export const SUBSCRIPTION_STATES = ['pending', 'active', 'past_due', 'canceled'] as const;

/** What the provider says a thing is now — the only source a webhook is normalized from. */
export type ProviderState =
    | {
        readonly kind: 'payment';
        readonly provider_ref: ProviderRef;
        readonly reference?: PaymentIdempotencyKey;
        readonly status: (typeof PAYMENT_STATES)[number];
        readonly amount: z.infer<typeof MoneySchema>;
    }
    | {
        readonly kind: 'subscription';
        readonly provider_ref: ProviderRef;
        readonly reference?: PaymentIdempotencyKey;
        readonly status: (typeof SUBSCRIPTION_STATES)[number];
        readonly current_period_end?: string;
        readonly cancel_at_period_end: boolean;
    };

/** The three answers of a call to the provider. */
export type ProviderCall<T> =
    | { readonly status: 'accepted'; readonly value: T }
    | { readonly status: 'refused'; readonly code: string }
    | { readonly status: 'unknown' };
