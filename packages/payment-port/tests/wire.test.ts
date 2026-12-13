// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import { CheckoutRequestSchema, MoneySchema, NormalizedPaymentEventSchema, PaymentIdempotencyKeySchema } from '../src/index';

describe('what crosses the port', () => {
    it('carries an amount as a decimal string, never a float', () => {
        expect(MoneySchema.safeParse({ amount: '10.50', currency_code: 'USD' }).success).toBe(true);
        expect(MoneySchema.safeParse({ amount: 10.5, currency_code: 'USD' }).success).toBe(false);
        expect(MoneySchema.safeParse({ amount: '-1', currency_code: 'USD' }).success).toBe(false);
        expect(MoneySchema.safeParse({ amount: '1.12345', currency_code: 'USD' }).success).toBe(false);
        expect(MoneySchema.safeParse({ amount: '01', currency_code: 'USD' }).success).toBe(false);
    });

    it('takes a directive id as an idempotency key, and refuses one too short to be unique', () => {
        expect(PaymentIdempotencyKeySchema.safeParse('6f1c2a7e-0b8d-4c55-9a3e-2b1d0c9e8f7a').success).toBe(true);
        expect(PaymentIdempotencyKeySchema.safeParse('abc').success).toBe(false);
    });

    it('refuses a checkout with no line', () => {
        expect(CheckoutRequestSchema.safeParse({
            idempotency_key: 'directive-0001', currency_code: 'USD', lines: [], payer: {},
            return_url: 'https://example.test/back', expires_at: '2026-11-12T10:00:00Z',
        }).success).toBe(false);
    });

    it('refuses an event type outside the normalized vocabulary', () => {
        expect(NormalizedPaymentEventSchema.safeParse({
            event_id: 'e1', type: 'charge.captured', occurred_at: '2026-11-12T10:00:00Z', provider_ref: 'p1',
        }).success).toBe(false);
    });
});
