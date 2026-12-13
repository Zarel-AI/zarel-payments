// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * FakePaymentProvider — an in-memory payment provider, served as a `ProviderHttp`.
 *
 * It is what the fake adapter talks to, in place of a vendor's API, so the adapter is exercised over
 * HTTP-shaped requests exactly as a real one is. It keeps the state a provider keeps and honours the
 * rules a dev or test composition leans on:
 *
 * - a create carrying an `idempotency-key` it has seen answers the first answer again, and the same
 *   key on a different request is refused (409), so a retry never creates twice;
 * - a refund is refused when it would take a payment past its total;
 * - an amount with more fractional digits than its currency's declared exponent is refused (400),
 *   and so is a currency the descriptor does not declare: the runtime rounds at the charge, so a
 *   path that skipped it fails here and not in silence;
 * - every request needs `authorization: Bearer <api key>`.
 *
 * What a payer or the provider's own schedule does — paying, declining, letting a checkout expire, a
 * renewal, a failed renewal, a settled refund — is driven by the methods below. Each one, and each
 * accepted cancellation or change that takes effect at once, queues a webhook signed under the
 * webhook secret; `takeWebhooks()` hands them over. The clock is injected, never read.
 */

import type { ProviderHttp, ProviderHttpRequest, ProviderHttpResponse, WebhookDelivery } from '@zarel-ai/payment-port';
import {
    FAKE_API_BASE,
    FAKE_CHECKOUT_BASE,
    type FakeEvent,
    type FakeEventType,
    type FakeLine,
    type FakePayment,
    type FakeRefund,
    type FakeSubscription,
    type FakeWebhookBody,
} from './api.js';
import { FAKE_PAYMENT_PROVIDER } from './descriptor.js';
import { fromUnits, lineTotal, toUnits } from './decimal.js';
import { FAKE_SIGNATURE_HEADER, signFakeWebhook } from './signature.js';

export interface FakePaymentProviderOptions {
    readonly apiKey: string;
    readonly webhookSecret: string;
    readonly now: () => Date;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const json = (status: number, body: unknown): ProviderHttpResponse => ({
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
});
const refuse = (status: number, error: string): ProviderHttpResponse => json(status, { error });

/** `P<n>D|W|M|Y` after `from`, in UTC. A month or a year that has no such day ends on its last one (Jan 31 + P1M is Feb 28), never overflowing into the next. */
function addPeriod(from: Date, period: string): Date {
    const m = /^P([1-9]\d*)([DWMY])$/.exec(period);
    if (m === null) return from;
    const n = Number(m[1]);
    const d = new Date(from.getTime());
    if (m[2] === 'D' || m[2] === 'W') {
        d.setUTCDate(d.getUTCDate() + (m[2] === 'W' ? 7 * n : n));
        return d;
    }
    const months = m[2] === 'M' ? n : 12 * n;
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + months);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
    return d;
}

const isLine = (v: unknown): v is FakeLine => {
    const l = v as Partial<FakeLine> | null;
    return typeof l === 'object' && l !== null && typeof l.description === 'string' && Number.isInteger(l.quantity)
        && (l.quantity ?? 0) >= 1 && typeof l.unit_amount === 'string' && /^\d+(?:\.\d{1,4})?$/.test(l.unit_amount);
};

/** Whether `amount` has no more fractional digits than `currency`'s declared exponent; false for an undeclared currency. */
const exactIn = (currency: unknown, amount: string): boolean => {
    const exponent = FAKE_PAYMENT_PROVIDER.currencies.find((c) => c.code === currency)?.exponent;
    return exponent !== undefined && (amount.split('.')[1] ?? '').length <= exponent;
};

export class FakePaymentProvider implements ProviderHttp {
    private readonly payments = new Map<string, Mutable<FakePayment>>();
    private readonly subscriptions = new Map<string, Mutable<FakeSubscription>>();
    private readonly refunds = new Map<string, Mutable<FakeRefund>>();
    private readonly events = new Map<string, FakeEvent>();
    private readonly idempotent = new Map<string, { readonly request: string; readonly response: ProviderHttpResponse }>();
    private readonly outbox: WebhookDelivery[] = [];
    private sequence = 0;

    constructor(private readonly options: FakePaymentProviderOptions) {}

    send(request: ProviderHttpRequest): Promise<ProviderHttpResponse> {
        return Promise.resolve(this.answer(request));
    }

