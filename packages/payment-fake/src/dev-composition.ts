// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The dev composition's widening, declared ONCE (`docs/policies/payments.md` §2).
 *
 * Every process that installs a provider set has a dev entry point under its package's `dev/`, and each hands its production
 * set to this function and its own `main` the result. The widening is an explicit argument, never read from the environment, so
 * a production entry — which never imports this package — cannot be given the fake by a flag.
 */

import { installPaymentProviders, type InstalledPaymentProviders, type PaymentProviderDescriptor } from '@zarel-ai/payment-port';
import { FAKE_PAYMENT_PROVIDER } from './descriptor.js';

/** The set `installed` widened with the fake provider, installed. */
export function withFakePaymentProvider<const D extends readonly PaymentProviderDescriptor[]>(
    installed: D,
): InstalledPaymentProviders<D[number]['provider'] | typeof FAKE_PAYMENT_PROVIDER.provider> {
    return installPaymentProviders([...installed, FAKE_PAYMENT_PROVIDER]);
}
