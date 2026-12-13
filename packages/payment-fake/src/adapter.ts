// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The fake provider's adapter: the port's requests translated into `FakePaymentProvider`'s API, and
 * its events translated back into the port's normalized vocabulary.
 *
 * It is written the way a real adapter is — over the `ProviderHttp` the edge hands it, never holding
 * the provider object — so it passes the same conformance suite, and a dev composition that installs
 * it exercises the edge's whole path.
 */

import type {
    CheckoutOpened,
    NormalizedPaymentEvent,
    OperationAccepted,
    PaymentAdapter,
    PaymentEventType,
    ProviderCall,
    ProviderHttpRequest,
    ProviderSession,
    ProviderState,
    StateQuery,
    WebhookDelivery,
    WebhookVerdict,
} from '@zarel-ai/payment-port';
import { MoneySchema, NormalizedPaymentEventSchema, SUBSCRIPTION_STATES } from '@zarel-ai/payment-port';
import { FAKE_API_BASE, type FakeEventType, type FakePayment, type FakeSubscription, type FakeWebhookBody } from './api.js';
import { FAKE_PAYMENT_PROVIDER } from './descriptor.js';
import { checkFakeSignature, FAKE_SIGNATURE_HEADER } from './signature.js';

const NORMALIZED: Readonly<Record<FakeEventType, PaymentEventType>> = {
    'checkout.paid': 'payment.succeeded',
    'checkout.declined': 'payment.failed',
    'checkout.expired': 'payment.expired',
    'subscription.authorized': 'subscription.activated',
    'subscription.declined': 'payment.failed',
    'subscription.expired': 'payment.expired',
    'subscription.charged': 'subscription.renewed',
    'subscription.charge_failed': 'subscription.past_due',
    'subscription.updated': 'subscription.changed',
    'subscription.ended': 'subscription.canceled',
    'refund.settled': 'refund.succeeded',
    'refund.rejected': 'refund.failed',
};

type Answer = { readonly kind: 'ok'; readonly body: unknown } | { readonly kind: 'refused'; readonly code: string } | { readonly kind: 'unknown' };

/** One request: a 2xx with a JSON body is an answer, a 4xx other than 409 a refusal, and anything else — no response, a 409, a 5xx, a body that is not JSON — unknown. */
async function call(session: ProviderSession, request: Omit<ProviderHttpRequest, 'headers'> & { readonly key?: string }): Promise<Answer> {
    const headers: Record<string, string> = { authorization: `Bearer ${session.api_key}`, accept: 'application/json' };
    if (request.body !== undefined) headers['content-type'] = 'application/json';
    if (request.key !== undefined) headers['idempotency-key'] = request.key;
    let response;
    try {
        response = await session.http.send({ method: request.method, url: request.url, headers, ...(request.body === undefined ? {} : { body: request.body }) });
    } catch {
        return { kind: 'unknown' };
    }
    // 409: the provider holds something under this key already. It is not "nothing happened", so it is
    // never a refusal the edge could take as never sent.
    if (response.status === 409) return { kind: 'unknown' };
    if (response.status >= 400 && response.status < 500) {
        let code = `http_${response.status}`;
        try {
            const error = (JSON.parse(response.body) as { error?: unknown }).error;
            if (typeof error === 'string') code = error;
        } catch {
            // the status is the code
        }
        return { kind: 'refused', code };
    }
    if (response.status < 200 || response.status >= 300) return { kind: 'unknown' };
    try {
        return { kind: 'ok', body: JSON.parse(response.body) as unknown };
    } catch {
        return { kind: 'unknown' };
    }
}

function settle<T>(answer: Answer, read: (body: unknown) => T | undefined): ProviderCall<T> {
    if (answer.kind === 'refused') return { status: 'refused', code: answer.code };
    if (answer.kind === 'unknown') return { status: 'unknown' };
    const value = read(answer.body);
    return value === undefined ? { status: 'unknown' } : { status: 'accepted', value };
}

const post = (session: ProviderSession, path: string, key: string, body: object): Promise<Answer> =>
    call(session, { method: 'POST', url: `${FAKE_API_BASE}${path}`, key, body: JSON.stringify({ reference: key, ...body }) });

const asObject = (v: unknown): Record<string, unknown> | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined);

const opened = (body: unknown): CheckoutOpened | undefined => {
    const o = asObject(body);
    return typeof o?.['id'] === 'string' && typeof o['url'] === 'string' && typeof o['expires_at'] === 'string'
        ? { provider_ref: o['id'], checkout_url: o['url'], expires_at: o['expires_at'] }
        : undefined;
};

const accepted = (body: unknown): OperationAccepted | undefined => {
    const id = asObject(body)?.['id'];
    return typeof id === 'string' ? { provider_ref: id } : undefined;
};

const PAYMENT_STATUS: Readonly<Record<FakePayment['status'], Extract<ProviderState, { kind: 'payment' }>['status']>> = {
    open: 'open', paid: 'succeeded', declined: 'failed', expired: 'expired', partially_refunded: 'partially_refunded', refunded: 'refunded',
};

/** An own key of a table of ours, read with a string the provider chose (code-patterns §9: never `in` or `table[key]` on it). */
const ownEntry = <V>(table: Readonly<Record<string, V>>, key: unknown): V | undefined =>
    typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

const text = (o: Record<string, unknown> | undefined, key: string): string | undefined => {
    const v = o !== undefined && Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined;
    return typeof v === 'string' ? v : undefined;
};

