// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * Stripe's descriptor — what the provider can do, declared once and light: it imports only the port, so
 * `installed-providers.ts` (the one module a runtime source may import) holds it without the adapter.
 *
 * One-time Checkout Sessions and refunds, in US dollars. A descriptor declares exactly what is built:
 *
 * - `recurring` is NOT declared. A subscription needs a Checkout Session in `subscription` mode over recurring prices, the
 *   port's subscription states read from the Subscription and its Invoices, a period's renewal and a change's proration
 *   normalized into `subscription.*` events, and a cancellation at the period's end. None of it is built, nothing needs it,
 *   and a tenant that declares `recurring` on this provider is refused at its publish.
 * - Only USD is listed. Stripe charges in many currencies with exponents of its own (zero- and three-decimal ones); a currency
 *   joins the list with its exponent when a delivery needs it and its exponent is read from Stripe's currency table.
 *
 * Source: https://docs.stripe.com/api/checkout/sessions/create (amounts "in the smallest currency unit"; USD's is the cent).
 */
import { definePaymentProvider } from '@zarel-ai/payment-port';

/** How old a signed timestamp may be, in seconds: Stripe's libraries' own default tolerance (https://docs.stripe.com/webhooks). */
export const STRIPE_REPLAY_WINDOW_SECONDS = 300;

export const STRIPE_PAYMENT_PROVIDER = definePaymentProvider({
    provider: 'stripe',
    vendor: 'stripe',
    modes: ['one_time'],
    currencies: [{ code: 'USD', exponent: 2 }],
    // `expires_at` is "anywhere from 30 minutes to 24 hours after Checkout Session creation", measured from the moment STRIPE creates the
    // session, seconds after the runtime stamped the deadline: 30 minutes exactly is refused (400), and 24 hours exactly is refused the
    // same way. Whole minutes, so the span is 31 to 1439.
    checkout_lifetime_minutes: { min: 31, max: 1439 },
    line_items: true,
    computes_taxes: false,
    // Every POST accepts `Idempotency-Key` and replays the first answer for 24 hours (https://docs.stripe.com/api/idempotent_requests).
    idempotent_create: true,
    webhook_signature: { scheme: 'hmac_sha256', replay_window_seconds: STRIPE_REPLAY_WINDOW_SECONDS },
    version: 1,
});
