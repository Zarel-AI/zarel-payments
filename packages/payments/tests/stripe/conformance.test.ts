// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/** The Stripe adapter passes the port's conformance suite against a scripted Stripe, and the suite refuses it broken in the ways it exists to catch. */
import { checkPaymentAdapterConformance, type PaymentAdapter, type ProviderHttp, type ProviderHttpResponse } from '@zarel-ai/payment-port';
import { createStripeAdapter, STRIPE_SIGNATURE_HEADER } from '../../src/index';
import { buildFixture } from './support';

const stripe = createStripeAdapter();
const checksOf = async (adapter: PaymentAdapter): Promise<string[]> => [...new Set((await checkPaymentAdapterConformance(adapter, await buildFixture())).map((f) => f.check))];

describe('the Stripe adapter conforms to the payment port', () => {
    it('passes every check', async () => {
        expect(await checkPaymentAdapterConformance(stripe, await buildFixture())).toEqual([]);
    });
});

describe('controls: the suite refuses the adapter broken in each way it exists to catch', () => {
    const control = (broken: Partial<PaymentAdapter>): PaymentAdapter => ({ ...stripe, ...broken });
    const stripKey = (http: ProviderHttp): ProviderHttp => ({
        send: (r): Promise<ProviderHttpResponse> => {
            const { 'idempotency-key': _dropped, ...headers } = r.headers;
            return http.send({ ...r, headers, ...(r.body === undefined ? {} : { body: r.body.replace(/metadata%5Bzarel_reference%5D=[^&]*/, '') }) });
        },
    });

    it.each<[string, PaymentAdapter, string]>([
        ['a refund that drops the idempotency key', control({ refund: (s, r) => stripe.refund({ ...s, http: stripKey(s.http) }, r) }), 'idempotency'],
        ['a lost answer reported as a refusal', control({ refund: async (s, r) => {
            const call = await stripe.refund(s, r);
            return call.status === 'unknown' ? { status: 'refused', code: 'gave_up' } : call;
        } }), 'unknown'],
        ['a lost answer that throws', control({ createCheckout: async (s, r) => {
            const call = await stripe.createCheckout(s, r);
            if (call.status === 'unknown') throw new Error('socket hang up');
            return call;
        } }), 'unknown'],
        ['a verifier that reads no signature', control({ verifyWebhook: (d, secret, now) => {
            const v = stripe.verifyWebhook(d, secret, now);
            return v.verified ? v : { verified: true, event_id: 'evt_0001', subject: { by: 'provider_ref', kind: 'payment', provider_ref: 'cs_test_101' } };
        } }), 'webhook'],
        ['a verifier with no replay window', control({ verifyWebhook: (d, secret) => stripe.verifyWebhook(d, secret, new Date('2026-12-14T10:00:00.000Z')) }), 'webhook'],
        ['a normalizer that trusts the body', control({ normalizeWebhook: (_s, w) => Promise.resolve({ status: 'accepted', value: [{
            event_id: w.event_id, type: 'payment.succeeded', occurred_at: '2026-12-14T10:00:00.000Z', provider_ref: w.subject.by === 'provider_ref' ? w.subject.provider_ref : 'x',
        }] }) }), 'normalization'],
        ['a normalizer that writes to the provider', control({ normalizeWebhook: async (s, w) => {
            await s.http.send({ method: 'POST', url: 'https://api.stripe.com/v1/refunds', headers: {}, body: '' });
            return await stripe.normalizeWebhook(s, w);
        } }), 'normalization'],
        ['a descriptor that does not parse', control({ descriptor: { ...stripe.descriptor, modes: [] } }), 'descriptor'],
        ['a create a reconciliation cannot find by its key', control({ queryState: (s, q) => stripe.queryState(s, q.by === 'reference' ? { ...q, reference: 'some-other-key' } : q) }), 'idempotency'],
        ['a 5xx reported as a refusal', control({ refund: (s, r) => stripe.refund({ ...s, http: { send: async (q) => {
            const answer = await s.http.send(q);
            return answer.status >= 500 ? { ...answer, status: 400 } : answer;
        } } }, r) }), 'unknown'],
    ])('refuses %s', async (_label, adapter, check) => {
        expect(await checksOf(adapter)).toContain(check);
    });

    it('refuses a verifier that checks only the signature header and not the body it covers', async () => {
        const fixture = await buildFixture();
        const genuine = new Set(fixture.webhooks.map((w) => w.delivery.headers[STRIPE_SIGNATURE_HEADER]));
        const believing = control({ verifyWebhook: (d, secret, now) => {
            const signed = genuine.has(d.headers[STRIPE_SIGNATURE_HEADER]) && secret === fixture.webhook_secret;
            if (!signed) return { verified: false, refusal: 'bad_signature' };
            if (Math.abs(now.getTime() - fixture.now.getTime()) > 300_000) return { verified: false, refusal: 'replayed' };
            return stripe.verifyWebhook({ ...d, raw_body: fixture.webhooks.find((w) => w.delivery.headers[STRIPE_SIGNATURE_HEADER] === d.headers[STRIPE_SIGNATURE_HEADER])?.delivery.raw_body ?? d.raw_body }, fixture.webhook_secret, fixture.now);
        } });
        const failures = await checkPaymentAdapterConformance(believing, fixture);
        expect(failures.map((f) => f.detail).join('\n')).toContain('verified with byte');
    });
});
