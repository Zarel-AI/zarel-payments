// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import { definePaymentProvider } from '@zarel-ai/payment-port';
import { FAKE_PAYMENT_PROVIDER, withFakePaymentProvider } from '../src/index.js';

describe('withFakePaymentProvider', () => {
    it('installs the fake beside the production set, never instead of it', () => {
        const real = definePaymentProvider({ ...FAKE_PAYMENT_PROVIDER, provider: 'real', vendor: 'acme' });
        const set = withFakePaymentProvider([real]);
        expect(set.resolve('fake')).toBe(FAKE_PAYMENT_PROVIDER);
        expect(set.resolve('real')?.provider).toBe('real');
        expect(set.resolve('other')).toBeUndefined();
    });

    it('widens an empty production set to the fake alone', () => {
        expect(withFakePaymentProvider([] as const).descriptors).toEqual([FAKE_PAYMENT_PROVIDER]);
    });
});
