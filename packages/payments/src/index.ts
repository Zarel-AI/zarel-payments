// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * @zarel-ai/payments — Zarel's first-party payment-provider adapters, and the set a production
 * composition installs. A runtime source imports only `@zarel-ai/payments/installed-providers`.
 */

export { INSTALLED_PAYMENT_PROVIDERS } from './installed-providers.js';
export type { InstalledPaymentProviderId } from './installed-providers.js';
export * from './mercadopago/index.js';
export * from './stripe/index.js';
