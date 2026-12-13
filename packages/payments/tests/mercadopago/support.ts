// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import type { CheckoutRequest, ConformanceFixture, ProviderSession, WebhookDelivery } from '@zarel-ai/payment-port';
import { createMercadoPagoAdapter, MERCADOPAGO_REQUEST_ID_HEADER, MERCADOPAGO_SIGNATURE_HEADER, signMercadoPagoWebhook } from '../../src/index';
import { MercadoPagoDouble } from './double';

export const ACCESS_TOKEN = 'TEST-1234567890-access-token';
export const WEBHOOK_SECRET = 'mp-webhook-secret-0001';
export const NOW = new Date('2026-12-05T10:00:00.000Z');
const AT = NOW.toISOString();

export const freshDouble = (): { double: MercadoPagoDouble; session: ProviderSession } => {
    const double = new MercadoPagoDouble(ACCESS_TOKEN, AT);
    return { double, session: { http: double, api_key: ACCESS_TOKEN } };
};

export const checkoutRequest = (key: string): CheckoutRequest => ({
    idempotency_key: key,
    currency_code: 'ARS',
    lines: [
        { description: 'Pizza', quantity: 2, unit_amount: '10.25' },
        { description: 'Delivery', quantity: 1, unit_amount: '5' },
    ],
    payer: {},
    return_url: 'https://shop.example.test/orders/1',
    expires_at: '2026-12-05T11:00:00.000Z',
});

const notification = (dataId: number | string): string => JSON.stringify({
    action: 'payment.updated', api_version: 'v1', data: { id: String(dataId) }, date_created: AT, id: 99, live_mode: false, type: 'payment', user_id: '55',
});

/** A notification signed as MercadoPago signs it, for `requestId`. */
export const delivery = (dataId: number | string, requestId: string, secret = WEBHOOK_SECRET, body = notification(dataId), unit: 'seconds' | 'milliseconds' = 'seconds'): WebhookDelivery => ({
    raw_body: new TextEncoder().encode(body),
    headers: {
        [MERCADOPAGO_REQUEST_ID_HEADER]: requestId,
        [MERCADOPAGO_SIGNATURE_HEADER]: signMercadoPagoWebhook(secret, String(dataId), requestId, unit === 'seconds' ? Math.floor(NOW.getTime() / 1000) : NOW.getTime()),
    },
});

export async function buildFixture(): Promise<ConformanceFixture> {
    const { double, session } = freshDouble();
    const adapter = createMercadoPagoAdapter();
    const checkout = await adapter.createCheckout(session, checkoutRequest('checkout-key-0001'));
    if (checkout.status !== 'accepted') throw new Error('the fixture could not open its checkout');
    const paid = double.pay('checkout-key-0001'); // 1002
    const refunded = await adapter.refund(session, { idempotency_key: 'refund-key-0000', payment: String(paid), amount: { amount: '5', currency_code: 'ARS' } });
    if (refunded.status !== 'accepted') throw new Error('the fixture could not refund');
    const failed = (await adapter.createCheckout(session, checkoutRequest('checkout-key-0003')));
    if (failed.status !== 'accepted') throw new Error('the fixture could not open a second checkout');
    const rejected = double.pay('checkout-key-0003'); // 1005
    double.settle(rejected, 'rejected', 'cc_rejected_other_reason');

    return {
        api_key: ACCESS_TOKEN,
        webhook_secret: WEBHOOK_SECRET,
        now: NOW,
        provider: double,
        webhooks: [
            {
                name: 'a paid checkout, partly refunded', delivery: delivery(paid, 'req-0001'), expect: 'verified', signature_covers_only: 'event_and_subject', provider: double, event_id: 'req-0001',
                subject: { by: 'provider_ref', kind: 'payment', provider_ref: String(paid) },
                events: [
                    {
                        event_id: 'req-0001', type: 'payment.succeeded', occurred_at: AT, provider_ref: String(paid), reference: 'checkout-key-0001',
                        amount: { amount: '25.5', currency_code: 'ARS' }, fee: { amount: '1.5', currency_code: 'ARS' }, net: { amount: '24', currency_code: 'ARS' },
                    },
                    { event_id: `req-0001:refund:${refunded.value.provider_ref}`, type: 'refund.succeeded', occurred_at: AT, provider_ref: refunded.value.provider_ref, reference: 'refund-key-0000', amount: { amount: '5', currency_code: 'ARS' } },
                ],
            },
            {
                name: 'a rejected payment', delivery: delivery(rejected, 'req-0002'), expect: 'verified', signature_covers_only: 'event_and_subject', provider: double, event_id: 'req-0002',
                subject: { by: 'provider_ref', kind: 'payment', provider_ref: String(rejected) },
                events: [{ event_id: 'req-0002', type: 'payment.failed', occurred_at: AT, provider_ref: String(rejected), reference: 'checkout-key-0003' }],
            },
            { name: 'no signature', delivery: { raw_body: delivery(paid, 'r').raw_body, headers: {} }, expect: 'refused', refusal: 'missing_signature' },
            { name: 'signed under another secret', delivery: delivery(paid, 'req-0003', 'whsec_attacker'), expect: 'refused', refusal: 'bad_signature' },
            { name: 'an unreadable signature', delivery: { ...delivery(paid, 'req-0004'), headers: { [MERCADOPAGO_REQUEST_ID_HEADER]: 'req-0004', [MERCADOPAGO_SIGNATURE_HEADER]: 'ts=abc,v1=00' } }, expect: 'refused', refusal: 'malformed' },
            { name: 'a signed body that is no payment notification', delivery: delivery(paid, 'req-0005', WEBHOOK_SECRET, '{"hello":"world"}'), expect: 'refused', refusal: 'malformed' },
        ],
        requests: {
            checkout: checkoutRequest('checkout-key-0002'),
            refund: { idempotency_key: 'refund-key-0001', payment: String(paid), amount: { amount: '5', currency_code: 'ARS' } },
        },
    };
}