    /** The webhooks queued since the last call, oldest first. */
    takeWebhooks(): WebhookDelivery[] {
        return this.outbox.splice(0, this.outbox.length);
    }

    // ── what the payer, or the provider's own schedule, does ────────────────────────────────────

    /** The payer completes the checkout of a payment or a subscription. */
    pay(id: string): WebhookDelivery {
        const p = this.payments.get(id);
        if (p !== undefined && p.status === 'open') {
            p.status = 'paid';
            return this.emit('checkout.paid', p, p.total);
        }
        const s = this.subscriptions.get(id);
        if (s !== undefined && s.status === 'pending') {
            s.status = 'active';
            // A deferred subscription is paid through nothing yet: its first period ends where it
            // starts, and its first charge is the renewal at `starts_at`.
            s.current_period_end = s.starts_at ?? addPeriod(this.options.now(), s.interval).toISOString();
            return this.emit('subscription.authorized', s, s.starts_at === null ? this.itemTotal(s.item) : null);
        }
        throw new Error(`fake provider: nothing open to pay under \`${id}\``);
    }

    /** The payer's payment is declined at checkout. */
    decline(id: string): WebhookDelivery {
        const p = this.payments.get(id);
        if (p !== undefined && p.status === 'open') {
            p.status = 'declined';
            return this.emit('checkout.declined', p, null);
        }
        const s = this.subscriptions.get(id);
        if (s !== undefined && s.status === 'pending') {
            s.status = 'canceled';
            return this.emit('subscription.declined', s, null);
        }
        throw new Error(`fake provider: nothing open to decline under \`${id}\``);
    }

    /** The checkout passes its expiry without being completed. */
    expire(id: string): WebhookDelivery {
        const p = this.payments.get(id);
        if (p !== undefined && p.status === 'open') {
            p.status = 'expired';
            return this.emit('checkout.expired', p, null);
        }
        const s = this.subscriptions.get(id);
        if (s !== undefined && s.status === 'pending') {
            s.status = 'canceled';
            return this.emit('subscription.expired', s, null);
        }
        throw new Error(`fake provider: nothing open to expire under \`${id}\``);
    }

    /**
     * The period ends. A subscription set to cancel at the period's end ends; one with a change
     * scheduled for the period's end is charged the new price and reports the change; any other is
     * charged and renewed.
     */
    renew(id: string): WebhookDelivery {
        const s = this.liveSubscription(id);
        if (s.cancel_at_period_end) {
            s.status = 'canceled';
            return this.emit('subscription.ended', s, null);
        }
        s.status = 'active';
        s.current_period_end = addPeriod(new Date(s.current_period_end ?? this.options.now().toISOString()), s.interval).toISOString();
        if (s.pending_item !== null) {
            s.item = s.pending_item;
            s.pending_item = null;
            return this.emit('subscription.updated', s, this.itemTotal(s.item));
        }
        return this.emit('subscription.charged', s, this.itemTotal(s.item));
    }

    /** A renewal's charge fails; the provider will retry by its own policy. */
    failRenewal(id: string): WebhookDelivery {
        const s = this.liveSubscription(id);
        s.status = 'past_due';
        return this.emit('subscription.charge_failed', s, this.itemTotal(s.item));
    }

    /** The provider ends the subscription — its retries ran out, or the payer canceled on its site. */
    end(id: string): WebhookDelivery {
        const s = this.liveSubscription(id);
        s.status = 'canceled';
        return this.emit('subscription.ended', s, null);
    }

    settleRefund(id: string): WebhookDelivery {
        const r = this.pendingRefund(id);
        r.status = 'settled';
        const p = this.payments.get(r.payment);
        if (p !== undefined) {
            p.refunded_total = fromUnits(toUnits(p.refunded_total) + toUnits(r.amount));
            p.status = toUnits(p.refunded_total) >= toUnits(p.total) ? 'refunded' : 'partially_refunded';
        }
        return this.emit('refund.settled', r, null);
    }

    rejectRefund(id: string): WebhookDelivery {
        const r = this.pendingRefund(id);
        r.status = 'rejected';
        return this.emit('refund.rejected', r, null);
    }

    // ── the API ─────────────────────────────────────────────────────────────────────────────────

