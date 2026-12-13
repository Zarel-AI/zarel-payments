// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * QI-001: the directive's id is the provider's idempotency key AND its external reference, and a retry sends
 * identical requests. Over the fake provider, which refuses a key it saw with another request (`409`) and answers a
 * key it saw with the first answer: a retry of a call whose answer was lost finds ONE payment, never two.
 */
import { createFakePaymentAdapter, FakePaymentProvider } from '@zarel-ai/payment-fake';
import type { ProviderHttp, ProviderHttpRequest } from '@zarel-ai/payment-port';
import type { PaymentDirectiveClaim } from '@zarel-ai/sdk';
import { callProvider } from '../../src/directive-call';

const KEY = 'sk_test_fake_0001';
const ID = '44444444-4444-4444-8444-444444444444';

const claim = (attempts: number): PaymentDirectiveClaim => ({
    id: ID, service: 'cobros', kind: 'checkout', status: 'sending', transaction_id: 1, subscription_id: null, attempts,
    request: {
        currency_code: 'USD', total: '26.5', payer: 'owner', return_url: 'https://acme.zarel.local', expires_at: '2099-01-01T00:00:00.000Z',
        lines: [{ source: 'record', description: 'Pizza', quantity: 2, unit_amount: '10.25' }, { source: 'amount', quantity: 1, unit_amount: '6' }],
    },
    lease_token: '55555555-5555-4555-8555-555555555555',
} as PaymentDirectiveClaim);

/** The fake as the edge's HTTP, recording each request and losing the answer to the first one that creates something. */
function lossyFake(): { http: ProviderHttp; provider: FakePaymentProvider; sent: ProviderHttpRequest[] } {
    const provider = new FakePaymentProvider({ apiKey: KEY, webhookSecret: 'whsec', now: (): Date => new Date('2026-12-01T10:00:00.000Z') });
    const sent: ProviderHttpRequest[] = [];
    let lost = false;
    const http: ProviderHttp = {
        send: async (request) => {
            sent.push(request);
            const answer = await provider.send(request);
            if (request.method === 'POST' && !lost) { lost = true; throw new Error('the answer never arrived'); }
            return answer;
        },
    };
    return { http, provider, sent };
}

describe('QI-001 the directive id is the key and the reference, and a retry sends the same request', () => {
    it('finds one payment after a lost answer is retried, under the same key and the same body', async () => {
        const { http, provider, sent } = lossyFake();
        const adapter = createFakePaymentAdapter();
        const session = { http, api_key: KEY };

        expect(await callProvider(claim(1), { adapter, session, payer: {} })).toEqual({ status: 'unknown' });
        // A moment later: a request computed from the clock would differ now.
        await new Promise((resolve) => setTimeout(resolve, 8));
        const retried = await callProvider(claim(2), { adapter, session, payer: {} });

        expect(retried).toMatchObject({ status: 'accepted', provider_ref: expect.any(String) });
        expect(sent).toHaveLength(2);
        expect(sent.map((r) => r.headers['idempotency-key'])).toEqual([ID, ID]);
        expect(sent[0]?.body).toBeDefined();
        expect(sent[1]?.body).toEqual(sent[0]?.body);
        expect(JSON.parse(sent[0]?.body ?? '{}')).toMatchObject({ reference: ID });

        // The provider holds ONE payment, found by the reference the directive's id is.
        const found = await adapter.queryState({ http: provider, api_key: KEY }, { by: 'reference', kind: 'payment', reference: ID });
        expect(found).toMatchObject({ status: 'accepted', value: { provider_ref: retried.status === 'accepted' ? retried.provider_ref : '' } });
    });
});