/** Every answer is built from fields read and checked one by one, and parsed by the port's own schema before it leaves; anything else is `undefined`, which the caller reports as unknown. */
function stateOf(body: unknown): ProviderState | undefined {
    const o = asObject(body);
    const id = text(o, 'id');
    const reference = text(o, 'reference');
    if (id === undefined || reference === undefined) return undefined;
    if (o?.['object'] === 'payment') {
        const status = ownEntry(PAYMENT_STATUS, o['status']);
        const amount = MoneySchema.safeParse({ amount: o['total'], currency_code: o['currency_code'] });
        return status === undefined || !amount.success ? undefined : { kind: 'payment', provider_ref: id, reference, status, amount: amount.data };
    }
    if (o?.['object'] === 'subscription') {
        const status = (SUBSCRIPTION_STATES as readonly unknown[]).includes(o['status']) ? o['status'] as FakeSubscription['status'] : undefined;
        const end = text(o, 'current_period_end');
        if (status === undefined || typeof o['cancel_at_period_end'] !== 'boolean') return undefined;
        return { kind: 'subscription', provider_ref: id, reference, status, cancel_at_period_end: o['cancel_at_period_end'], ...(end === undefined ? {} : { current_period_end: end }) };
    }
    return undefined;
}

function normalized(body: unknown, eventId: string): readonly NormalizedPaymentEvent[] | undefined {
    const e = asObject(body);
    const type = ownEntry(NORMALIZED, e?.['type']);
    const d = asObject(e?.['data']);
    if (e?.['object'] !== 'event' || e['id'] !== eventId || type === undefined || d === undefined) return undefined;
    const currency = d['currency_code'];
    const charged = e['charge'] ?? (d['object'] === 'refund' ? d['amount'] : e['type'] === 'checkout.paid' ? d['total'] : null);
    const end = d['object'] === 'subscription' ? d['current_period_end'] : null;
    const event = NormalizedPaymentEventSchema.safeParse({
        event_id: eventId,
        type,
        occurred_at: e['created'],
        provider_ref: d['id'],
        reference: d['reference'],
        ...(charged === null ? {} : { amount: { amount: charged, currency_code: currency } }),
        ...(end === null || end === undefined ? {} : { current_period_end: end }),
    });
    return event.success ? [event.data] : undefined;
}

function parseBody(raw: Uint8Array): FakeWebhookBody | undefined {
    try {
        const o = asObject(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)));
        return typeof o?.['event'] === 'string' && (o['object'] === 'payment' || o['object'] === 'subscription') && typeof o['id'] === 'string'
            ? { event: o['event'], object: o['object'], id: o['id'] }
            : undefined;
    } catch {
        return undefined;
    }
}

const queryPath = (q: StateQuery): string => {
    const collection = q.kind === 'payment' ? 'payments' : 'subscriptions';
    return q.by === 'provider_ref' ? `/${collection}/${encodeURIComponent(q.provider_ref)}` : `/${collection}?reference=${encodeURIComponent(q.reference)}`;
};

export function createFakePaymentAdapter(): PaymentAdapter {
    const window = FAKE_PAYMENT_PROVIDER.webhook_signature.replay_window_seconds ?? 0;
    const adapter: PaymentAdapter = {
        descriptor: FAKE_PAYMENT_PROVIDER,

        async createCheckout(session, r) {
            return settle(await post(session, '/payments', r.idempotency_key, {
                currency_code: r.currency_code, lines: r.lines, expires_at: r.expires_at, return_url: r.return_url,
                ...(r.payer.email === undefined ? {} : { payer_email: r.payer.email }),
            }), opened);
        },

        async createSubscription(session, r) {
            return settle(await post(session, '/subscriptions', r.idempotency_key, {
                currency_code: r.currency_code, item: r.item, interval: r.interval, expires_at: r.expires_at, return_url: r.return_url,
                ...(r.starts_at === undefined ? {} : { starts_at: r.starts_at }),
                ...(r.payer.email === undefined ? {} : { payer_email: r.payer.email }),
            }), opened);
        },

        async changeSubscription(session, r) {
            return settle(await post(session, `/subscriptions/${encodeURIComponent(r.subscription)}/change`, r.idempotency_key, { item: r.item, effective: r.effective }), accepted);
        },

        async cancelSubscription(session, r) {
            return settle(await post(session, `/subscriptions/${encodeURIComponent(r.subscription)}/cancel`, r.idempotency_key, { effective: r.effective }), accepted);
        },

        async refund(session, r) {
            return settle(await post(session, '/refunds', r.idempotency_key, { payment: r.payment, amount: r.amount.amount, currency_code: r.amount.currency_code }), accepted);
        },

        async queryState(session, q) {
            return settle(await call(session, { method: 'GET', url: `${FAKE_API_BASE}${queryPath(q)}` }), stateOf);
        },

        verifyWebhook(delivery: WebhookDelivery, webhookSecret: string, now: Date): WebhookVerdict {
            const header = delivery.headers[FAKE_SIGNATURE_HEADER];
            if (header === undefined) return { verified: false, refusal: 'missing_signature' };
            const { check, timestamp } = checkFakeSignature(header, webhookSecret, delivery.raw_body);
            if (check !== 'ok') return { verified: false, refusal: check };
            if (Math.abs(now.getTime() / 1000 - (timestamp ?? 0)) > window) return { verified: false, refusal: 'replayed' };
            const body = parseBody(delivery.raw_body);
            if (body === undefined) return { verified: false, refusal: 'malformed' };
            return { verified: true, event_id: body.event, subject: { by: 'provider_ref', kind: body.object, provider_ref: body.id } };
        },

        async normalizeWebhook(session, webhook) {
            return settle(await call(session, { method: 'GET', url: `${FAKE_API_BASE}/events/${encodeURIComponent(webhook.event_id)}` }), (b) => normalized(b, webhook.event_id));
        },
    };
    return adapter;
}
