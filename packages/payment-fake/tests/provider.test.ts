// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The rules a dev or test composition leans on the fake provider for: a retry never creates twice, a
 * refund never takes a payment past its total, a change at the period's end is reported when it takes
 * effect, and a lost answer can be found again by its key.
 */
import type { NormalizedPaymentEvent, OperationAccepted, PaymentAdapter, ProviderCall, ProviderSession, WebhookDelivery } from '@zarel-ai/payment-port';
import { checkoutRequest, freshProvider, NOW, subscriptionRequest, WEBHOOK_SECRET } from './support';

async function eventsOf(adapter: PaymentAdapter, session: ProviderSession, delivery: WebhookDelivery): Promise<readonly NormalizedPaymentEvent[]> {
    const verdict = adapter.verifyWebhook(delivery, WEBHOOK_SECRET, NOW);
    if (!verdict.verified) throw new Error(`refused: ${verdict.refusal}`);
    const call = await adapter.normalizeWebhook(session, verdict);
    if (call.status !== 'accepted') throw new Error(`normalization: ${call.status}`);
    return call.value;
}

const refOf = (call: { status: string; value?: { provider_ref: string } }): string => {
    if (call.status !== 'accepted' || call.value === undefined) throw new Error(`expected accepted, got ${call.status}`);
    return call.value.provider_ref;
};

