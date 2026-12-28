// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import type { PaymentAdapter, ProviderCall, ProviderSession } from '@zarel-ai/payment-port';
import type { PaymentDirectiveClaim } from '@zarel-ai/sdk';
import { callProvider, reportOf } from '../src/directive-call';
import { directiveExecutor } from '../src/directive-executor';

const ID = '11111111-1111-4111-8111-111111111111';
const SESSION: ProviderSession = { http: { send: async () => { throw new Error('not reached'); } }, api_key: 'sk_test' };
const PAGE = { return_url: 'https://acme.zarel.local', expires_at: '2026-12-01T11:00:00.000Z' };

const accepted = { status: 'accepted', value: { provider_ref: 'pay_1', checkout_url: 'https://pay.example/1', expires_at: PAGE.expires_at } } as const;

function adapterOf(answer: ProviderCall<never> | ProviderCall<unknown> = accepted): { adapter: PaymentAdapter; calls: Array<[string, Record<string, unknown>]> } {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const one = (name: string) => async (_session: ProviderSession, request: unknown): Promise<never> => {
        calls.push([name, request as Record<string, unknown>]);
        return answer as never;
    };
    const adapter = {
        createCheckout: one('createCheckout'), createSubscription: one('createSubscription'), changeSubscription: one('changeSubscription'),
        cancelSubscription: one('cancelSubscription'), refund: one('refund'),
    } as unknown as PaymentAdapter;
    return { adapter, calls };
}

const claim = (kind: PaymentDirectiveClaim['kind'], request: Record<string, unknown>): PaymentDirectiveClaim => ({
    id: ID, service: 'cobros', kind, status: 'sending', transaction_id: 1, subscription_id: null, request, attempts: 1,
    lease_token: '22222222-2222-4222-8222-222222222222',
} as PaymentDirectiveClaim);

const lines = [
    { source: 'record', description: 'Pizza', quantity: 2, unit_amount: '10.25' },
    { source: 'extra', name: 'delivery', quantity: 1, unit_amount: '5' },
    { source: 'amount', quantity: 1, unit_amount: '1' },
];

