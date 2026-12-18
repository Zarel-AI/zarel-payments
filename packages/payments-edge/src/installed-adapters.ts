// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The payment adapters a production edge installs — declared ONCE, here, beside `INSTALLED_PAYMENT_PROVIDERS` in
 * `@zarel-ai/payments/installed-providers` for the descriptors (`docs/policies/payments.md` §1).
 *
 * The edge's composition is handed its adapters as an argument: this list is production's, and a dev composition's entry
 * point under `dev/` hands it the list widened with the fake (§2). Nothing here, and nothing in `main`, reads a provider id
 * from the environment or loads an adapter by name. One adapter per descriptor of `INSTALLED_PAYMENT_PROVIDERS`, held by `installed-adapters.test`.
 */

import type { PaymentAdapter } from '@zarel-ai/payment-port';
import { createMercadoPagoAdapter, createStripeAdapter } from '@zarel-ai/payments';

export const INSTALLED_PAYMENT_ADAPTERS: readonly PaymentAdapter[] = Object.freeze([createMercadoPagoAdapter(), createStripeAdapter()]);

/** An edge's adapters by provider id. Two adapters under one id are a broken declaration, refused here. */
export function adaptersByProvider(adapters: readonly PaymentAdapter[]): ReadonlyMap<string, PaymentAdapter> {
    const byId = new Map<string, PaymentAdapter>();
    for (const adapter of adapters) {
        const id = adapter.descriptor.provider;
        if (byId.has(id)) throw new Error(`the payment adapter for \`${id}\` is installed twice`);
        byId.set(id, adapter);
    }
    return byId;
}
