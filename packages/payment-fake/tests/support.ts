// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * A fake provider with a known history, and the conformance fixture read from it. Every id is
 * deterministic (one sequence per provider), so the expected events below are written by hand rather
 * than read back from the adapter under test.
 */
import type { CheckoutRequest, ConformanceFixture, PaymentAdapter, ProviderSession, SubscriptionRequest, WebhookDelivery } from '@zarel-ai/payment-port';
import { createFakePaymentAdapter, FAKE_SIGNATURE_HEADER, FakePaymentProvider, signFakeWebhook } from '../src/index';

export const API_KEY = 'sk_test_fake_0001';
export const WEBHOOK_SECRET = 'whsec_fake_0001';
export const NOW = new Date('2026-11-12T10:00:00.000Z');
const AT = NOW.toISOString();

export function freshProvider(now: () => Date = () => NOW): { provider: FakePaymentProvider; adapter: PaymentAdapter; session: ProviderSession } {
    const provider = new FakePaymentProvider({ apiKey: API_KEY, webhookSecret: WEBHOOK_SECRET, now });
    return { provider, adapter: createFakePaymentAdapter(), session: { http: provider, api_key: API_KEY } };
}

export const checkoutRequest = (key: string): CheckoutRequest => ({
    idempotency_key: key,
    currency_code: 'USD',
    lines: [
        { description: 'Pizza', quantity: 2, unit_amount: '10.25' },
        { description: 'Delivery', quantity: 1, unit_amount: '5' },
    ],
    payer: {},
    return_url: 'https://shop.example.test/orders/1',
    expires_at: '2026-11-12T11:00:00.000Z',
});

export const subscriptionRequest = (key: string): SubscriptionRequest => ({
    idempotency_key: key,
    currency_code: 'USD',
    item: { description: 'Pro plan', quantity: 1, unit_amount: '49.9' },
    interval: 'P1M',
    payer: {},
    return_url: 'https://zarel.example.test/profile/billing',
    expires_at: '2026-11-12T11:00:00.000Z',
});

const signed = (body: string, secret = WEBHOOK_SECRET): WebhookDelivery => {
    const raw = new TextEncoder().encode(body);
    return { raw_body: raw, headers: { [FAKE_SIGNATURE_HEADER]: signFakeWebhook(secret, Math.floor(NOW.getTime() / 1000), raw) } };
};

export async function buildFixture(): Promise<ConformanceFixture> {
    const { provider, adapter, session } = freshProvider();

    const checkout = await adapter.createCheckout(session, checkoutRequest('checkout-key-0001')); // pay_1
    if (checkout.status !== 'accepted') throw new Error('the fixture could not open its checkout');
    const paid = provider.pay(checkout.value.provider_ref); // evt_2
    const subscription = await adapter.createSubscription(session, subscriptionRequest('subscription-key-0001')); // sub_3
    if (subscription.status !== 'accepted') throw new Error('the fixture could not open its subscription');
    const activated = provider.pay(subscription.value.provider_ref); // evt_4
    const renewed = provider.renew(subscription.value.provider_ref); // evt_5

    return {
        api_key: API_KEY,
        webhook_secret: WEBHOOK_SECRET,
        now: NOW,
        provider,
        webhooks: [
            {
                name: 'a paid checkout', delivery: paid, expect: 'verified', provider, event_id: 'evt_2',
                subject: { by: 'provider_ref', kind: 'payment', provider_ref: 'pay_1' },
                events: [{ event_id: 'evt_2', type: 'payment.succeeded', occurred_at: AT, provider_ref: 'pay_1', reference: 'checkout-key-0001', amount: { amount: '25.5', currency_code: 'USD' } }],
            },
            {
                name: 'an authorized subscription', delivery: activated, expect: 'verified', provider, event_id: 'evt_4',
                subject: { by: 'provider_ref', kind: 'subscription', provider_ref: 'sub_3' },
                events: [{
                    event_id: 'evt_4', type: 'subscription.activated', occurred_at: AT, provider_ref: 'sub_3', reference: 'subscription-key-0001',
                    amount: { amount: '49.9', currency_code: 'USD' }, current_period_end: '2026-12-12T10:00:00.000Z',
                }],
            },
            {
                name: 'a renewal', delivery: renewed, expect: 'verified', provider, event_id: 'evt_5',
                subject: { by: 'provider_ref', kind: 'subscription', provider_ref: 'sub_3' },
                events: [{
                    event_id: 'evt_5', type: 'subscription.renewed', occurred_at: AT, provider_ref: 'sub_3', reference: 'subscription-key-0001',
                    amount: { amount: '49.9', currency_code: 'USD' }, current_period_end: '2027-01-12T10:00:00.000Z',
                }],
            },
            { name: 'no signature', delivery: { raw_body: paid.raw_body, headers: {} }, expect: 'refused', refusal: 'missing_signature' },
            { name: 'signed under another secret', delivery: signed('{"event":"evt_2","object":"payment","id":"pay_1"}', 'whsec_attacker'), expect: 'refused', refusal: 'bad_signature' },
            { name: 'an unreadable signature', delivery: { raw_body: paid.raw_body, headers: { [FAKE_SIGNATURE_HEADER]: 't=abc,v1=00' } }, expect: 'refused', refusal: 'malformed' },
            { name: 'a signed body that names no event', delivery: signed('{"hello":"world"}'), expect: 'refused', refusal: 'malformed' },
        ],
        requests: {
            checkout: checkoutRequest('checkout-key-0002'),
            subscription: subscriptionRequest('subscription-key-0002'),
            change: { idempotency_key: 'change-key-0001', subscription: 'sub_3', item: { description: 'Corp plan', quantity: 3, unit_amount: '99' }, effective: 'period_end' },
            cancel: { idempotency_key: 'cancel-key-0001', subscription: 'sub_3', effective: 'period_end' },
            refund: { idempotency_key: 'refund-key-0001', payment: 'pay_1', amount: { amount: '5', currency_code: 'USD' } },
        },
    };
}