describe('a directive is the call its kind names, under its own id', () => {
    it('opens a one-time checkout with the directive id as the idempotency key, and a description on every line', async () => {
        const { adapter, calls } = adapterOf();
        const report = await callProvider(claim('checkout', { currency_code: 'USD', lines, total: '26.5', payer: 'owner', ...PAGE }), { adapter, session: SESSION, payer: {} });
        expect(calls).toEqual([['createCheckout', {
            idempotency_key: ID, currency_code: 'USD', payer: {}, ...PAGE,
            // The line's description, else its extra line's name, else the service the tenant declared.
            lines: [{ description: 'Pizza', quantity: 2, unit_amount: '10.25' }, { description: 'delivery', quantity: 1, unit_amount: '5' }, { description: 'cobros', quantity: 1, unit_amount: '1' }],
        }]]);
        expect(report).toEqual({ status: 'accepted', provider_ref: 'pay_1', checkout_url: 'https://pay.example/1', expires_at: PAGE.expires_at });
    });

    it('opens a subscription, charging its item line each interval, and starts it now', async () => {
        const { adapter, calls } = adapterOf();
        const report = await callProvider(claim('subscribe', {
            currency_code: 'USD', lines: [{ source: 'item', quantity: 1, unit_amount: '24.95' }], total: '24.95', payer: 'owner', interval: 'P1M', item: 'plans:4', ...PAGE,
        }), { adapter, session: SESSION, payer: {} });
        expect(calls).toEqual([['createSubscription', {
            idempotency_key: ID, currency_code: 'USD', item: { description: 'plans:4', quantity: 1, unit_amount: '24.95' }, interval: 'P1M', payer: {}, ...PAGE,
        }]]);
        expect(report).toMatchObject({ status: 'accepted', checkout_url: 'https://pay.example/1' });
    });

    it('opens the subscription that replaces another, carrying when it starts', async () => {
        const { adapter, calls } = adapterOf();
        await callProvider(claim('replace', {
            currency_code: 'USD', lines: [{ source: 'item', quantity: 2, unit_amount: '24.95' }], total: '49.9', payer: 'owner', interval: 'P1M', item: 'plans:4',
            starts_at: '2026-12-14T10:00:00.000Z', replaces: 'sub_old', ...PAGE,
        }), { adapter, session: SESSION, payer: { email: 'buyer@acme.test' } });
        expect(calls).toEqual([['createSubscription', {
            idempotency_key: ID, currency_code: 'USD', item: { description: 'plans:4', quantity: 2, unit_amount: '24.95' }, interval: 'P1M',
            starts_at: '2026-12-14T10:00:00.000Z', payer: { email: 'buyer@acme.test' }, ...PAGE,
        }]]);
    });

    it('changes, cancels, ends the replaced and refunds by the reference the runtime named', async () => {
        const { adapter, calls } = adapterOf({ status: 'accepted', value: { provider_ref: 'op_1' } });
        const ctx = { adapter, session: SESSION, payer: {} };
        await callProvider(claim('change', { subscription: 'sub_1', effective: 'period_end', lines: [{ source: 'item', quantity: 2, unit_amount: '24.95' }], item: 'plans:4' }), ctx);
        await callProvider(claim('cancel', { subscription: 'sub_1', effective: 'period_end' }), ctx);
        await callProvider(claim('cancel_replaced', { subscription: 'sub_old', effective: 'immediately' }), ctx);
        await callProvider(claim('refund', { payment: 'pay_1', amount: { amount: '20.25', currency_code: 'USD' } }), ctx);
        expect(calls).toEqual([
            ['changeSubscription', { idempotency_key: ID, subscription: 'sub_1', effective: 'period_end', item: { description: 'plans:4', quantity: 2, unit_amount: '24.95' } }],
            ['cancelSubscription', { idempotency_key: ID, subscription: 'sub_1', effective: 'period_end' }],
            ['cancelSubscription', { idempotency_key: ID, subscription: 'sub_old', effective: 'immediately' }],
            ['refund', { idempotency_key: ID, payment: 'pay_1', amount: { amount: '20.25', currency_code: 'USD' } }],
        ]);
    });

    it('makes no call for a request the port refuses, and says `refused`, never `unknown`', async () => {
        const { adapter, calls } = adapterOf();
        const ctx = { adapter, session: SESSION, payer: {} };
        for (const bad of [
            claim('checkout', { currency_code: 'USD', lines, total: '1', payer: 'owner' }), // no return_url, no expires_at
            claim('subscribe', { currency_code: 'USD', lines: [{ source: 'item', quantity: 1, unit_amount: '1' }], total: '1', payer: 'owner', item: 'plans:4', ...PAGE }), // no interval
            claim('cancel_replaced', { effective: 'immediately' }), // the replaced subscription's reference is missing
            claim('change', { subscription: 'sub_1', effective: 'period_end', lines: [] }), // no item line
            claim('reconcile', {}),
        ]) {
            expect(await callProvider(bad, ctx)).toEqual({ status: 'refused', refusal_code: 'invalid_request' });
        }
        expect(calls).toEqual([]);
    });

    it('reports each of the port\'s three words', () => {
        expect(reportOf({ status: 'refused', code: 'card_declined' })).toEqual({ status: 'refused', refusal_code: 'card_declined' });
        expect(reportOf({ status: 'unknown' })).toEqual({ status: 'unknown' });
    });

    it('is refused as `unresolvable`, with nothing called, when what the call needs cannot be resolved', async () => {
        const { adapter, calls } = adapterOf();
        const faults: string[] = [];
        const execute = directiveExecutor({ resolve: async () => { throw new Error('custody down'); }, onResolveFault: (id) => faults.push(id) });
        expect(await execute(claim('cancel', { subscription: 's', effective: 'period_end' }), new AbortController().signal)).toEqual({ status: 'refused', refusal_code: 'unresolvable' });
        expect(faults).toEqual([ID]);
        expect(calls).toEqual([]);
        void adapter;
    });
});
