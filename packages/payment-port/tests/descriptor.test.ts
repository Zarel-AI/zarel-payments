// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import { PaymentProviderDescriptorSchema, definePaymentProvider } from '../src/index';

const valid = {
    provider: 'acme-pay',
    vendor: 'acme',
    modes: ['one_time', 'recurring'],
    currencies: [{ code: 'USD', exponent: 2 }, { code: 'BRL', exponent: 2 }],
    checkout_lifetime_minutes: { min: 30, max: 1440 },
    line_items: true,
    computes_taxes: false,
    idempotent_create: true,
    subscription_change: { proration: true, deferred_start: false },
    webhook_signature: { scheme: 'hmac_sha256', replay_window_seconds: 300 },
    version: 1,
} as const;

describe('the payment-provider descriptor', () => {
    it('parses a provider that declares everything the port describes', () => {
        expect(PaymentProviderDescriptorSchema.safeParse(valid).success).toBe(true);
    });

    it('parses a provider no vendor operates', () => {
        const { vendor: _vendor, ...unowned } = valid;
        expect(PaymentProviderDescriptorSchema.safeParse(unowned).success).toBe(true);
    });

    it.each([
        ['a card field, which no descriptor may carry', { ...valid, card_fields: ['number'] }],
        ['a mode listed twice', { ...valid, modes: ['one_time', 'one_time'] }],
        ['a currency listed twice', { ...valid, currencies: [{ code: 'USD', exponent: 2 }, { code: 'USD', exponent: 0 }] }],
        ['a lower-case currency', { ...valid, currencies: [{ code: 'usd', exponent: 2 }] }],
        ['a bare code, with no exponent', { ...valid, currencies: ['USD'] }],
        ['an exponent past the port\'s four digits', { ...valid, currencies: [{ code: 'USD', exponent: 5 }] }],
        ['a negative exponent', { ...valid, currencies: [{ code: 'USD', exponent: -1 }] }],
        ['a fractional exponent', { ...valid, currencies: [{ code: 'USD', exponent: 1.5 }] }],
        ['no mode', { ...valid, modes: [] }],
        ['no checkout life', { ...valid, checkout_lifetime_minutes: undefined }],
        ['a checkout life whose minimum is past its maximum', { ...valid, checkout_lifetime_minutes: { min: 60, max: 30 } }],
        ['a checkout life of zero minutes', { ...valid, checkout_lifetime_minutes: { min: 0, max: 30 } }],
        ['recurring charges without saying what a change can do', { ...valid, subscription_change: undefined }],
        ['what a change can do on a provider that runs no recurring charge', { ...valid, modes: ['one_time'] }],
        ['a vendor too short to search source for', { ...valid, vendor: 'ac' }],
        ['a vendor of two words', { ...valid, vendor: 'acme-pay' }],
        ['an upper-case id', { ...valid, provider: 'Acme' }],
        ['an unknown signature scheme', { ...valid, webhook_signature: { scheme: 'md5' } }],
    ])('refuses %s', (_label, descriptor) => {
        expect(PaymentProviderDescriptorSchema.safeParse(descriptor).success).toBe(false);
    });

    it('definePaymentProvider keeps the id, freezes the result, and throws at load on a broken descriptor', () => {
        const d = definePaymentProvider(valid);
        const id: 'acme-pay' = d.provider;
        expect(id).toBe('acme-pay');
        expect(Object.isFrozen(d)).toBe(true);
        expect(() => definePaymentProvider({ ...valid, modes: [] })).toThrow();
    });
});
