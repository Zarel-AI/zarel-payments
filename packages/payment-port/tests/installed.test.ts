// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import { definePaymentProvider, installPaymentProviders, type PaymentProviderDescriptor } from '../src/index';

const descriptor = <const Id extends string>(provider: Id): PaymentProviderDescriptor<Id> => definePaymentProvider({
    provider,
    modes: ['one_time'],
    currencies: [{ code: 'USD', exponent: 2 }],
    checkout_lifetime_minutes: { min: 30, max: 1440 },
    line_items: true,
    computes_taxes: false,
    idempotent_create: true,
    webhook_signature: { scheme: 'hmac_sha256' },
    version: 1,
});

describe('a composition installs a set of payment providers', () => {
    it('resolves an installed id and nothing else', () => {
        const installed = installPaymentProviders([descriptor('one'), descriptor('two')]);
        expect(installed.resolve('two')?.provider).toBe('two');
        expect(installed.resolve('three')).toBeUndefined();
        expect(installed.descriptors.map((d) => d.provider)).toEqual(['one', 'two']);
    });

    it('types the set as the union of its ids', () => {
        const installed = installPaymentProviders([descriptor('one'), descriptor('two')]);
        const ids: readonly ('one' | 'two')[] = installed.descriptors.map((d) => d.provider);
        expect(ids).toHaveLength(2);
    });

    it('refuses one id installed twice', () => {
        expect(() => installPaymentProviders([descriptor('one'), descriptor('one')])).toThrow(/installed twice/);
    });

    it('installs an empty set, which resolves nothing', () => {
        expect(installPaymentProviders([]).resolve('one')).toBeUndefined();
    });
});
