// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import type { ProviderHttp, ProviderSession } from '@zarel-ai/payment-port';
import { createStripeAdapter, signStripeWebhook, STRIPE_API_VERSION, STRIPE_PAYMENT_PROVIDER, STRIPE_SIGNATURE_HEADER } from '../../src/index';
import { checkoutRequest, delivery, eventBody, freshDouble, NOW, NOW_SECONDS, SECRET_KEY, WEBHOOK_SECRET } from './support';

const stripe = createStripeAdapter();
const scripted = (status: number, body: string): { session: ProviderSession; http: ProviderHttp } => {
    const http: ProviderHttp = { send: () => Promise.resolve({ status, headers: {}, body }) };
    return { http, session: { http, api_key: SECRET_KEY } };
};
const ref = (reference: string) => ({ by: 'reference', kind: 'payment', reference }) as const;

describe('createCheckout', () => {
    it('sends a hosted, one-time session with the lines of the order in minor units, the key twice, and the pinned API version', async () => {
        const { double, session } = freshDouble();
        const call = await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        expect(call).toMatchObject({ status: 'accepted', value: { provider_ref: 'cs_test_101', checkout_url: 'https://checkout.stripe.test/c/pay/cs_test_101', expires_at: '2026-12-14T11:00:00.000Z' } });
        const sent = double.requests[0];
        expect(sent?.headers['idempotency-key']).toBe('checkout-key-0001');
        expect(sent?.headers['stripe-version']).toBe(STRIPE_API_VERSION);
        const form = new URLSearchParams(sent?.body);
        expect(Object.fromEntries(form)).toMatchObject({
            mode: 'payment', client_reference_id: 'checkout-key-0001', expires_at: String(NOW_SECONDS + 3600),
            'line_items[0][quantity]': '2', 'line_items[0][price_data][currency]': 'usd', 'line_items[0][price_data][unit_amount]': '1025', 'line_items[0][price_data][product_data][name]': 'Pizza',
            'line_items[1][price_data][unit_amount]': '500', 'metadata[zarel_reference]': 'checkout-key-0001', 'payment_intent_data[metadata][zarel_reference]': 'checkout-key-0001',
        });
        expect(double.sessions[0]?.amount_total).toBe(2550);
    });

    it('states Managed Payments off, because the tenant is the merchant and an account with it on refuses a line without a product tax code', async () => {
        const { double, session } = freshDouble();
        await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        expect(new URLSearchParams(double.requests[0]?.body).getAll('managed_payments[enabled]')).toEqual(['false']);
    });

    it('refuses an amount with a digit USD does not hold, instead of rounding it, and sends nothing', async () => {
        const { double, session } = freshDouble();
        const request = { ...checkoutRequest('checkout-key-0001'), lines: [{ description: 'Pizza', quantity: 1, unit_amount: '10.255' }] };
        expect(await stripe.createCheckout(session, request)).toEqual({ status: 'refused', code: 'amount_precision' });
        expect(double.requests).toEqual([]);
    });

    it('refuses a currency the descriptor does not list, and reports a code that is a token and never Stripe\'s prose', async () => {
        const { session } = freshDouble();
        expect(await stripe.createCheckout(session, { ...checkoutRequest('checkout-key-0001'), currency_code: 'ARS' })).toEqual({ status: 'refused', code: 'amount_precision' });
        expect(await stripe.createCheckout({ ...session, api_key: 'sk_test_wrong' }, checkoutRequest('checkout-key-0001'))).toEqual({ status: 'refused', code: 'api_key_invalid' });
    });

    it('answers unknown for 409, 429 and 424 (which do not say), and for an answer it cannot read', async () => {
        for (const status of [409, 424, 429]) expect(await stripe.createCheckout(scripted(status, '{}').session, checkoutRequest('checkout-key-0001'))).toEqual({ status: 'unknown' });
        expect(await stripe.createCheckout(scripted(200, 'not json').session, checkoutRequest('checkout-key-0001'))).toEqual({ status: 'unknown' });
        expect(await stripe.createCheckout(scripted(200, '{"id":"cs_test_1","url":null,"expires_at":1}').session, checkoutRequest('checkout-key-0001'))).toEqual({ status: 'unknown' });
    });

    it('sends the same request under the same key twice and gets the one session back', async () => {
        const { double, session } = freshDouble();
        const first = await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        expect(await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'))).toEqual(first);
        expect(double.sessions).toHaveLength(1);
    });
});

describe('refund', () => {
    it('refunds the session\'s payment intent, full and partial, with the key as header and metadata, and is refused beyond what is left', async () => {
        const { double, session } = freshDouble();
        await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const id = double.pay('checkout-key-0001');
        const part = await stripe.refund(session, { idempotency_key: 'refund-key-0001', payment: id, amount: { amount: '5', currency_code: 'USD' } });
        expect(part).toMatchObject({ status: 'accepted' });
        const post = double.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/v1/refunds'))[0];
        expect(post?.headers['idempotency-key']).toBe('refund-key-0001');
        expect(Object.fromEntries(new URLSearchParams(post?.body))).toEqual({ payment_intent: double.sessionOf('checkout-key-0001').payment_intent, amount: '500', 'metadata[zarel_reference]': 'refund-key-0001' });
        expect(await stripe.queryState(session, { by: 'provider_ref', kind: 'payment', provider_ref: id })).toMatchObject({ value: { status: 'partially_refunded' } });
        expect(await stripe.refund(session, { idempotency_key: 'refund-key-0002', payment: id, amount: { amount: '20.51', currency_code: 'USD' } })).toEqual({ status: 'refused', code: 'charge_already_refunded' });
        expect(await stripe.refund(session, { idempotency_key: 'refund-key-0003', payment: id, amount: { amount: '20.5', currency_code: 'USD' } })).toMatchObject({ status: 'accepted' });
        expect(await stripe.queryState(session, { by: 'provider_ref', kind: 'payment', provider_ref: id })).toMatchObject({ value: { status: 'refunded' } });
    });

    it('refuses a refund of a session nobody has paid, and of an amount with a digit USD does not hold', async () => {
        const { double, session } = freshDouble();
        const opened = await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const payment = opened.status === 'accepted' ? opened.value.provider_ref : '';
        expect(await stripe.refund(session, { idempotency_key: 'refund-key-0001', payment, amount: { amount: '5', currency_code: 'USD' } })).toEqual({ status: 'refused', code: 'payment_not_paid' });
        const before = double.requests.length;
        expect(await stripe.refund(session, { idempotency_key: 'refund-key-0001', payment, amount: { amount: '5.001', currency_code: 'USD' } })).toEqual({ status: 'refused', code: 'amount_precision' });
        expect(double.requests).toHaveLength(before);
    });

    it('reports a refund Stripe answers as failed as a refusal carrying its token reason', async () => {
        const { double, session } = freshDouble();
        await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const id = double.pay('checkout-key-0001');
        const send = double.send.bind(double);
        const failing: ProviderHttp = { send: async (r) => {
            const answer = await send(r);
            return r.method === 'POST' ? { ...answer, body: JSON.stringify({ ...JSON.parse(answer.body) as object, status: 'failed', failure_reason: 'declined' }) } : answer;
        } };
        expect(await stripe.refund({ ...session, http: failing }, { idempotency_key: 'refund-key-0001', payment: id, amount: { amount: '5', currency_code: 'USD' } })).toEqual({ status: 'refused', code: 'declined' });
    });
});

describe('the subscription methods', () => {
    it('refuse as unsupported: the descriptor declares no recurring mode', async () => {
        const { session } = freshDouble();
        expect(STRIPE_PAYMENT_PROVIDER.modes).toEqual(['one_time']);
        expect(await stripe.createSubscription(session, { idempotency_key: 'sub-key-0001', currency_code: 'USD', item: { description: 'x', quantity: 1, unit_amount: '1' }, interval: 'P1M', payer: {}, return_url: 'https://shop.example.test/', expires_at: '2026-12-14T11:00:00.000Z' })).toEqual({ status: 'refused', code: 'unsupported_mode' });
        expect(await stripe.cancelSubscription(session, { idempotency_key: 'cancel-key-0001', subscription: 's', effective: 'immediately' })).toEqual({ status: 'refused', code: 'unsupported_mode' });
    });
});

describe('queryState', () => {
    it('reads an open checkout by its key, a paid one, an expired one, and a declined one that is still open', async () => {
        const { double, session } = freshDouble();
        await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        expect(await stripe.queryState(session, ref('checkout-key-0001'))).toMatchObject({ status: 'accepted', value: { status: 'open', amount: { amount: '25.5', currency_code: 'USD' }, reference: 'checkout-key-0001' } });
        double.decline('checkout-key-0001');
        expect(await stripe.queryState(session, ref('checkout-key-0001'))).toMatchObject({ value: { status: 'open' } });
        double.expire('checkout-key-0001');
        expect(await stripe.queryState(session, ref('checkout-key-0001'))).toMatchObject({ value: { status: 'expired' } });
        await stripe.createCheckout(session, checkoutRequest('checkout-key-0002'));
        double.pay('checkout-key-0002');
        expect(await stripe.queryState(session, ref('checkout-key-0002'))).toMatchObject({ value: { status: 'succeeded' } });
    });

    it('reads a delayed payment that did not settle as failed', async () => {
        const { double, session } = freshDouble();
        await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        double.failLater('checkout-key-0001');
        expect(await stripe.queryState(session, ref('checkout-key-0001'))).toMatchObject({ value: { status: 'failed' } });
    });

    it('finds nothing under an unknown key as a refusal only after reading every session, and as unknown when the scan is cut', async () => {
        const { double, session } = freshDouble();
        expect(await stripe.queryState(session, ref('never-created-1'))).toEqual({ status: 'refused', code: 'not_found' });
        for (let i = 0; i < 6 * 100; i += 1) double.sessions.push({ id: `cs_test_x${i}`, client_reference_id: `other-key-${i}` } as never);
        expect(await stripe.queryState(session, ref('never-created-1'))).toEqual({ status: 'unknown' });
    });

    it('answers unknown, never `not_found`, when a lookup is refused', async () => {
        expect(await stripe.queryState(scripted(404, '{"error":{"code":"resource_missing"}}').session, ref('never-created-1'))).toEqual({ status: 'unknown' });
    });
});

describe('verifyWebhook', () => {
    const body = eventBody('evt_0001', 'checkout.session.completed', { id: 'cs_test_101' });

    it('judges the replay window on the signed timestamp', () => {
        expect(stripe.verifyWebhook(delivery(body), WEBHOOK_SECRET, new Date(NOW.getTime() + 301_000))).toEqual({ verified: false, refusal: 'replayed' });
        expect(stripe.verifyWebhook(delivery(body), WEBHOOK_SECRET, new Date(NOW.getTime() - 301_000))).toEqual({ verified: false, refusal: 'replayed' });
        expect(stripe.verifyWebhook(delivery(body), WEBHOOK_SECRET, new Date(NOW.getTime() + 299_000))).toMatchObject({ verified: true, event_id: 'evt_0001' });
    });

    it('accepts any one of several `v1` signatures (a rolled secret), ignores `v0` and the debug entries, and refuses a header with none valid', () => {
        const raw = new TextEncoder().encode(body);
        const good = signStripeWebhook(WEBHOOK_SECRET, raw, NOW_SECONDS).split(',v1=')[1] ?? '';
        const headers = (h: string): { raw_body: Uint8Array; headers: Record<string, string> } => ({ raw_body: raw, headers: { [STRIPE_SIGNATURE_HEADER]: h } });
        const stale = 'a'.repeat(64);
        expect(stripe.verifyWebhook(headers(`t=${NOW_SECONDS},v1=${stale},v1=${good},v0=${stale},secret=whsec_****,destination=we_1,payload=a25aefc6`), WEBHOOK_SECRET, NOW)).toMatchObject({ verified: true });
        expect(stripe.verifyWebhook(headers(`t=${NOW_SECONDS},v0=${good},secret=x`), WEBHOOK_SECRET, NOW)).toEqual({ verified: false, refusal: 'malformed' });
        expect(stripe.verifyWebhook(headers(`t=${NOW_SECONDS},v1=${stale}`), WEBHOOK_SECRET, NOW)).toEqual({ verified: false, refusal: 'bad_signature' });
    });

    it('refuses a timestamp that was altered even with a signature that was valid for another one', () => {
        const raw = new TextEncoder().encode(body);
        const good = signStripeWebhook(WEBHOOK_SECRET, raw, NOW_SECONDS).split(',v1=')[1] ?? '';
        expect(stripe.verifyWebhook({ raw_body: raw, headers: { [STRIPE_SIGNATURE_HEADER]: `t=${NOW_SECONDS + 1},v1=${good}` } }, WEBHOOK_SECRET, NOW)).toEqual({ verified: false, refusal: 'bad_signature' });
    });

    it('refuses an event of another topic, and one whose id is not a Session or PaymentIntent id, after the signature', () => {
        for (const b of [
            eventBody('evt_0001', 'customer.created', { id: 'cus_1' }),
            eventBody('evt_0001', 'checkout.session.completed', { id: '../x' }),
            eventBody('evt_0001', 'refund.created', { id: 're_1', payment_intent: null }),
            eventBody('not-an-event-id', 'checkout.session.completed', { id: 'cs_test_1' }),
        ]) expect(stripe.verifyWebhook(delivery(b), WEBHOOK_SECRET, NOW)).toEqual({ verified: false, refusal: 'malformed' });
    });

    it('names the PaymentIntent of a refund event as its subject', () => {
        expect(stripe.verifyWebhook(delivery(eventBody('evt_0009', 'refund.updated', { id: 're_1', payment_intent: 'pi_test_9' })), WEBHOOK_SECRET, NOW))
            .toEqual({ verified: true, event_id: 'evt_0009', subject: { by: 'provider_ref', kind: 'payment', provider_ref: 'pi_test_9' } });
    });
});

describe('normalizeWebhook', () => {
    const subject = (provider_ref: string) => ({ by: 'provider_ref', kind: 'payment', provider_ref }) as const;

    it('reports a session no directive of ours opened, a refund Stripe\'s dashboard made, and a PaymentIntent no session holds, as no event', async () => {
        const { double, session } = freshDouble();
        await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const id = double.pay('checkout-key-0001');
        double.refunds.push({ id: 're_dash', object: 'refund', amount: 100, currency: 'usd', status: 'succeeded', created: NOW_SECONDS, payment_intent: double.sessionOf('checkout-key-0001').payment_intent ?? '', metadata: {}, failure_reason: null });
        const call = await stripe.normalizeWebhook(session, { event_id: 'evt_1', subject: subject(id) });
        expect(call).toMatchObject({ status: 'accepted', value: [{ type: 'payment.succeeded' }] });
        expect(call.status === 'accepted' ? call.value : []).toHaveLength(1);
        const held = double.sessionOf('checkout-key-0001');
        held.client_reference_id = null;
        held.metadata = {};
        expect(await stripe.normalizeWebhook(session, { event_id: 'evt_1', subject: subject(id) })).toEqual({ status: 'accepted', value: [] });
        expect(await stripe.normalizeWebhook(session, { event_id: 'evt_1', subject: subject('pi_test_nobody') })).toEqual({ status: 'accepted', value: [] });
    });

    it('reports a session of another integration as no event whatever its mode or currency, and still answers unknown for one of ours it cannot read', async () => {
        const { double, session } = freshDouble();
        for (const [key, mode, currency] of [['foreign-key-0001', 'subscription', 'usd'], ['foreign-key-0002', 'payment', 'eur'], ['foreign-key-0003', 'setup', 'jpy']] as const) {
            await stripe.createCheckout(session, checkoutRequest(key));
            const foreign = double.sessionOf(key);
            foreign.client_reference_id = null;
            foreign.metadata = {};
            foreign.mode = mode;
            foreign.currency = currency;
            expect(await stripe.normalizeWebhook(session, { event_id: 'evt_f', subject: subject(foreign.id) })).toEqual({ status: 'accepted', value: [] });
        }
        await stripe.createCheckout(session, checkoutRequest('ours-key-000001'));
        const ours = double.sessionOf('ours-key-000001');
        ours.mode = 'subscription';
        expect(await stripe.normalizeWebhook(session, { event_id: 'evt_o', subject: subject(ours.id) })).toEqual({ status: 'unknown' });
        ours.mode = 'payment';
        ours.currency = 'eur';
        expect(await stripe.normalizeWebhook(session, { event_id: 'evt_o', subject: subject(ours.id) })).toEqual({ status: 'unknown' });
    });

    it('reports a session whose only reference is in its metadata as ours', async () => {
        const { double, session } = freshDouble();
        await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const id = double.pay('checkout-key-0001');
        const held = double.sessionOf('checkout-key-0001');
        held.client_reference_id = null;
        expect(await stripe.normalizeWebhook(session, { event_id: 'evt_1', subject: subject(id) })).toMatchObject({ value: [{ type: 'payment.succeeded', reference: 'checkout-key-0001' }] });
        expect(await stripe.queryState(session, { kind: 'payment', by: 'reference', reference: 'checkout-key-0001' })).toMatchObject({ status: 'accepted', value: { provider_ref: id } });
    });

    it('reports a payment still open as no event, a delayed payment that failed, and a refund that failed', async () => {
        const { double, session } = freshDouble();
        await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const id = double.sessionOf('checkout-key-0001').id;
        expect(await stripe.normalizeWebhook(session, { event_id: 'evt_1', subject: subject(id) })).toEqual({ status: 'accepted', value: [] });
        double.failLater('checkout-key-0001');
        expect(await stripe.normalizeWebhook(session, { event_id: 'evt_2', subject: subject(id) })).toMatchObject({ value: [{ type: 'payment.failed', reference: 'checkout-key-0001' }] });
        await stripe.createCheckout(session, checkoutRequest('checkout-key-0002'));
        const paid = double.pay('checkout-key-0002');
        double.refunds.push({ id: 're_f', object: 'refund', amount: 100, currency: 'usd', status: 'failed', created: NOW_SECONDS, payment_intent: double.sessionOf('checkout-key-0002').payment_intent ?? '', metadata: { zarel_reference: 'refund-key-0009' }, failure_reason: 'declined' });
        const call = await stripe.normalizeWebhook(session, { event_id: 'evt_3', subject: subject(paid) });
        expect(call).toMatchObject({ value: [{ type: 'payment.succeeded' }, { event_id: 'evt_3:refund:re_f', type: 'refund.failed', amount: { amount: '1', currency_code: 'USD' } }] });
    });

    it('answers unknown for a payment it cannot read, and refuses a reference that is neither a session nor a payment intent', async () => {
        const { double, session } = freshDouble();
        await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        (double.sessions[0] as { status: string }).status = 'something_new';
        expect(await stripe.normalizeWebhook(session, { event_id: 'evt_1', subject: subject('cs_test_101') })).toEqual({ status: 'unknown' });
        expect(await stripe.normalizeWebhook(session, { event_id: 'evt_1', subject: subject('ch_1') })).toEqual({ status: 'refused', code: 'unsupported_reference' });
    });
});

describe('a refund\'s delivery is about the refund', () => {
    it('reports only the refund, not the charge again, and refuses a refund in a currency the descriptor does not list', async () => {
        const { double, session } = freshDouble();
        await stripe.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const id = double.pay('checkout-key-0001');
        const refunded = await stripe.refund(session, { idempotency_key: 'refund-key-0001', payment: id, amount: { amount: '5', currency_code: 'USD' } });
        const intent = double.sessionOf('checkout-key-0001').payment_intent ?? '';
        const call = await stripe.normalizeWebhook(session, { event_id: 'evt_7', subject: { by: 'provider_ref', kind: 'payment', provider_ref: intent } });
        expect(call).toMatchObject({ status: 'accepted', value: [{ type: 'refund.succeeded', event_id: `evt_7:refund:${refunded.status === 'accepted' ? refunded.value.provider_ref : ''}` }] });
        expect(call.status === 'accepted' ? call.value : []).toHaveLength(1);
        expect(await stripe.refund(session, { idempotency_key: 'refund-key-0002', payment: id, amount: { amount: '5', currency_code: 'EUR' } })).toEqual({ status: 'refused', code: 'amount_precision' });
    });
});
