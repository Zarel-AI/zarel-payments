// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import type { PaymentAdapter } from '@zarel-ai/payment-port';
import { INSTALLED_PAYMENT_PROVIDERS } from '@zarel-ai/payments/installed-providers';
import { INSTALLED_PAYMENT_ADAPTERS, adaptersByProvider } from '../src/installed-adapters';

const adapterOf = (provider: string): PaymentAdapter => ({ descriptor: { provider } } as unknown as PaymentAdapter);

describe('an edge installs the adapters its composition hands it, by provider id', () => {
    it('keys each adapter by its descriptor', () => {
        const a = adapterOf('alpha');
        const b = adapterOf('beta');
        const byId = adaptersByProvider([a, b]);
        expect(byId.get('alpha')).toBe(a);
        expect(byId.get('beta')).toBe(b);
        expect(byId.size).toBe(2);
    });

    it('refuses two adapters under one provider id', () => {
        expect(() => adaptersByProvider([adapterOf('alpha'), adapterOf('alpha')])).toThrow('installed twice');
    });

    it('holds exactly one adapter for each provider production installs, each declaring that descriptor', () => {
        expect(Object.isFrozen(INSTALLED_PAYMENT_ADAPTERS)).toBe(true);
        expect(INSTALLED_PAYMENT_ADAPTERS.map((a) => a.descriptor)).toEqual([...INSTALLED_PAYMENT_PROVIDERS]);
    });
});
