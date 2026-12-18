// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import type { CheckoutRequest, ConformanceFixture, ProviderSession, WebhookDelivery } from '@zarel-ai/payment-port';
import { createStripeAdapter, signStripeWebhook, STRIPE_SIGNATURE_HEADER } from '../../src/index';
import { StripeDouble } from './double';

export const SECRET_KEY = 'sk_test_0123456789abcdef';
export const WEBHOOK_SECRET = 'whsec_0123456789abcdef';
export const NOW = new Date('2026-12-14T10:00:00.000Z');
export const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const AT = NOW.toISOString();

export const freshDouble = (): { double: StripeDouble; session: ProviderSession } => {
    const double = new StripeDouble(SECRET_KEY, NOW_SECONDS);
    return { double, session: { http: double, api_key: SECRET_KEY } };
};

export const checkoutRequest = (key: string): CheckoutRequest => ({
    idempotency_key: key,
    currency_code: 'USD',
    lines: [
        { description: 'Pizza', quantity: 2, unit_amount: '10.25' },
        { description: 'Delivery', quantity: 1, unit_amount: '5' },
    ],
    payer: {},
    return_url: 'https://shop.example.test/orders/1',
    expires_at: '2026-12-14T11:00:00.000Z',
});

export const eventBody = (id: string, type: string, object: Record<string, unknown>): string => JSON.stringify({ id, object: 'event', type, created: NOW_SECONDS, data: { object } });

/** An event signed as Stripe signs it, over the exact bytes of its body. */
export const delivery = (body: string, secret = WEBHOOK_SECRET, ts = NOW_SECONDS): WebhookDelivery => {
    const raw = new TextEncoder().encode(body);
    return { raw_body: raw, headers: { [STRIPE_SIGNATURE_HEADER]: signStripeWebhook(secret, raw, ts) } };
};

export async function buildFixture(): Promise<ConformanceFixture> {
    const { double, session } = freshDouble();
    const adapter = createStripeAdapter();
    const opened = await adapter.createCheckout(session, checkoutRequest('checkout-key-0001'));
    if (opened.status !== 'accepted') throw new Error('the fixture could not open its checkout');
    const paid = double.pay('checkout-key-0001');
    const intent = double.sessionOf('checkout-key-0001').payment_intent ?? '';
    const refunded = await adapter.refund(session, { idempotency_key: 'refund-key-0000', payment: paid, amount: { amount: '5', currency_code: 'USD' } });
    if (refunded.status !== 'accepted') throw new Error('the fixture could not refund');
    const expiring = await adapter.createCheckout(session, checkoutRequest('checkout-key-0003'));
    if (expiring.status !== 'accepted') throw new Error('the fixture could not open a second checkout');
    double.expire('checkout-key-0003');
    const expired = double.sessionOf('checkout-key-0003').id;

    const completed = eventBody('evt_0001', 'checkout.session.completed', { id: paid, object: 'checkout.session' });
    return {
        api_key: SECRET_KEY,
        webhook_secret: WEBHOOK_SECRET,
        now: NOW,
        provider: double,
        webhooks: [
            {
                name: 'a paid checkout, partly refunded', delivery: delivery(completed), expect: 'verified', provider: double, event_id: 'evt_0001',
                subject: { by: 'provider_ref', kind: 'payment', provider_ref: paid },
                events: [
                    {
                        event_id: 'evt_0001', type: 'payment.succeeded', occurred_at: AT, provider_ref: paid, reference: 'checkout-key-0001',
                        amount: { amount: '25.5', currency_code: 'USD' }, fee: { amount: '1.17', currency_code: 'USD' }, net: { amount: '24.33', currency_code: 'USD' },
                    },
                    { event_id: `evt_0001:refund:${refunded.value.provider_ref}`, type: 'refund.succeeded', occurred_at: AT, provider_ref: refunded.value.provider_ref, reference: 'refund-key-0000', amount: { amount: '5', currency_code: 'USD' } },
                ],
            },
            {
                name: 'a refund, found through its payment intent', delivery: delivery(eventBody('evt_0002', 'refund.created', { id: refunded.value.provider_ref, object: 'refund', payment_intent: intent })),
                expect: 'verified', provider: double, event_id: 'evt_0002', subject: { by: 'provider_ref', kind: 'payment', provider_ref: intent },
                events: [
                    { event_id: `evt_0002:refund:${refunded.value.provider_ref}`, type: 'refund.succeeded', occurred_at: AT, provider_ref: refunded.value.provider_ref, reference: 'refund-key-0000', amount: { amount: '5', currency_code: 'USD' } },
                ],
            },
            {
                name: 'an expired checkout', delivery: delivery(eventBody('evt_0003', 'checkout.session.expired', { id: expired, object: 'checkout.session' })), expect: 'verified', provider: double,
                event_id: 'evt_0003', subject: { by: 'provider_ref', kind: 'payment', provider_ref: expired },
                events: [{ event_id: 'evt_0003', type: 'payment.expired', occurred_at: new Date(double.sessionOf('checkout-key-0003').expires_at * 1000).toISOString(), provider_ref: expired, reference: 'checkout-key-0003' }],
            },
            { name: 'no signature', delivery: { raw_body: delivery(completed).raw_body, headers: {} }, expect: 'refused', refusal: 'missing_signature' },
            { name: 'signed under another secret', delivery: delivery(completed, 'whsec_attacker'), expect: 'refused', refusal: 'bad_signature' },
            { name: 'an unreadable signature', delivery: { raw_body: delivery(completed).raw_body, headers: { [STRIPE_SIGNATURE_HEADER]: 't=abc,v1=00' } }, expect: 'refused', refusal: 'malformed' },
            { name: 'a signed body that is no event of a payment', delivery: delivery('{"hello":"world"}'), expect: 'refused', refusal: 'malformed' },
        ],
        requests: {
            checkout: checkoutRequest('checkout-key-0002'),
            refund: { idempotency_key: 'refund-key-0001', payment: paid, amount: { amount: '5', currency_code: 'USD' } },
        },
    };
}
