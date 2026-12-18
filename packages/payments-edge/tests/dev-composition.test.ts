// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import { createFakePaymentAdapter, FakePaymentProvider } from '@zarel-ai/payment-fake';
import type { PaymentAdapter, ProviderHttp, ProviderHttpRequest, ProviderHttpResponse } from '@zarel-ai/payment-port';
import { devHttpFor } from '../dev/composition';
import { directiveResolver } from '../src/directive-resolver';
import { INSTALLED_PAYMENT_ADAPTERS, adaptersByProvider } from '../src/installed-adapters';

const recording = (): { http: ProviderHttp; sent: ProviderHttpRequest[] } => {
    const sent: ProviderHttpRequest[] = [];
    return { sent, http: { send: async (request): Promise<ProviderHttpResponse> => { sent.push(request); return { status: 200, headers: {}, body: '{}' }; } } };
};

describe('the dev composition gives each adapter its own transport', () => {
    const fake = new FakePaymentProvider({ apiKey: 'k', webhookSecret: 's', now: (): Date => new Date('2026-01-01T00:00:00Z') });
    const fakeSent: ProviderHttpRequest[] = [];
    const fakeHttp: ProviderHttp = { send: async (request): Promise<ProviderHttpResponse> => { fakeSent.push(request); return await fake.send(request); } };
    const adapters: readonly PaymentAdapter[] = [...INSTALLED_PAYMENT_ADAPTERS, createFakePaymentAdapter()];
    const fakeAdapter = adapters[adapters.length - 1] as PaymentAdapter;

    const callOf = async (adapter: PaymentAdapter, egress: ProviderHttp): Promise<void> => {
        const resolve = directiveResolver({
            custody: { directiveKey: async () => ({ provider: adapter.descriptor.provider, api_key: 'a-real-key' }) } as never,
            adapters: adaptersByProvider(adapters),
            httpOf: (a) => devHttpFor(fakeHttp)(a, egress),
            scopeOf: () => ({ tenant: 't', credential: 'c' }),
        });
        const { session } = await resolve({ id: 'd', service: 's', lease_token: 'l' } as never, new AbortController().signal);
        await session.http.send({ method: 'GET', url: 'https://provider.invalid/ping', headers: {} } as ProviderHttpRequest);
    };

    it.each(INSTALLED_PAYMENT_ADAPTERS.map((a) => [a.descriptor.provider, a] as const))('sends the %s adapter through the egress transport, not the fake provider', async (_id, adapter) => {
        fakeSent.length = 0;
        const egress = recording();
        await callOf(adapter, egress.http);
        expect(egress.sent).toHaveLength(1);
        expect(fakeSent).toHaveLength(0);
    });

    it('sends the fake adapter through the fake provider, not the egress transport', async () => {
        fakeSent.length = 0;
        const egress = recording();
        await callOf(fakeAdapter, egress.http);
        expect(fakeSent).toHaveLength(1);
        expect(egress.sent).toHaveLength(0);
    });
});
