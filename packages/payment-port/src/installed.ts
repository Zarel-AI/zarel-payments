// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The set of payment providers ONE composition installs.
 *
 * A composition root declares its set once and hands it, as this value, to whatever must judge a
 * provider id: the publish that refuses a provider outside it, the edge that picks an adapter. Nothing
 * reads a set from ambient state, so which providers exist is decided by what a composition root
 * imports. Production's set is the real providers alone; a dev or test composition widens it with the
 * fake one, and a contract naming the fake against production is an unknown provider.
 */

import type { PaymentProviderDescriptor } from './descriptor.js';

export interface InstalledPaymentProviders<Id extends string = string> {
    readonly descriptors: readonly PaymentProviderDescriptor<Id>[];
    /** The descriptor installed under `id`, or `undefined` for an id this composition did not install. */
    resolve(id: string): PaymentProviderDescriptor<Id> | undefined;
}

/** Install a set of descriptors. Two descriptors under one id are a broken declaration, refused here. */
export function installPaymentProviders<const D extends readonly PaymentProviderDescriptor[]>(
    descriptors: D,
): InstalledPaymentProviders<D[number]['provider']> {
    const byId = new Map<string, PaymentProviderDescriptor<D[number]['provider']>>();
    for (const d of descriptors) {
        if (byId.has(d.provider)) throw new Error(`the payment provider \`${d.provider}\` is installed twice`);
        byId.set(d.provider, d);
    }
    return Object.freeze({
        descriptors: Object.freeze([...byId.values()]),
        resolve: (id: string) => byId.get(id),
    });
}
