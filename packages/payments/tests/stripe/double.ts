// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * A scripted Stripe with a known history: the endpoints the adapter uses, answered in the shapes Stripe's API reference gives
 * for API version 2026-11-18.endive (https://docs.stripe.com/api), in memory. It is a script, not Stripe: driving the adapter
 * against Stripe's test mode is what proves these shapes (the maintainer's, with test keys). Ids are deterministic, so the
 * expected events are written by hand.
 */
import type { ProviderHttp, ProviderHttpRequest, ProviderHttpResponse } from '@zarel-ai/payment-port';

interface Intent { id: string; status: string; created: number; latest_charge: { created: number; balance_transaction: { fee: number; net: number; currency: string } } | null }
interface Session {
    id: string; object: 'checkout.session'; mode: string; status: string; payment_status: string; currency: string; amount_total: number;
    client_reference_id: string | null; created: number; expires_at: number; url: string; payment_intent: string | null; metadata: Record<string, string>;
}
interface Refund { id: string; object: 'refund'; amount: number; currency: string; status: string; created: number; payment_intent: string; metadata: Record<string, string>; failure_reason: string | null }

const json = (status: number, body: unknown): ProviderHttpResponse => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const error = (status: number, type: string, code: string): ProviderHttpResponse => json(status, { error: { type, code, message: 'prose that may quote a payer' } });

export class StripeDouble implements ProviderHttp {
    public readonly sessions: Session[] = [];
    public readonly intents: Intent[] = [];
    public readonly refunds: Refund[] = [];
    public readonly requests: ProviderHttpRequest[] = [];
    private readonly replays = new Map<string, { fingerprint: string; response: ProviderHttpResponse }>();
    private next = 100;

    public constructor(private readonly secretKey: string, private readonly nowSeconds: number) {}

    public sessionOf(reference: string): Session {
        const s = this.sessions.find((q) => q.client_reference_id === reference);
        if (s === undefined) throw new Error(`no session under ${reference}`);
        return s;
    }

    /** The payer pays the session opened under `reference`: its PaymentIntent succeeded, with Stripe's fee of 117 cents. */
    public pay(reference: string): string {
        const s = this.sessionOf(reference);
        const id = `pi_test_${this.next += 1}`;
        this.intents.push({ id, status: 'succeeded', created: this.nowSeconds, latest_charge: { created: this.nowSeconds, balance_transaction: { fee: 117, net: s.amount_total - 117, currency: 'usd' } } });
        s.status = 'complete';
        s.payment_status = 'paid';
        s.payment_intent = id;
        return s.id;
    }

    /** A card was declined on the page: the session stays open, and its PaymentIntent asks for another method. */
    public decline(reference: string): void {
        const s = this.sessionOf(reference);
        const id = `pi_test_${this.next += 1}`;
        this.intents.push({ id, status: 'requires_payment_method', created: this.nowSeconds, latest_charge: null });
        s.payment_intent = id;
    }

    /** A delayed method that did not settle: the session is complete and unpaid, its PaymentIntent back to asking for a method. */
    public failLater(reference: string): void {
        this.decline(reference);
        const s = this.sessionOf(reference);
        s.status = 'complete';
    }

    public expire(reference: string): void {
        this.sessionOf(reference).status = 'expired';
    }

    public send(request: ProviderHttpRequest): Promise<ProviderHttpResponse> {
        this.requests.push(request);
        return Promise.resolve(this.handle(request));
    }

    private handle(r: ProviderHttpRequest): ProviderHttpResponse {
        if (r.headers['authorization'] !== `Bearer ${this.secretKey}`) return error(401, 'invalid_request_error', 'api_key_invalid');
        if (r.headers['stripe-version'] === undefined) return error(400, 'invalid_request_error', 'version_missing');
        const url = new URL(r.url);
        const form = new URLSearchParams(r.body ?? '');
        if (r.method === 'POST') {
            const key = r.headers['idempotency-key'];
            if (key !== undefined) {
                const fingerprint = `${url.pathname}?${[...form].map(([k, v]) => `${k}=${v}`).sort().join('&')}`;
                const kept = this.replays.get(key);
                if (kept !== undefined) return kept.fingerprint === fingerprint ? kept.response : error(400, 'idempotency_error', 'idempotency_key_in_use');
                const response = this.post(url, form);
                this.replays.set(key, { fingerprint, response });
                return response;
            }
            return this.post(url, form);
        }
        return this.get(url);
    }

