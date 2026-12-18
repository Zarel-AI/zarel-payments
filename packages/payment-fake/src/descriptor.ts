// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The fake provider's descriptor. It declares no `vendor`: no company operates it.
 *
 * It offers everything the port can describe, so a dev or test composition can exercise every
 * contract block against it — both modes, lines, idempotent creation, changes with proration and a
 * deferred start, and a signed timestamp with a replay window.
 */

import { definePaymentProvider } from '@zarel-ai/payment-port';

/** How old a signed timestamp may be, in seconds. */
export const FAKE_REPLAY_WINDOW_SECONDS = 300;

export const FAKE_PAYMENT_PROVIDER = definePaymentProvider({
    provider: 'fake',
    modes: ['one_time', 'recurring'],
    currencies: [
        { code: 'ARS', exponent: 2 },
        { code: 'BRL', exponent: 2 },
        { code: 'CLP', exponent: 0 },
        { code: 'COP', exponent: 2 },
        { code: 'EUR', exponent: 2 },
        { code: 'MXN', exponent: 2 },
        { code: 'USD', exponent: 2 },
    ],
    // The contract's own span (`PAYMENT_CHECKOUT_LIFETIME_MINUTES`): the fake imposes none.
    checkout_lifetime_minutes: { min: 30, max: 1440 },
    line_items: true,
    computes_taxes: false,
    idempotent_create: true,
    subscription_change: { proration: true, deferred_start: true },
    webhook_signature: { scheme: 'hmac_sha256', replay_window_seconds: FAKE_REPLAY_WINDOW_SECONDS },
    version: 1,
});

export type FakePaymentProviderId = typeof FAKE_PAYMENT_PROVIDER.provider;
