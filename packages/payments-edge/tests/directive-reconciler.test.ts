// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import type { PaymentAdapter, ProviderCall, ProviderState, StateQuery } from '@zarel-ai/payment-port';
import type { PaymentDirectiveClaim } from '@zarel-ai/sdk';
import type { ExecuteDirective } from '../src/directive-worker';
import { directiveReconciler, eventOf, executorByKind, queryOf } from '../src/directive-reconciler';

const STUCK = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-01T10:00:00.000Z');
const SESSION = { http: { send: async (): Promise<never> => { throw new Error('unused'); } }, api_key: 'sk' };

const claim = (request: Record<string, unknown>, subscription: number | null = null): PaymentDirectiveClaim => ({
    id: 'r1', service: 'cobros', kind: 'reconcile', status: 'sending', transaction_id: subscription === null ? 1 : null, subscription_id: subscription, request, attempts: 1,
    lease_token: 'l',
} as PaymentDirectiveClaim);

interface Harness { run: ExecuteDirective; asked: StateQuery[]; said: Array<[string, string]>; applied: unknown[]; faults: unknown[] }

function harness(answer: ProviderCall<ProviderState> | Error): Harness {
    const asked: StateQuery[] = [];
    const said: Array<[string, string]> = [];
    const applied: unknown[] = [];
    const faults: unknown[] = [];
    const adapter = { queryState: async (_s: unknown, q: StateQuery): Promise<ProviderCall<ProviderState>> => { asked.push(q); if (answer instanceof Error) throw answer; return answer; } } as unknown as PaymentAdapter;
    const run = directiveReconciler({
        resolve: async () => ({ adapter, session: SESSION, payer: {} }),
        ports: { providerStatus: async (id, status) => { said.push([id, status]); }, apply: async (e) => { applied.push(e); } },
        now: () => NOW,
        onFault: (_id, error) => faults.push(error),
    });
    return { run, asked, said, applied, faults };
}

const paid: ProviderState = { kind: 'payment', provider_ref: 'pay_1', status: 'succeeded', amount: { amount: '26.5', currency_code: 'USD' } };
const signal = new AbortController().signal;

describe('a reconciliation asks the provider, and only a provider\'s answer settles anything', () => {
    it('looks a one-time checkout up by the directive id, and says `sent` and the state the provider holds', async () => {
        const h = harness({ status: 'accepted', value: paid });
        expect(await h.run(claim({ directive: STUCK, kind: 'checkout' }), signal)).toEqual({ status: 'unknown' });
        expect(h.asked).toEqual([{ by: 'reference', kind: 'payment', reference: STUCK }]);
        expect(h.said).toEqual([[STUCK, 'sent']]);
        expect(h.applied).toEqual([{
            event_id: `zarel.reconcile.${STUCK}.succeeded`, type: 'payment.succeeded', occurred_at: NOW.toISOString(), provider_ref: 'pay_1', reference: STUCK,
            amount: { amount: '26.5', currency_code: 'USD' },
        }]);
    });

    it('says `failed` only when the provider answered that it holds nothing under the reference', async () => {
        const h = harness({ status: 'refused', code: 'not_found' });
        await h.run(claim({ directive: STUCK, kind: 'checkout' }), signal);
        expect(h.said).toEqual([[STUCK, 'failed']]);
        expect(h.applied).toEqual([]);
    });

    it('says nothing on silence, another refusal, a thrown lookup or a state that is no word yet', async () => {
        for (const answer of [{ status: 'unknown' } as const, { status: 'refused', code: 'rate_limited' } as const, new Error('socket')]) {
            const h = harness(answer);
            expect(await h.run(claim({ directive: STUCK, kind: 'checkout' }), signal)).toEqual({ status: 'unknown' });
            expect(h.said).toEqual([]);
            expect(h.applied).toEqual([]);
            expect(h.faults).toHaveLength(answer instanceof Error ? 1 : 0);
        }
        const open = harness({ status: 'accepted', value: { kind: 'payment', provider_ref: 'pay_1', status: 'open', amount: { amount: '1', currency_code: 'USD' } } });
        await open.run(claim({ directive: STUCK, kind: 'checkout' }), signal);
        expect(open.said).toEqual([[STUCK, 'sent']]);
        expect(open.applied).toEqual([]);
    });

    it('looks up by the provider\'s reference once it is known, a subscription for one a transition opened and for a replacement, and nothing for a refund, change or cancellation', async () => {
        expect(queryOf(claim({ directive: STUCK, kind: 'subscribe', provider_ref: 'sub_1' }, 9))).toEqual({ by: 'provider_ref', kind: 'subscription', provider_ref: 'sub_1' });
        expect(queryOf(claim({ directive: STUCK, kind: 'replace' }, 9))).toEqual({ by: 'reference', kind: 'subscription', reference: STUCK });
        for (const kind of ['refund', 'change', 'cancel', 'cancel_replaced']) expect(queryOf(claim({ directive: STUCK, kind }, 9))).toBeUndefined();
        const h = harness({ status: 'refused', code: 'not_found' });
        await h.run(claim({ directive: STUCK, kind: 'refund' }), signal);
        expect(h.asked).toEqual([]);
        expect(h.said).toEqual([]);
    });

    it('turns a subscription\'s state into the event of its word, with the period it paid', () => {
        const state: ProviderState = { kind: 'subscription', provider_ref: 'sub_1', status: 'active', current_period_end: '2027-01-01T00:00:00.000Z', cancel_at_period_end: false };
        expect(eventOf(state, STUCK, NOW)).toMatchObject({ type: 'subscription.activated', current_period_end: '2027-01-01T00:00:00.000Z', event_id: `zarel.reconcile.${STUCK}.active` });
        expect(eventOf({ ...state, status: 'pending' }, STUCK, NOW)).toBeUndefined();
    });

    it('routes a reconcile directive to the lookup and every other kind to its call', async () => {
        const seen: string[] = [];
        const route = executorByKind(async () => { seen.push('call'); return { status: 'unknown' }; }, async () => { seen.push('reconcile'); return { status: 'unknown' }; });
        await route(claim({}), signal);
        await route({ ...claim({}), kind: 'checkout' }, signal);
        expect(seen).toEqual(['reconcile', 'call']);
    });
});
