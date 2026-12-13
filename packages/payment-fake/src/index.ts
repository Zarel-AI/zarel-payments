// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * @zarel-ai/payment-fake — the fake payment provider, for dev and test compositions only.
 *
 * It moves no money. A dev or test composition widens its installed set with
 * `FAKE_PAYMENT_PROVIDER`; production's composition never depends on this package, so a contract
 * naming `fake` against production names a provider that is not installed.
 */

export { FAKE_PAYMENT_PROVIDER, FAKE_REPLAY_WINDOW_SECONDS } from './descriptor.js';
export type { FakePaymentProviderId } from './descriptor.js';
export { createFakePaymentAdapter } from './adapter.js';
export { FakePaymentProvider } from './provider.js';
export type { FakePaymentProviderOptions } from './provider.js';
export { FAKE_SIGNATURE_HEADER, signFakeWebhook } from './signature.js';
export { withFakePaymentProvider } from './dev-composition.js';