    private answer(request: ProviderHttpRequest): ProviderHttpResponse {
        if (request.headers['authorization'] !== `Bearer ${this.options.apiKey}`) return refuse(401, 'unauthorized');
        if (!request.url.startsWith(`${FAKE_API_BASE}/`)) return refuse(404, 'not_found');
        const url = new URL(request.url);
        const path = url.pathname.slice(new URL(FAKE_API_BASE).pathname.length);

        if (request.method === 'GET') return this.read(path, url.searchParams);
        if (request.method !== 'POST') return refuse(405, 'method_not_allowed');

        const key = request.headers['idempotency-key'];
        if (key === undefined) return refuse(400, 'idempotency_key_required');
        const fingerprint = `${path}\n${request.body ?? ''}`;
        const seen = this.idempotent.get(key);
        if (seen !== undefined) return seen.request === fingerprint ? seen.response : refuse(409, 'idempotency_key_reused');

        let body: Record<string, unknown>;
        try {
            body = JSON.parse(request.body ?? '') as Record<string, unknown>;
        } catch {
            return refuse(400, 'malformed_body');
        }
        const response = this.write(path, body, key);
        if (response.status < 500) this.idempotent.set(key, { request: fingerprint, response });
        return response;
    }

    private read(path: string, query: URLSearchParams): ProviderHttpResponse {
        const m = /^\/(payments|subscriptions|events)(?:\/([^/]+))?$/.exec(path);
        if (m === null) return refuse(404, 'not_found');
        const table: ReadonlyMap<string, object> = m[1] === 'payments' ? this.payments : m[1] === 'subscriptions' ? this.subscriptions : this.events;
        if (m[2] !== undefined) {
            const found = table.get(m[2]);
            return found === undefined ? refuse(404, 'not_found') : json(200, found);
        }
        const reference = query.get('reference');
        if (reference === null || m[1] === 'events') return refuse(400, 'reference_required');
        const found = [...table.values()].find((o) => (o as { reference?: string }).reference === reference);
        return found === undefined ? refuse(404, 'not_found') : json(200, found);
    }

    private write(path: string, body: Record<string, unknown>, key: string): ProviderHttpResponse {
        if (body['reference'] !== key) return refuse(400, 'reference_must_be_the_idempotency_key');
        if (path === '/payments') return this.createPayment(body, key);
        if (path === '/subscriptions') return this.createSubscription(body, key);
        if (path === '/refunds') return this.createRefund(body, key);
        const m = /^\/subscriptions\/([^/]+)\/(change|cancel)$/.exec(path);
        if (m === null) return refuse(404, 'not_found');
        const [, id = '', operation] = m;
        const s = this.subscriptions.get(id);
        if (s === undefined) return refuse(404, 'not_found');
        if (s.status === 'canceled' || s.status === 'pending') return refuse(422, 'subscription_not_live');
        const effective = body['effective'];
        if (effective !== 'immediately' && effective !== 'period_end') return refuse(400, 'effective_required');
        if (operation === 'cancel') {
            if (effective === 'immediately') {
                s.status = 'canceled';
                this.emit('subscription.ended', s, null);
            } else {
                s.cancel_at_period_end = true;
            }
            return json(200, s);
        }
        if (!isLine(body['item'])) return refuse(400, 'item_required');
        if (!exactIn(s.currency_code, body['item'].unit_amount)) return refuse(400, 'amount_finer_than_currency');
        if (effective === 'immediately') {
            s.item = body['item'];
            s.pending_item = null;
            this.emit('subscription.updated', s, null);
        } else {
            s.pending_item = body['item'];
        }
        return json(200, s);
    }

    private createPayment(body: Record<string, unknown>, key: string): ProviderHttpResponse {
        const lines = body['lines'];
        if (!Array.isArray(lines) || lines.length === 0 || !lines.every(isLine)) return refuse(400, 'lines_required');
        if (typeof body['currency_code'] !== 'string' || typeof body['expires_at'] !== 'string') return refuse(400, 'malformed_body');
        if (!lines.every((l) => exactIn(body['currency_code'], l.unit_amount))) return refuse(400, 'amount_finer_than_currency');
        const id = this.nextId('pay');
        const total = lines.reduce((sum, l) => sum + lineTotal(l.quantity, l.unit_amount), BigInt(0));
        const p: Mutable<FakePayment> = {
            object: 'payment', id, reference: key, status: 'open', currency_code: body['currency_code'],
            total: fromUnits(total), refunded_total: '0', url: `${FAKE_CHECKOUT_BASE}/${id}`, expires_at: body['expires_at'],
        };
        this.payments.set(id, p);
        return json(201, p);
    }

