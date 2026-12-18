// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The real payment providers a production composition installs — declared ONCE, here.
 *
 * The runtime names no provider (`docs/policies/payments.md`). A composition root that must judge a
 * contract's `provider`, or pick an adapter, is handed `installPaymentProviders(…)` of this set, and
 * never a descriptor of its own choosing. Shipping a provider is adding its descriptor here; no
 * runtime source changes. A publish judges a contract against this set when it is written, and the deploy's
 * conformance step (`deploy-conformance`) judges every stored contract against it again, because a
 * release that moves the set moves what the stored contracts are held to.
 *
 * Its type is the union of the real ids. A dev or test composition widens it with the fake provider
 * (`[...INSTALLED_PAYMENT_PROVIDERS, FAKE_PAYMENT_PROVIDER]`, from `@zarel-ai/payment-fake`); this
 * module never imports the fake, and no production source may (`payment-fake-is-never-in-production`
 * in `.dependency-cruiser.cjs`), so `fake` reaches production by no path.
 *
 * It lives on the light `@zarel-ai/payments/installed-providers` subpath, which imports only
 * `@zarel-ai/payment-port`, and it is the one module of this package a runtime source may import.
 * MercadoPago is the first: the trial's checkout. Stripe is the second: the delivery solution's checkout, in US dollars. Each
 * descriptor is the light half of its directory (`./mercadopago`, `./stripe`); its adapter is `createMercadoPagoAdapter` or
 * `createStripeAdapter`, which only the payments edge installs.
 */
import type { PaymentProviderDescriptor } from '@zarel-ai/payment-port';
import { MERCADOPAGO_PAYMENT_PROVIDER } from './mercadopago/descriptor.js';
import { STRIPE_PAYMENT_PROVIDER } from './stripe/descriptor.js';

export const INSTALLED_PAYMENT_PROVIDERS = Object.freeze([MERCADOPAGO_PAYMENT_PROVIDER, STRIPE_PAYMENT_PROVIDER] as const) satisfies readonly PaymentProviderDescriptor[];

export type InstalledPaymentProviderId = (typeof INSTALLED_PAYMENT_PROVIDERS)[number]['provider'];
