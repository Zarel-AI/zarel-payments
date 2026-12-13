// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * A scripted MercadoPago with a known history: the endpoints the adapter uses, answered in the shapes MercadoPago's
 * documentation gives (fixtures of T1.1), in memory. Delivery 2 is what proves these shapes against
 * MercadoPago's own sandbox. Ids are deterministic, so the expected events are written by hand.
 */
import type { ProviderHttp, ProviderHttpRequest, ProviderHttpResponse } from '@zarel-ai/payment-port';

interface Item { readonly title: string; readonly quantity: number; readonly unit_price: number; readonly currency_id: string }
interface Preference { readonly id: string; readonly external_reference: string; readonly items: readonly Item[] }
interface Payment {
    readonly id: number;
    readonly external_reference: string;
    status: string;
    status_detail: string;
    readonly transaction_amount: number;
    readonly currency_id: string;
    transaction_amount_refunded: number;
    refunds: { id: number; amount: number; status: string; date_created: string; metadata: Record<string, unknown> }[];
}

const json = (status: number, body: unknown): ProviderHttpResponse => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export class MercadoPagoDouble implements ProviderHttp {
    public readonly preferences: Preference[] = [];
    public readonly payments: Payment[] = [];
    private next = 1000;

    public constructor(private readonly accessToken: string, private readonly at: string) {}

    /** The payer pays the checkout opened under `reference`: MercadoPago now holds an approved payment. */
    public pay(reference: string): number {
        const pref = this.preferences.find((p) => p.external_reference === reference);
        if (pref === undefined) throw new Error(`no preference under ${reference}`);
        const total = pref.items.reduce((s, i) => s + i.unit_price * i.quantity, 0);
        const id = (this.next += 1);
        this.payments.push({
            id, external_reference: reference, status: 'approved', status_detail: 'accredited', transaction_amount: total,
            currency_id: pref.items[0]?.currency_id ?? 'ARS', transaction_amount_refunded: 0, refunds: [],
        });
        return id;
    }

    /** Set what MercadoPago says of a payment (a rejection, an expiry). */
    public settle(id: number, status: string, detail: string): void {
        const p = this.payments.find((q) => q.id === id);
        if (p === undefined) throw new Error('no such payment');
        p.status = status;
        p.status_detail = detail;
    }

    public send(request: ProviderHttpRequest): Promise<ProviderHttpResponse> {
        return Promise.resolve(this.handle(request));
    }

    private handle(r: ProviderHttpRequest): ProviderHttpResponse {
        if (r.headers['authorization'] !== `Bearer ${this.accessToken}`) return json(401, { message: 'invalid access token', status: 401 });
        const url = new URL(r.url);
        const body = r.body === undefined ? undefined : JSON.parse(r.body) as Record<string, unknown>;
        if (r.method === 'POST' && url.pathname === '/checkout/preferences') {
            const reference = String(body?.['external_reference']);
            const id = `${this.next += 1}-pref`;
            const pref: Preference = { id, external_reference: reference, items: body?.['items'] as Item[] };
            this.preferences.push(pref);
            return json(201, { id, init_point: `https://www.mercadopago.test/checkout/v1/redirect?pref_id=${id}`, sandbox_init_point: `https://sandbox.mercadopago.test/checkout/v1/redirect?pref_id=${id}`, expiration_date_to: body?.['expiration_date_to'], external_reference: reference });
        }
        if (r.method === 'GET' && url.pathname === '/checkout/preferences/search') {
            const ref = url.searchParams.get('external_reference');
            return json(200, { elements: this.preferences.filter((p) => p.external_reference === ref).map((p) => ({ id: p.id, external_reference: p.external_reference })) });
        }
        const pref = /^\/checkout\/preferences\/([^/]+)$/.exec(url.pathname);
        if (r.method === 'GET' && pref !== null) {
            const found = this.preferences.find((p) => p.id === pref[1]);
            return found === undefined ? json(404, { message: 'preference not found', status: 404 }) : json(200, found);
        }
        if (r.method === 'GET' && url.pathname === '/v1/payments/search') {
            const ref = url.searchParams.get('external_reference');
            return json(200, { results: this.payments.filter((p) => p.external_reference === ref) });
        }
        const refund = /^\/v1\/payments\/(\d+)\/refunds$/.exec(url.pathname);
        if (r.method === 'POST' && refund !== null) {
            const p = this.payments.find((q) => String(q.id) === refund[1]);
            if (p === undefined) return json(404, { message: 'payment not found', status: 404 });
            const amount = Number(body?.['amount']);
            if (p.transaction_amount_refunded + amount > p.transaction_amount) return json(400, { message: 'amount exceeds', error: 'bad_request', status: 400 });
            const id = (this.next += 1);
            p.refunds.push({ id, amount, status: 'approved', date_created: this.at, metadata: (body?.['metadata'] ?? {}) as Record<string, unknown> });
            p.transaction_amount_refunded += amount;
            return json(201, { id, payment_id: p.id, amount, status: 'approved' });
        }
        const pay = /^\/v1\/payments\/(\d+)$/.exec(url.pathname);
        if (r.method === 'GET' && pay !== null) {
            const p = this.payments.find((q) => String(q.id) === pay[1]);
            return p === undefined ? json(404, { message: 'payment not found', status: 404 }) : json(200, {
                ...p, date_created: this.at, date_last_updated: this.at, date_approved: this.at,
                fee_details: [{ type: 'mercadopago_fee', amount: 1.5 }], transaction_details: { net_received_amount: p.transaction_amount - 1.5 },
            });
        }
        return json(404, { message: 'unknown route', status: 404 });
    }
}