    private createSubscription(body: Record<string, unknown>, key: string): ProviderHttpResponse {
        const { item, interval, currency_code: currency, expires_at: expiresAt, starts_at: startsAt } = body;
        if (!isLine(item) || typeof interval !== 'string' || !/^P[1-9]\d*[DWMY]$/.test(interval)) return refuse(400, 'item_and_interval_required');
        if (typeof currency !== 'string' || typeof expiresAt !== 'string') return refuse(400, 'malformed_body');
        if (startsAt !== undefined && typeof startsAt !== 'string') return refuse(400, 'malformed_body');
        if (!exactIn(currency, item.unit_amount)) return refuse(400, 'amount_finer_than_currency');
        const id = this.nextId('sub');
        const s: Mutable<FakeSubscription> = {
            object: 'subscription', id, reference: key, status: 'pending', currency_code: currency, item, interval,
            starts_at: startsAt ?? null, current_period_end: null, cancel_at_period_end: false, pending_item: null,
            url: `${FAKE_CHECKOUT_BASE}/${id}`, expires_at: expiresAt,
        };
        this.subscriptions.set(id, s);
        return json(201, s);
    }

    private createRefund(body: Record<string, unknown>, key: string): ProviderHttpResponse {
        const { payment, amount, currency_code: currency } = body;
        const p = typeof payment === 'string' ? this.payments.get(payment) : undefined;
        if (p === undefined) return refuse(404, 'payment_not_found');
        if (typeof amount !== 'string' || !/^\d+(?:\.\d{1,4})?$/.test(amount) || toUnits(amount) === BigInt(0) || currency !== p.currency_code) return refuse(400, 'amount_required');
        if (!exactIn(currency, amount)) return refuse(400, 'amount_finer_than_currency');
        if (p.status !== 'paid' && p.status !== 'partially_refunded') return refuse(422, 'payment_not_refundable');
        const claimed = [...this.refunds.values()]
            .filter((r) => r.payment === p.id && r.status !== 'rejected')
            .reduce((sum, r) => sum + toUnits(r.amount), BigInt(0));
        if (claimed + toUnits(amount) > toUnits(p.total)) return refuse(422, 'refund_exceeds_payment');
        const r: Mutable<FakeRefund> = { object: 'refund', id: this.nextId('re'), reference: key, payment: p.id, status: 'pending', currency_code: p.currency_code, amount };
        this.refunds.set(r.id, r);
        return json(201, r);
    }

    // ── helpers ─────────────────────────────────────────────────────────────────────────────────

    private nextId(prefix: string): string {
        this.sequence += 1;
        return `${prefix}_${this.sequence}`;
    }

    private itemTotal(item: FakeLine): string {
        return fromUnits(lineTotal(item.quantity, item.unit_amount));
    }

    private liveSubscription(id: string): Mutable<FakeSubscription> {
        const s = this.subscriptions.get(id);
        if (s === undefined || (s.status !== 'active' && s.status !== 'past_due')) throw new Error(`fake provider: no live subscription \`${id}\``);
        return s;
    }

    private pendingRefund(id: string): Mutable<FakeRefund> {
        const r = this.refunds.get(id);
        if (r === undefined || r.status !== 'pending') throw new Error(`fake provider: no pending refund \`${id}\``);
        return r;
    }

    private emit(type: FakeEventType, data: FakePayment | FakeSubscription | FakeRefund, charge: string | null): WebhookDelivery {
        const created = this.options.now();
        const event: FakeEvent = { object: 'event', id: this.nextId('evt'), type, created: created.toISOString(), data: { ...data }, charge };
        this.events.set(event.id, event);
        const subject: FakeWebhookBody = data.object === 'refund'
            ? { event: event.id, object: 'payment', id: data.payment }
            : { event: event.id, object: data.object, id: data.id };
        const raw = new TextEncoder().encode(JSON.stringify(subject));
        const delivery: WebhookDelivery = {
            raw_body: raw,
            headers: {
                'content-type': 'application/json',
                [FAKE_SIGNATURE_HEADER]: signFakeWebhook(this.options.webhookSecret, Math.floor(created.getTime() / 1000), raw),
            },
        };
        this.outbox.push(delivery);
        return delivery;
    }
}
