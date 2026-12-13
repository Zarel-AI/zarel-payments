// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/** The MercadoPago adapter passes the port's conformance suite, and the suite refuses it broken in the ways it exists to catch. */
import { checkPaymentAdapterConformance, type PaymentAdapter, type ProviderHttp, type ProviderHttpResponse } from '@zarel-ai/payment-port';
import { createMercadoPagoAdapter } from '../../src/index';
import { buildFixture } from './support';

const mp = createMercadoPagoAdapter();
const checksOf = async (adapter: PaymentAdapter): Promise<string[]> => [...new Set((await checkPaymentAdapterConformance(adapter, await buildFixture())).map((f) => f.check))];

describe('the MercadoPago adapter conforms to the payment port', () => {
    it('passes every check', async () => {
        expect(await checkPaymentAdapterConformance(mp, await buildFixture())).toEqual([]);
    });
});

describe('controls: the suite refuses the adapter broken in each way it exists to catch', () => {
    const control = (broken: Partial<PaymentAdapter>): PaymentAdapter => ({ ...mp, ...broken });
    const stripKey = (http: ProviderHttp): ProviderHttp => ({
        send: (r): Promise<ProviderHttpResponse> => {
            const { 'x-idempotency-key': _dropped, ...headers } = r.headers;
            const { metadata: _key, ...rest } = JSON.parse(r.body ?? '{}') as Record<string, unknown>;
            return http.send({ ...r, headers, body: JSON.stringify(rest) });
        },
    });

    it.each<[string, PaymentAdapter, string]>([
        ['a refund that drops the idempotency key', control({ refund: (s, r) => mp.refund({ ...s, http: stripKey(s.http) }, r) }), 'idempotency'],
        ['a lost answer reported as a refusal', control({ refund: async (s, r) => {
            const call = await mp.refund(s, r);
            return call.status === 'unknown' ? { status: 'refused', code: 'gave_up' } : call;
        } }), 'unknown'],
        ['a lost answer that throws', control({ createCheckout: async (s, r) => {
            const call = await mp.createCheckout(s, r);
            if (call.status === 'unknown') throw new Error('socket hang up');
            return call;
        } }), 'unknown'],
        ['a verifier that reads no signature', control({ verifyWebhook: (d, secret, now) => {
            const v = mp.verifyWebhook(d, secret, now);
            return v.verified ? v : { verified: true, event_id: 'req-0001', subject: { by: 'provider_ref', kind: 'payment', provider_ref: '1002' } };
        } }), 'webhook'],
        ['a verifier with no replay window', control({ verifyWebhook: (d, secret) => mp.verifyWebhook(d, secret, new Date('2026-12-05T10:00:00.000Z')) }), 'webhook'],
        ['a normalizer that trusts the body', control({ normalizeWebhook: (_s, w) => Promise.resolve({ status: 'accepted', value: [{
            event_id: w.event_id, type: 'payment.succeeded', occurred_at: '2026-12-05T10:00:00.000Z', provider_ref: w.subject.by === 'provider_ref' ? w.subject.provider_ref : 'x',
        }] }) }), 'normalization'],
        ['a normalizer that writes to the provider', control({ normalizeWebhook: async (s, w) => {
            await s.http.send({ method: 'POST', url: 'https://api.mercadopago.com/v1/payments/1/refunds', headers: {}, body: '{}' });
            return await mp.normalizeWebhook(s, w);
        } }), 'normalization'],
        ['a descriptor that does not parse', control({ descriptor: { ...mp.descriptor, modes: [] } }), 'descriptor'],
        ['a create a reconciliation cannot find by its key', control({ queryState: (s, q) => mp.queryState(s, q.by === 'reference' ? { ...q, reference: 'some-other-key' } : q) }), 'idempotency'],
        ['a 5xx reported as a refusal', control({ refund: (s, r) => mp.refund({ ...s, http: { send: async (q) => {
            const answer = await s.http.send(q);
            return answer.status >= 500 ? { ...answer, status: 400 } : answer;
        } } }, r) }), 'unknown'],
    ])('refuses %s', async (_label, adapter, check) => {
        expect(await checksOf(adapter)).toContain(check);
    });

    it('refuses a verifier that checks the header and reads the subject from a body it never signed, in the very words of the tamper clause', async () => {
        const fixture = await buildFixture();
        const genuine = new Set(fixture.webhooks.map((w) => w.delivery.headers['x-signature']));
        const believing = control({ verifyWebhook: (d, secret, now) => {
            const signed = genuine.has(d.headers['x-signature']) && secret === fixture.webhook_secret;
            const late = Math.abs(now.getTime() - fixture.now.getTime()) > 300_000;
            if (!signed) return { verified: false, refusal: 'bad_signature' };
            if (late) return { verified: false, refusal: 'replayed' };
            try {
                const id = (JSON.parse(new TextDecoder().decode(d.raw_body)) as { data: { id: string } }).data.id;
                return { verified: true, event_id: d.headers['x-request-id'] ?? '', subject: { by: 'provider_ref', kind: 'payment', provider_ref: id } };
            } catch {
                return { verified: false, refusal: 'malformed' };
            }
        } });
        const failures = await checkPaymentAdapterConformance(believing, fixture);
        expect(failures.map((f) => f.detail).join('\n')).toContain('to a different event or subject');
    });

    it('holds a vector that declares nothing about its signature to refusing ANY change of its body', async () => {
        const fixture = await buildFixture();
        const strict = { ...fixture, webhooks: fixture.webhooks.map((w) => (w.expect === 'verified' ? { ...w, signature_covers_only: undefined } : w)) };
        const failures = await checkPaymentAdapterConformance(mp, strict);
        expect(failures.map((f) => f.check)).toContain('webhook');
    });
});