    private post(url: URL, form: URLSearchParams): ProviderHttpResponse {
        if (url.pathname === '/v1/checkout/sessions') {
            let total = 0;
            for (let i = 0; form.has(`line_items[${i}][quantity]`); i += 1) {
                total += Number(form.get(`line_items[${i}][quantity]`)) * Number(form.get(`line_items[${i}][price_data][unit_amount]`));
            }
            const id = `cs_test_${this.next += 1}`;
            const session: Session = {
                id, object: 'checkout.session', mode: form.get('mode') ?? '', status: 'open', payment_status: 'unpaid', currency: form.get('line_items[0][price_data][currency]') ?? 'usd',
                amount_total: total, client_reference_id: form.get('client_reference_id'), created: this.nowSeconds + this.sessions.length, expires_at: Number(form.get('expires_at')),
                url: `https://checkout.stripe.test/c/pay/${id}`, payment_intent: null, metadata: { zarel_reference: form.get('metadata[zarel_reference]') ?? '' },
            };
            this.sessions.push(session);
            return json(200, session);
        }
        if (url.pathname === '/v1/refunds') {
            const intent = form.get('payment_intent');
            const paid = this.sessions.find((s) => s.payment_intent === intent);
            if (paid === undefined) return error(404, 'invalid_request_error', 'resource_missing');
            const amount = Number(form.get('amount'));
            const given = this.refunds.filter((x) => x.payment_intent === intent && x.status === 'succeeded').reduce((a, x) => a + x.amount, 0);
            if (given + amount > paid.amount_total) return error(400, 'invalid_request_error', 'charge_already_refunded');
            const refund: Refund = {
                id: `re_test_${this.next += 1}`, object: 'refund', amount, currency: paid.currency, status: 'succeeded', created: this.nowSeconds,
                payment_intent: intent ?? '', metadata: { zarel_reference: form.get('metadata[zarel_reference]') ?? '' }, failure_reason: null,
            };
            this.refunds.push(refund);
            return json(200, refund);
        }
        return error(404, 'invalid_request_error', 'resource_missing');
    }

    private expanded(s: Session, expand: boolean): unknown {
        if (!expand || s.payment_intent === null) return s;
        return { ...s, payment_intent: this.intents.find((i) => i.id === s.payment_intent) };
    }

    private get(url: URL): ProviderHttpResponse {
        const one = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(url.pathname);
        if (one !== null) {
            const s = this.sessions.find((q) => q.id === one[1]);
            return s === undefined ? error(404, 'invalid_request_error', 'resource_missing') : json(200, this.expanded(s, url.searchParams.has('expand[]')));
        }
        if (url.pathname === '/v1/checkout/sessions') {
            const limit = Number(url.searchParams.get('limit') ?? 10);
            const intent = url.searchParams.get('payment_intent');
            let all = [...this.sessions].reverse().filter((s) => intent === null || s.payment_intent === intent);
            const after = url.searchParams.get('starting_after');
            if (after !== null) all = all.slice(all.findIndex((s) => s.id === after) + 1);
            return json(200, { object: 'list', url: url.pathname, has_more: all.length > limit, data: all.slice(0, limit) });
        }
        if (url.pathname === '/v1/refunds') {
            const intent = url.searchParams.get('payment_intent');
            const data = this.refunds.filter((x) => intent === null || x.payment_intent === intent).reverse();
            return json(200, { object: 'list', url: url.pathname, has_more: false, data });
        }
        return error(404, 'invalid_request_error', 'resource_missing');
    }
}