describe('the fake provider', () => {
    it('answers a retry with the same key with the checkout it already created', async () => {
        const { adapter, session } = freshProvider();
        const first = await adapter.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const retry = await adapter.createCheckout(session, checkoutRequest('checkout-key-0001'));
        expect(retry).toEqual(first);
        expect(refOf(first)).toBe('pay_1');
    });

    it('answers the same key on a different request as unknown, never as a refusal, because something exists under it', async () => {
        const { adapter, session } = freshProvider();
        await adapter.createCheckout(session, checkoutRequest('checkout-key-0001'));
        const other = { ...checkoutRequest('checkout-key-0001'), currency_code: 'BRL' };
        expect(await adapter.createCheckout(session, other)).toEqual({ status: 'unknown' });
    });

    it('answers a provider body it cannot read as unknown, and never throws for it', async () => {
        const { adapter } = freshProvider();
        const answering = (body: string): ProviderSession => ({ http: { send: () => Promise.resolve({ status: 200, headers: {}, body }) }, api_key: 'k' });
        const evil = '{"object":"event","id":"evt_1","type":"constructor","created":"2026-11-12T10:00:00.000Z","data":{}}';
        expect(await adapter.normalizeWebhook(answering(evil), { event_id: 'evt_1', subject: { by: 'provider_ref', kind: 'payment', provider_ref: 'p' } })).toEqual({ status: 'unknown' });
        expect(await adapter.normalizeWebhook(answering('{"object":"event","id":"evt_1","type":"checkout.paid"}'), { event_id: 'evt_1', subject: { by: 'provider_ref', kind: 'payment', provider_ref: 'p' } })).toEqual({ status: 'unknown' });
        expect(await adapter.queryState(answering('{"object":"payment","id":"p","reference":"r","status":"toString"}'), { by: 'provider_ref', kind: 'payment', provider_ref: 'p' })).toEqual({ status: 'unknown' });
    });

    it('refuses a request under another API key', async () => {
        const { adapter, provider } = freshProvider();
        expect(await adapter.createCheckout({ http: provider, api_key: 'sk_wrong_000' }, checkoutRequest('checkout-key-0001')))
            .toEqual({ status: 'refused', code: 'unauthorized' });
    });

    it('finds a checkout whose answer was lost, by the key it was created with', async () => {
        const { adapter, provider } = freshProvider();
        const lossy: ProviderSession = { http: { send: async (r) => { await provider.send(r); throw new Error('timeout'); } }, api_key: 'sk_test_fake_0001' };
        expect(await adapter.createCheckout(lossy, checkoutRequest('checkout-key-0001'))).toEqual({ status: 'unknown' });
        const found = await adapter.queryState({ http: provider, api_key: 'sk_test_fake_0001' }, { by: 'reference', kind: 'payment', reference: 'checkout-key-0001' });
        expect(found).toEqual({ status: 'accepted', value: { kind: 'payment', provider_ref: 'pay_1', reference: 'checkout-key-0001', status: 'open', amount: { amount: '25.5', currency_code: 'USD' } } });
    });

    it('reads a 5xx as unknown, never as a refusal', async () => {
        const { adapter } = freshProvider();
        const failing: ProviderSession = { http: { send: () => Promise.resolve({ status: 503, headers: {}, body: '{"error":"overloaded"}' }) }, api_key: 'k' };
        expect(await adapter.refund(failing, { idempotency_key: 'refund-key-0001', payment: 'pay_1', amount: { amount: '1', currency_code: 'USD' } })).toEqual({ status: 'unknown' });
    });

    it('never refunds a payment past its total, and reports it refunded when the refunds add up', async () => {
        const { adapter, session, provider } = freshProvider();
        const pay = refOf(await adapter.createCheckout(session, checkoutRequest('checkout-key-0001')));
        provider.pay(pay);
        const refund = (key: string, amount: string): Promise<ProviderCall<OperationAccepted>> => adapter.refund(session, { idempotency_key: key, payment: pay, amount: { amount, currency_code: 'USD' } });

        const first = refOf(await refund('refund-key-0001', '20'));
        expect(await refund('refund-key-0002', '5.51')).toEqual({ status: 'refused', code: 'refund_exceeds_payment' });
        const second = refOf(await refund('refund-key-0003', '5.5'));
        expect((await eventsOf(adapter, session, provider.settleRefund(first)))[0]).toMatchObject({ type: 'refund.succeeded', provider_ref: first, amount: { amount: '20', currency_code: 'USD' } });
        expect(await adapter.queryState(session, { by: 'provider_ref', kind: 'payment', provider_ref: pay })).toMatchObject({ value: { status: 'partially_refunded' } });
        provider.settleRefund(second);
        expect(await adapter.queryState(session, { by: 'provider_ref', kind: 'payment', provider_ref: pay })).toMatchObject({ value: { status: 'refunded' } });
    });

    it('a rejected refund frees its part of the total', async () => {
        const { adapter, session, provider } = freshProvider();
        const pay = refOf(await adapter.createCheckout(session, checkoutRequest('checkout-key-0001')));
        provider.pay(pay);
        const all = refOf(await adapter.refund(session, { idempotency_key: 'refund-key-0001', payment: pay, amount: { amount: '25.5', currency_code: 'USD' } }));
        expect((await eventsOf(adapter, session, provider.rejectRefund(all)))[0]?.type).toBe('refund.failed');
        expect((await adapter.refund(session, { idempotency_key: 'refund-key-0002', payment: pay, amount: { amount: '25.5', currency_code: 'USD' } })).status).toBe('accepted');
    });

    it('reports a change at the period\'s end when it takes effect, charged at the new price', async () => {
        const { adapter, session, provider } = freshProvider();
        const sub = refOf(await adapter.createSubscription(session, subscriptionRequest('subscription-key-0001')));
        provider.pay(sub);
        expect(provider.takeWebhooks()).toHaveLength(1);
        expect((await adapter.changeSubscription(session, { idempotency_key: 'change-key-0001', subscription: sub, item: { description: 'Corp plan', quantity: 3, unit_amount: '99' }, effective: 'period_end' })).status).toBe('accepted');
        expect(provider.takeWebhooks()).toEqual([]);
        expect(await eventsOf(adapter, session, provider.renew(sub))).toEqual([expect.objectContaining({
            type: 'subscription.changed', amount: { amount: '297', currency_code: 'USD' }, current_period_end: '2027-01-12T10:00:00.000Z',
        })]);
    });

    it('reports an immediate change and an immediate cancellation as they happen', async () => {
        const { adapter, session, provider } = freshProvider();
        const sub = refOf(await adapter.createSubscription(session, subscriptionRequest('subscription-key-0001')));
        provider.pay(sub);
        provider.takeWebhooks();
        await adapter.changeSubscription(session, { idempotency_key: 'change-key-0001', subscription: sub, item: { description: 'Pro plan', quantity: 2, unit_amount: '49.9' }, effective: 'immediately' });
        await adapter.cancelSubscription(session, { idempotency_key: 'cancel-key-0001', subscription: sub, effective: 'immediately' });
        const types = [];
        for (const d of provider.takeWebhooks()) types.push(...(await eventsOf(adapter, session, d)).map((e) => e.type));
        expect(types).toEqual(['subscription.changed', 'subscription.canceled']);
    });

    it('ends a subscription canceled at the period\'s end at its renewal, instead of charging it', async () => {
        const { adapter, session, provider } = freshProvider();
        const sub = refOf(await adapter.createSubscription(session, subscriptionRequest('subscription-key-0001')));
        provider.pay(sub);
        await adapter.cancelSubscription(session, { idempotency_key: 'cancel-key-0001', subscription: sub, effective: 'period_end' });
        expect(await adapter.queryState(session, { by: 'provider_ref', kind: 'subscription', provider_ref: sub })).toMatchObject({ value: { status: 'active', cancel_at_period_end: true } });
        expect((await eventsOf(adapter, session, provider.renew(sub)))[0]?.type).toBe('subscription.canceled');
    });

    it('charges a deferred subscription nothing at authorization, and its first period at its start date', async () => {
        const { adapter, session, provider } = freshProvider();
        const sub = refOf(await adapter.createSubscription(session, { ...subscriptionRequest('subscription-key-0001'), starts_at: '2026-12-01T00:00:00.000Z' }));
        const [activated] = await eventsOf(adapter, session, provider.pay(sub));
        expect(activated).toMatchObject({ type: 'subscription.activated', current_period_end: '2026-12-01T00:00:00.000Z' });
        expect(activated?.amount).toBeUndefined();
        expect(await eventsOf(adapter, session, provider.renew(sub))).toEqual([expect.objectContaining({
            type: 'subscription.renewed', amount: { amount: '49.9', currency_code: 'USD' }, current_period_end: '2027-01-01T00:00:00.000Z',
        })]);
    });

    it('ends a monthly period begun on the 31st on the last day of a shorter month', async () => {
        const { adapter, session, provider } = freshProvider();
        const sub = refOf(await adapter.createSubscription(session, { ...subscriptionRequest('subscription-key-0001'), starts_at: '2027-01-31T00:00:00.000Z' }));
        provider.pay(sub);
        expect((await eventsOf(adapter, session, provider.renew(sub)))[0]?.current_period_end).toBe('2027-02-28T00:00:00.000Z');
    });

    it('refuses a refund of nothing', async () => {
        const { adapter, session, provider } = freshProvider();
        const pay = refOf(await adapter.createCheckout(session, checkoutRequest('checkout-key-0001')));
        provider.pay(pay);
        expect(await adapter.refund(session, { idempotency_key: 'refund-key-0001', payment: pay, amount: { amount: '0', currency_code: 'USD' } }))
            .toEqual({ status: 'refused', code: 'amount_required' });
    });

    it('refuses an amount finer than its currency\'s exponent on every path that carries one, and accepts one at the exponent', async () => {
        const { adapter, session, provider } = freshProvider();
        const line = (unit_amount: string): { description: string; quantity: number; unit_amount: string } => ({ description: 'Pizza', quantity: 1, unit_amount });
        const checkout = (key: string, currency_code: string, unit_amount: string): Promise<ProviderCall<OperationAccepted>> => adapter.createCheckout(session, { ...checkoutRequest(key), currency_code, lines: [line(unit_amount)] });
        const finer = { status: 'refused', code: 'amount_finer_than_currency' };
        expect(await checkout('checkout-key-0001', 'USD', '10.739')).toEqual(finer);
        expect(await checkout('checkout-key-0002', 'CLP', '1500.5')).toEqual(finer);
        expect(await checkout('checkout-key-0003', 'XXX', '1')).toEqual(finer);
        expect((await checkout('checkout-key-0004', 'CLP', '1500')).status).toBe('accepted');
        expect((await checkout('checkout-key-0005', 'USD', '10.74')).status).toBe('accepted');
        expect(await adapter.createSubscription(session, { ...subscriptionRequest('subscription-key-0001'), item: line('49.999') })).toEqual(finer);
        const sub = refOf(await adapter.createSubscription(session, subscriptionRequest('subscription-key-0002')));
        provider.pay(sub);
        expect(await adapter.changeSubscription(session, { idempotency_key: 'change-key-0001', subscription: sub, item: line('49.999'), effective: 'immediately' })).toEqual(finer);
        const pay = refOf(await adapter.createCheckout(session, checkoutRequest('checkout-key-0006')));
        provider.pay(pay);
        expect(await adapter.refund(session, { idempotency_key: 'refund-key-0001', payment: pay, amount: { amount: '1.005', currency_code: 'USD' } })).toEqual(finer);
    });

    it('reports a failed renewal as past due, a declined and an expired checkout as failed and expired', async () => {
        const { adapter, session, provider } = freshProvider();
        const sub = refOf(await adapter.createSubscription(session, subscriptionRequest('subscription-key-0001')));
        provider.pay(sub);
        expect((await eventsOf(adapter, session, provider.failRenewal(sub)))[0]?.type).toBe('subscription.past_due');
        const a = refOf(await adapter.createCheckout(session, checkoutRequest('checkout-key-0001')));
        const b = refOf(await adapter.createCheckout(session, checkoutRequest('checkout-key-0002')));
        expect((await eventsOf(adapter, session, provider.decline(a)))[0]?.type).toBe('payment.failed');
        expect((await eventsOf(adapter, session, provider.expire(b)))[0]?.type).toBe('payment.expired');
    });
});
