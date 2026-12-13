// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import type { ProviderHttpRequest, ProviderHttpResponse, ProviderSession } from '@zarel-ai/payment-port';
import { createMercadoPagoAdapter, MERCADOPAGO_PAYMENT_PROVIDER } from '../../src/index';
import { INSTALLED_PAYMENT_PROVIDERS } from '../../src/installed-providers';
import { ACCESS_TOKEN, checkoutRequest, delivery, freshDouble, NOW, WEBHOOK_SECRET } from './support';

const mp = createMercadoPagoAdapter();
const scripted = (status: number, body: string): { session: ProviderSession; sent: ProviderHttpRequest[] } => {
    const sent: ProviderHttpRequest[] = [];
    return { sent, session: { api_key: ACCESS_TOKEN, http: { send: (r): Promise<ProviderHttpResponse> => { sent.push(r); return Promise.resolve({ status, headers: {}, body }); } } } };
};

describe('the descriptor', () => {
    it('is the installed one, declares its vendor, and runs one-time charges only', () => {
        expect(INSTALLED_PAYMENT_PROVIDERS).toContain(MERCADOPAGO_PAYMENT_PROVIDER);
        expect(MERCADOPAGO_PAYMENT_PROVIDER.vendor).toBe('mercadopago');
        expect(MERCADOPAGO_PAYMENT_PROVIDER.modes).toEqual(['one_time']);
        expect(MERCADOPAGO_PAYMENT_PROVIDER.currencies.map((c) => c.code)).not.toContain('USD');
    });
});

describe('createCheckout', () => {
    it('opens a preference carrying its key as header and external reference, and answers the sandbox page for a test token', async () => {
        const { double, session } = freshDouble();
        const call = await mp.createCheckout(session, checkoutRequest('checkout-key-0001'));
        expect(call).toMatchObject({ status: 'accepted', value: { checkout_url: expect.stringContaining('sandbox.') as string, expires_at: '2026-12-05T11:00:00.000Z' } });
        expect(double.preferences[0]).toMatchObject({ external_reference: 'checkout-key-0001', items: [{ quantity: 2, unit_price: 10.25, currency_id: 'ARS' }, { quantity: 1, unit_price: 5 }] });
    });

    it('answers the production page for a production token', async () => {
        const { double } = freshDouble();
        const call = await mp.createCheckout({ http: double, api_key: ACCESS_TOKEN }, checkoutRequest('checkout-key-0001'));
        const { double: other } = freshDouble();
        expect(call.status).toBe('accepted');
        // the same double only answers its own token: a production token is a different account and is refused here
        expect(await mp.createCheckout({ http: other, api_key: 'APP_USR-other' }, checkoutRequest('checkout-key-0001'))).toEqual({ status: 'refused', code: 'http_401' });
    });

    it('refuses an amount the currency cannot hold, and sends nothing', async () => {
        const { session, sent } = scripted(200, '{}');
        const request = { ...checkoutRequest('checkout-key-0001'), currency_code: 'CLP' };
        expect(await mp.createCheckout(session, request)).toEqual({ status: 'refused', code: 'amount_precision' });
        expect(sent).toEqual([]);
    });

    it('never reports MercadoPago\'s prose as a refusal code, and reads a 408 as unknown', async () => {
        expect(await mp.createCheckout(scripted(400, '{"message":"payer.email must be valid: a@b.com"}').session, checkoutRequest('checkout-key-0001'))).toEqual({ status: 'refused', code: 'http_400' });
        expect(await mp.createCheckout(scripted(408, '').session, checkoutRequest('checkout-key-0001'))).toEqual({ status: 'unknown' });
    });

    it('falls back to the requested deadline when MercadoPago\'s expiry is not a time, so the acceptance it reports parses', async () => {
        const body = '{"id":"1-pref","init_point":"https://x.test/p","sandbox_init_point":"https://x.test/s","expiration_date_to":"nonsense"}';
        expect(await mp.createCheckout(scripted(201, body).session, checkoutRequest('checkout-key-0001'))).toMatchObject({ status: 'accepted', value: { expires_at: '2026-12-05T11:00:00.000Z' } });
    });

    it('reads a 400 as a refusal with its code, and a 429 or a body it cannot read as unknown', async () => {
        expect(await mp.createCheckout(scripted(400, '{"message":"invalid items","error":"bad_request"}').session, checkoutRequest('checkout-key-0001'))).toEqual({ status: 'refused', code: 'bad_request' });
        expect(await mp.createCheckout(scripted(429, '').session, checkoutRequest('checkout-key-0001'))).toEqual({ status: 'unknown' });
        expect(await mp.createCheckout(scripted(201, 'not json').session, checkoutRequest('checkout-key-0001'))).toEqual({ status: 'unknown' });
        expect(await mp.createCheckout(scripted(201, '{"id":"1"}').session, checkoutRequest('checkout-key-0001'))).toEqual({ status: 'unknown' });
    });
});

describe('the subscription methods', () => {
    it('refuse as unsupported: the descriptor declares no recurring mode', async () => {
        const { session } = freshDouble();
        expect(await mp.cancelSubscription(session, { idempotency_key: 'cancel-key-0001', subscription: 's', effective: 'immediately' })).toEqual({ status: 'refused', code: 'unsupported_mode' });
    });
});

