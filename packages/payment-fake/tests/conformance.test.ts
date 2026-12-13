// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The fake adapter passes the port's conformance suite, like any adapter — and the suite refuses an
 * adapter broken in each way it exists to catch. The controls are the suite's own tests: the fake
 * conforms, so they are the only surface a defect in the suite has.
 */
import { checkPaymentAdapterConformance, type PaymentAdapter, type ProviderHttp, type ProviderHttpResponse } from '@zarel-ai/payment-port';
import { createFakePaymentAdapter } from '../src/index';
import { buildFixture } from './support';

const fake = createFakePaymentAdapter();

const checksOf = async (adapter: PaymentAdapter): Promise<string[]> =>
    [...new Set((await checkPaymentAdapterConformance(adapter, await buildFixture())).map((f) => f.check))];

describe('the fake adapter conforms to the payment port', () => {
    it('passes every check', async () => {
        expect(await checkPaymentAdapterConformance(fake, await buildFixture())).toEqual([]);
    });
});

describe('controls: the suite refuses an adapter broken in each way it exists to catch', () => {
    /** The fake, with the methods a control breaks replaced. */
    const control = (broken: Partial<PaymentAdapter>): PaymentAdapter => ({ ...fake, ...broken });
    const stripKey = (http: ProviderHttp): ProviderHttp => ({
        send: (r): Promise<ProviderHttpResponse> => {
            const { 'idempotency-key': _dropped, ...headers } = r.headers;
            return http.send({ ...r, headers });
        },
    });

    it.each<[string, PaymentAdapter, string]>([
        ['a create that drops the idempotency key', control({ createCheckout: (s, r) => fake.createCheckout({ ...s, http: stripKey(s.http) }, r) }), 'idempotency'],
        ['a retry that mints a key of its own', ((): PaymentAdapter => {
            let n = 0;
            return control({ refund: (s, r) => fake.refund(s, { ...r, idempotency_key: `${r.idempotency_key}-${(n += 1)}` }) });
        })(), 'idempotency'],
        ['a lost answer reported as a refusal', control({ cancelSubscription: async (s, r) => {
            const call = await fake.cancelSubscription(s, r);
            return call.status === 'unknown' ? { status: 'refused', code: 'gave_up' } : call;
        } }), 'unknown'],
        ['a lost answer that throws', control({ createSubscription: async (s, r) => {
            const call = await fake.createSubscription(s, r);
            if (call.status === 'unknown') throw new Error('socket hang up');
            return call;
        } }), 'unknown'],
        ['a verifier that reads no signature', control({ verifyWebhook: (d, secret, now) => {
            const v = fake.verifyWebhook(d, secret, now);
            return v.verified ? v : { verified: true, event_id: 'evt_2', subject: { by: 'provider_ref', kind: 'payment', provider_ref: 'pay_1' } };
        } }), 'webhook'],
        ['a verifier with no replay window', control({ verifyWebhook: (d, secret) => fake.verifyWebhook(d, secret, new Date('2026-11-12T10:00:00.000Z')) }), 'webhook'],
        ['a normalizer that trusts the body', control({ normalizeWebhook: (_s, w) => Promise.resolve({ status: 'accepted', value: [{
            event_id: w.event_id, type: 'payment.succeeded', occurred_at: '2026-11-12T10:00:00.000Z', provider_ref: w.subject.by === 'provider_ref' ? w.subject.provider_ref : 'x',
        }] }) }), 'normalization'],
        ['a normalizer that writes to the provider', control({ normalizeWebhook: async (s, w) => {
            await s.http.send({ method: 'POST', url: 'https://fake-payments.invalid/v1/acknowledge', headers: {}, body: '{}' });
            return await fake.normalizeWebhook(s, w);
        } }), 'normalization'],
        ['a descriptor that does not parse', control({ descriptor: { ...fake.descriptor, modes: [] } }), 'descriptor'],
        ['a retry that sends a different request under the same key', ((): PaymentAdapter => {
            let n = 0;
            return control({ createCheckout: (s, r) => fake.createCheckout(s, (n += 1) === 1 ? r : { ...r, expires_at: '2026-11-12T12:00:00.000Z' }) });
        })(), 'idempotency'],
        ['a create a reconciliation cannot find by its key', control({ queryState: (s, q) => fake.queryState(s, q.by === 'reference' ? { ...q, reference: 'some-other-key' } : q) }), 'idempotency'],
        ['an accepted answer that does not parse', control({ refund: async (s, r) => {
            const call = await fake.refund(s, r);
            return call.status === 'accepted' ? { status: 'accepted', value: { provider_ref: '' } } : call;
        } }), 'idempotency'],
        ['a 5xx reported as a refusal', control({ changeSubscription: (s, r) => fake.changeSubscription({ ...s, http: { send: async (q) => {
            const answer = await s.http.send(q);
            return answer.status >= 500 ? { ...answer, status: 400 } : answer;
        } } }, r) }), 'unknown'],
        ['a verifier stricter than its replay window', control({ verifyWebhook: (d, secret, now) => (now.getTime() === new Date('2026-11-12T10:00:00.000Z').getTime()
            ? fake.verifyWebhook(d, secret, now) : { verified: false, refusal: 'replayed' }) }), 'webhook'],
    ])('refuses %s', async (_label, adapter, check) => {
        expect(await checksOf(adapter)).toContain(check);
    });

    it('refuses a fixture with no vector the adapter must refuse', async () => {
        const fixture = await buildFixture();
        const failures = await checkPaymentAdapterConformance(fake, { ...fixture, webhooks: fixture.webhooks.filter((v) => v.expect === 'verified') });
        expect(failures.map((f) => f.detail)).toContain('no webhook vector the adapter must refuse');
    });

    it('refuses a fixture missing the request for an operation the descriptor offers', async () => {
        const fixture = await buildFixture();
        const { change: _change, ...requests } = fixture.requests;
        const failures = await checkPaymentAdapterConformance(fake, { ...fixture, requests });
        expect(failures.map((f) => f.check)).toContain('fixture');
    });
});
