// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The payment-provider descriptor: what a provider can do, shipped as code by its adapter.
 *
 * A composition declares the set of providers it installs and is handed that set; there is no
 * per-tenant registry, and the runtime never names a provider. A contract's `payments.services`
 * names a provider by its `provider` id, and the publish refuses an id the composition did not
 * install, or a mode, a currency, a checkout life or a change its descriptor does not declare.
 *
 * `vendor` names the company that operates the provider. It is what the runtime may never spell,
 * and the gate that holds that reads it from here: an id alone is too short a word to search source
 * for. A provider nobody operates — the fake one a dev or test composition installs — has none.
 *
 * There is no field for card data and there never will be one: checkout is hosted by the provider.
 */

import { z } from 'zod';
import { CurrencyCodeSchema } from './money.js';

export const PaymentProviderIdSchema = z.string().regex(/^[a-z][a-z0-9-]*$/, 'a provider id is lower-case letters, digits and `-`');
export type PaymentProviderId = z.infer<typeof PaymentProviderIdSchema>;

/** The company that operates a provider, as one lower-case word. */
export const PaymentVendorSchema = z.string().regex(/^[a-z][a-z0-9]{2,}$/, 'a vendor is one lower-case word of at least three characters');
export type PaymentVendor = z.infer<typeof PaymentVendorSchema>;

/** A single charge, or a recurring one the provider runs. */
export const PAYMENT_MODES = ['one_time', 'recurring'] as const;
export const PaymentModeSchema = z.enum(PAYMENT_MODES);
export type PaymentMode = z.infer<typeof PaymentModeSchema>;

/** How a provider signs the webhooks it sends. */
export const WEBHOOK_SIGNATURE_SCHEMES = ['hmac_sha256'] as const;
export const WebhookSignatureSchema = z
    .object({
        scheme: z.enum(WEBHOOK_SIGNATURE_SCHEMES),
        /** How old a signed timestamp may be before it is refused as a replay; absent when the provider signs none. */
        replay_window_seconds: z.number().int().positive().optional(),
    })
    .strict();
export type WebhookSignature = z.infer<typeof WebhookSignatureSchema>;

/** What a provider offers for changing a live subscription. */
export const SubscriptionChangeSupportSchema = z
    .object({
        /** It changes the item or quantity in place and prorates by its own policy. */
        proration: z.boolean(),
        /** It accepts a new subscription whose first charge is at a date in the future. */
        deferred_start: z.boolean(),
    })
    .strict();
export type SubscriptionChangeSupport = z.infer<typeof SubscriptionChangeSupportSchema>;

/**
 * A currency a provider takes, with the number of fractional digits it charges in. The provider
 * declares the exponent because providers disagree with ISO 4217 for some codes; there is no ISO
 * table in the runtime and no fallback. The port's `MoneySchema` stays the four-digit ceiling.
 */
export const ProviderCurrencySchema = z
    .object({
        code: CurrencyCodeSchema,
        exponent: z.number().int().min(0).max(4),
    })
    .strict();
export type ProviderCurrency = z.infer<typeof ProviderCurrencySchema>;

/**
 * The checkout life a provider accepts, in whole minutes, both ends included: the span between the checkout's creation and its
 * `expires_at`. A provider measures from the moment IT creates the page, which is after the runtime stamped the deadline, so a
 * bound the provider documents to the second is declared with the margin the request's trip needs. A publish refuses a service whose
 * `checkout_lifetime_minutes` falls outside it; no deadline is ever shortened or lengthened to fit.
 */
export const CheckoutLifetimeSchema = z
    .object({
        min: z.number().int().positive(),
        max: z.number().int().positive(),
    })
    .strict()
    .refine((l) => l.min <= l.max, { message: 'a checkout life\'s minimum is not past its maximum' });
export type CheckoutLifetime = z.infer<typeof CheckoutLifetimeSchema>;

const unique = <T>(values: readonly T[]): boolean => new Set(values).size === values.length;

export const PaymentProviderDescriptorSchema = z
    .object({
        provider: PaymentProviderIdSchema,
        vendor: PaymentVendorSchema.optional(),
        modes: z.array(PaymentModeSchema).min(1).readonly(),
        currencies: z.array(ProviderCurrencySchema).min(1).readonly(),
        /** The checkout life it accepts, in minutes (see `CheckoutLifetimeSchema`). */
        checkout_lifetime_minutes: CheckoutLifetimeSchema,
        /** It accepts a checkout itemised in lines, not only a total. */
        line_items: z.boolean(),
        /** It computes the taxes of a checkout itself. */
        computes_taxes: z.boolean(),
        /** A create that carries the same idempotency key twice creates once. */
        idempotent_create: z.boolean(),
        /** Present exactly when it runs recurring charges. */
        subscription_change: SubscriptionChangeSupportSchema.optional(),
        webhook_signature: WebhookSignatureSchema,
        version: z.number().int().min(1),
    })
    .strict()
    .refine((d) => unique(d.modes), { message: 'a mode is listed twice', path: ['modes'] })
    .refine((d) => unique(d.currencies.map((c) => c.code)), { message: 'a currency is listed twice', path: ['currencies'] })
    .refine((d) => d.modes.includes('recurring') === (d.subscription_change !== undefined), {
        message: 'a provider declares what it offers for a subscription change exactly when it runs recurring charges',
        path: ['subscription_change'],
    });

export type PaymentProviderDescriptor<Id extends string = string> = Omit<z.infer<typeof PaymentProviderDescriptorSchema>, 'provider'> & {
    readonly provider: Id;
};

/**
 * Parse a descriptor and keep its id as a literal type, so a composition's installed set has the
 * union of its ids as a type (`(typeof SET)[number]['provider']`). A descriptor that does not parse
 * throws here, at module load, rather than reaching a composition.
 */
export function definePaymentProvider<const Id extends string>(
    descriptor: z.input<typeof PaymentProviderDescriptorSchema> & { readonly provider: Id },
): Readonly<PaymentProviderDescriptor<Id>> {
    const parsed = PaymentProviderDescriptorSchema.parse(descriptor);
    return Object.freeze({ ...parsed, provider: descriptor.provider });
}