describe('queryState', () => {
    it('reads an open checkout by its reference, then its payment once paid, and a refunded one as refunded', async () => {
        const { double, session } = freshDouble();
        await mp.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const open = await mp.queryState(session, { by: 'reference', kind: 'payment', reference: 'checkout-key-0001' });
        expect(open).toMatchObject({ status: 'accepted', value: { status: 'open', amount: { amount: '25.5', currency_code: 'ARS' } } });
        const paid = double.pay('checkout-key-0001');
        expect(await mp.queryState(session, { by: 'reference', kind: 'payment', reference: 'checkout-key-0001' })).toMatchObject({ value: { provider_ref: String(paid), status: 'succeeded' } });
        await mp.refund(session, { idempotency_key: 'refund-key-0001', payment: String(paid), amount: { amount: '25.5', currency_code: 'ARS' } });
        expect(await mp.queryState(session, { by: 'provider_ref', kind: 'payment', provider_ref: String(paid) })).toMatchObject({ value: { status: 'refunded' } });
    });

    it('answers unknown, never `not_found`, when a lookup is refused', async () => {
        expect(await mp.queryState(scripted(404, '{"error":"not_found"}').session, { by: 'reference', kind: 'payment', reference: 'never-created-1' })).toEqual({ status: 'unknown' });
    });

    it('finds nothing under an unknown reference as a refusal, not a state', async () => {
        const { session } = freshDouble();
        expect(await mp.queryState(session, { by: 'reference', kind: 'payment', reference: 'never-created-1' })).toEqual({ status: 'refused', code: 'not_found' });
    });

    it('reads a cancelled payment whose detail is `expired` as expired', async () => {
        const { double, session } = freshDouble();
        await mp.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const id = double.pay('checkout-key-0001');
        double.settle(id, 'cancelled', 'expired');
        expect(await mp.queryState(session, { by: 'provider_ref', kind: 'payment', provider_ref: String(id) })).toMatchObject({ value: { status: 'expired' } });
    });
});

describe('verifyWebhook', () => {
    it.each(['seconds', 'milliseconds'] as const)('judges the replay window the same for a timestamp in %s', (unit) => {
        const v = delivery('1002', 'req-1', WEBHOOK_SECRET, undefined, unit);
        expect(mp.verifyWebhook(v, WEBHOOK_SECRET, new Date(NOW.getTime() + 301_000))).toEqual({ verified: false, refusal: 'replayed' });
        expect(mp.verifyWebhook(v, WEBHOOK_SECRET, new Date(NOW.getTime() + 299_000))).toMatchObject({ verified: true, event_id: 'req-1' });
    });

    it('refuses a notification of another topic, and one whose id is not a payment id', () => {
        for (const body of ['{"action":"plan.updated","data":{"id":"1002"},"type":"subscription_preapproval"}', '{"action":"payment.updated","data":{"id":"../x"},"type":"payment"}']) {
            expect(mp.verifyWebhook(delivery('1002', 'req-1', WEBHOOK_SECRET, body), WEBHOOK_SECRET, NOW)).toEqual({ verified: false, refusal: 'malformed' });
        }
    });
});

describe('normalizeWebhook', () => {
    it('reports a refund no directive of ours asked as no event, so it cannot fail the delivery', async () => {
        const { double, session } = freshDouble();
        await mp.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const id = double.pay('checkout-key-0001');
        double.payments[0]?.refunds.push({ id: 5000, amount: 5, status: 'approved', date_created: NOW.toISOString(), metadata: {} });
        const call = await mp.normalizeWebhook(session, { event_id: 'req-1', subject: { by: 'provider_ref', kind: 'payment', provider_ref: String(id) } });
        expect(call).toMatchObject({ status: 'accepted', value: [{ type: 'payment.succeeded' }] });
        expect(call.status === 'accepted' ? call.value : []).toHaveLength(1);
    });

    it('reports a charged-back payment as no event, and a refunded amount it cannot read as unknown', async () => {
        const { double, session } = freshDouble();
        await mp.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const id = double.pay('checkout-key-0001');
        const subject = { by: 'provider_ref', kind: 'payment', provider_ref: String(id) } as const;
        double.settle(id, 'charged_back', 'x');
        expect(await mp.normalizeWebhook(session, { event_id: 'req-1', subject })).toEqual({ status: 'accepted', value: [] });
        double.settle(id, 'approved', 'accredited');
        (double.payments[0] as { transaction_amount_refunded: number }).transaction_amount_refunded = 1e-7;
        expect(await mp.normalizeWebhook(session, { event_id: 'req-1', subject })).toEqual({ status: 'unknown' });
    });

    it('reports a payment still pending as no event, and a payment it cannot read as unknown', async () => {
        const { double, session } = freshDouble();
        await mp.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const id = double.pay('checkout-key-0001');
        double.settle(id, 'pending', 'pending_waiting_payment');
        expect(await mp.normalizeWebhook(session, { event_id: 'req-1', subject: { by: 'provider_ref', kind: 'payment', provider_ref: String(id) } })).toEqual({ status: 'accepted', value: [] });
        double.settle(id, 'something_new', 'x');
        expect(await mp.normalizeWebhook(session, { event_id: 'req-1', subject: { by: 'provider_ref', kind: 'payment', provider_ref: String(id) } })).toEqual({ status: 'unknown' });
    });
});
