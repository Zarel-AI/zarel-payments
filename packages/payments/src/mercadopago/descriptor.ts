// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * MercadoPago's descriptor — what the provider can do, declared once and light: it imports only the port, so
 * `installed-providers.ts` (the one module a runtime source may import) holds it without the adapter.
 *
 * One-time checkouts and refunds only: the issue's scope is the trial's checkout, and a descriptor declares exactly
 * what is built (a recurring provider also declares `subscription_change`). MercadoPago charges in the currency of the
 * seller's country, so USD is not listed. Exponents are the digits MercadoPago charges in (CLP and COP have none).
 */
import { definePaymentProvider } from '@zarel-ai/payment-port';

/** How old a signed timestamp may be, in seconds. */
export const MERCADOPAGO_REPLAY_WINDOW_SECONDS = 300;

export const MERCADOPAGO_PAYMENT_PROVIDER = definePaymentProvider({
    provider: 'mercadopago',
    vendor: 'mercadopago',
    modes: ['one_time'],
    currencies: [
        { code: 'ARS', exponent: 2 },
        { code: 'BRL', exponent: 2 },
        { code: 'CLP', exponent: 0 },
        { code: 'COP', exponent: 0 },
        { code: 'MXN', exponent: 2 },
        { code: 'PEN', exponent: 2 },
        { code: 'UYU', exponent: 2 },
    ],
    // MercadoPago documents no bound on a preference's `expiration_date_to` (it must be a date in the future), so the span is the contract's own.
    checkout_lifetime_minutes: { min: 30, max: 1440 },
    line_items: true,
    computes_taxes: false,
    // A preference is created under `external_reference` and `X-Idempotency-Key`, but nothing documents that the
    // preferences endpoint dedupes on the header, so a create is found again by its reference instead.
    idempotent_create: false,
    webhook_signature: { scheme: 'hmac_sha256', replay_window_seconds: MERCADOPAGO_REPLAY_WINDOW_SECONDS },
    version: 1,
});
