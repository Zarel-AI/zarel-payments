// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * MercadoPago's adapter: the port's requests translated into MercadoPago's REST API (a Checkout Pro preference for a
 * checkout, `/v1/payments` for what was paid and refunded), and what it answers translated back into the port's
 * vocabulary. It owns no connection, credential or clock: the edge's `ProviderHttp` and the tenant's access token are
 * handed to each call (payments §3).
 */
import type {
    CheckoutOpened,
    Money,
    NormalizedPaymentEvent,
    OperationAccepted,
    PaymentAdapter,
    ProviderCall,
    ProviderHttpRequest,
    ProviderSession,
    ProviderState,
    StateQuery,
    VerifiedWebhook,
    WebhookDelivery,
    WebhookVerdict,
} from '@zarel-ai/payment-port';
import { CheckoutOpenedSchema, decimalOfUnits, MoneySchema, NormalizedPaymentEventSchema, unitsOfAmount } from '@zarel-ai/payment-port';
import { MERCADOPAGO_PAYMENT_PROVIDER, MERCADOPAGO_REPLAY_WINDOW_SECONDS } from './descriptor.js';
import { checkMercadoPagoSignature, MERCADOPAGO_REQUEST_ID_HEADER, MERCADOPAGO_SIGNATURE_HEADER } from './signature.js';

export const MERCADOPAGO_API_BASE = 'https://api.mercadopago.com';

type Answer = { readonly kind: 'ok'; readonly body: unknown } | { readonly kind: 'refused'; readonly code: string } | { readonly kind: 'unknown' };

const asObject = (v: unknown): Record<string, unknown> | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined);

/** An own field of what the provider answered (code-patterns §9: never `o[key]` on a key it chose). */
const field = (o: Record<string, unknown> | undefined, key: string): unknown =>
    o !== undefined && Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined;
const text = (o: Record<string, unknown> | undefined, key: string): string | undefined => {
    const v = field(o, key);
    return typeof v === 'string' && v !== '' ? v : undefined;
};
/** An id MercadoPago spells as a number or a string. */
const idOf = (o: Record<string, unknown> | undefined, key: string): string | undefined => {
    const v = field(o, key);
    return typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : typeof v === 'string' && v !== '' ? v : undefined;
};

/** One request: a 2xx with a JSON body is an answer; a 4xx other than 409 and 429 a refusal; anything else is unknown. */
async function call(session: ProviderSession, request: Omit<ProviderHttpRequest, 'headers'> & { readonly key?: string }): Promise<Answer> {
    const headers: Record<string, string> = { authorization: `Bearer ${session.api_key}`, accept: 'application/json' };
    if (request.body !== undefined) headers['content-type'] = 'application/json';
    if (request.key !== undefined) headers['x-idempotency-key'] = request.key;
    let response;
    try {
        response = await session.http.send({ method: request.method, url: request.url, headers, ...(request.body === undefined ? {} : { body: request.body }) });
    } catch {
        return { kind: 'unknown' };
    }
    // 408: the gateway timed out and did not say whether it took the request; 409: the provider holds something under this key
    // already; 429: it did not say either.
    if (response.status === 408 || response.status === 409 || response.status === 429) return { kind: 'unknown' };
    if (response.status >= 400 && response.status < 500) {
        let code = `http_${response.status}`;
        try {
            const body = asObject(JSON.parse(response.body));
            const named = text(body, 'error');
            // A code is a token the edge reports and the runtime stores: MercadoPago's `message` is prose that may quote a payer.
            if (named !== undefined && /^[A-Za-z0-9_.-]{1,64}$/.test(named)) code = named;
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

const exponentOf = (code: string): number | undefined => MERCADOPAGO_PAYMENT_PROVIDER.currencies.find((c) => c.code === code)?.exponent;

/** A decimal string the currency's own digits hold, as the JSON number MercadoPago takes; `undefined` for one it cannot hold. */
function wireAmount(amount: string, currency: string): number | undefined {
    const exponent = exponentOf(currency);
    const units = unitsOfAmount(amount);
    if (exponent === undefined || units === null) return undefined;
    const fraction = amount.split('.')[1] ?? '';
    return fraction.length > exponent ? undefined : Number(amount);
}

/** An amount MercadoPago answered as a JSON number, as the port's money; `undefined` for anything that is not one. */
function moneyOf(value: unknown, currency: unknown): Money | undefined {
    if (typeof value !== 'number') return undefined;
    const units = unitsOfAmount(value);
    const parsed = units === null ? undefined : MoneySchema.safeParse({ amount: decimalOfUnits(units), currency_code: currency });
    return parsed?.success === true ? parsed.data : undefined;
}

const key = (k: string): boolean => /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(k);

const opened = (request: { readonly expires_at: string }, testCredential: boolean) => (body: unknown): CheckoutOpened | undefined => {
    const o = asObject(body);
    const id = idOf(o, 'id');
    const url = text(o, testCredential ? 'sandbox_init_point' : 'init_point');
    if (id === undefined || url === undefined) return undefined;
    const answered = isoOf(field(o, 'expiration_date_to'));
    const page = CheckoutOpenedSchema.safeParse({ provider_ref: id, checkout_url: url, expires_at: answered ?? request.expires_at });
    return page.success ? page.data : undefined;
};

type PaymentStatus = Extract<ProviderState, { kind: 'payment' }>['status'];

/** What MercadoPago says a payment is, in the port's states; `undefined` for a status the port has no state for. */
function paymentStatus(o: Record<string, unknown>, amount: Money): PaymentStatus | undefined {
    const status = text(o, 'status');
    const detail = text(o, 'status_detail');
    switch (status) {
    case 'approved': case 'authorized': {
        if (status === 'authorized') return 'open';
        const given = field(o, 'transaction_amount_refunded');
        const refunded = given === undefined || given === null ? 0n : typeof given === 'number' ? unitsOfAmount(given) : null;
        if (refunded === null) return undefined;
        const total = unitsOfAmount(amount.amount) ?? 0n;
        return refunded === 0n ? 'succeeded' : refunded >= total ? 'refunded' : 'partially_refunded';
    }
    case 'pending': case 'in_process': case 'in_mediation': return 'open';
    case 'rejected': return 'failed';
    case 'cancelled': return detail === 'expired' ? 'expired' : 'failed';
    case 'refunded': return 'refunded';
    default: return undefined;
    }
}

const validReference = (o: Record<string, unknown>): string | undefined => {
    const r = text(o, 'external_reference');
    return r !== undefined && key(r) ? r : undefined;
};

function paymentState(body: unknown): ProviderState | undefined {
    const o = asObject(body);
    const id = idOf(o, 'id');
    if (o === undefined || id === undefined) return undefined;
    const amount = moneyOf(field(o, 'transaction_amount'), field(o, 'currency_id'));
    const status = amount === undefined ? undefined : paymentStatus(o, amount);
    if (amount === undefined || status === undefined) return undefined;
    const reference = validReference(o);
    return { kind: 'payment', provider_ref: id, status, amount, ...(reference === undefined ? {} : { reference }) };
}

/** A checkout nobody has paid yet: the preference, its reference and the sum of its items. */
function preferenceState(body: unknown): ProviderState | undefined {
    const o = asObject(body);
    const id = idOf(o, 'id');
    const items = field(o, 'items');
    if (o === undefined || id === undefined || !Array.isArray(items) || items.length === 0) return undefined;
    let total = 0n;
    let currency: unknown;
    for (const item of items) {
        const i = asObject(item);
        const price = typeof field(i, 'unit_price') === 'number' ? unitsOfAmount(field(i, 'unit_price') as number) : null;
        const quantity = field(i, 'quantity');
        if (price === null || typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1) return undefined;
        total += price * BigInt(quantity);
        currency = field(i, 'currency_id');
    }
    const amount = MoneySchema.safeParse({ amount: decimalOfUnits(total), currency_code: currency });
    const reference = validReference(o);
    return amount.success ? { kind: 'payment', provider_ref: id, status: 'open', amount: amount.data, ...(reference === undefined ? {} : { reference }) } : undefined;
}

const isoOf = (v: unknown): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : new Date(t).toISOString();
};

/** The events a payment, as MercadoPago answers it now, is: its charge's outcome, and each refund of it that went through. */
function eventsOf(body: unknown, eventId: string): readonly NormalizedPaymentEvent[] | undefined {
    const o = asObject(body);
    // A dispute or a chargeback is a word the port has no event for: nothing to report, and nothing to retry.
    if (text(o, 'status') === 'charged_back' || text(o, 'status') === 'in_mediation') return [];
    const state = paymentState(body);
    if (state === undefined || state.kind !== 'payment' || o === undefined) return undefined;
    const at = isoOf(field(o, 'date_last_updated')) ?? isoOf(field(o, 'date_approved')) ?? isoOf(field(o, 'date_created'));
    if (at === undefined) return undefined;
    const events: unknown[] = [];
    const charge = { occurred_at: at, provider_ref: state.provider_ref, ...(state.reference === undefined ? {} : { reference: state.reference }) };
    if (state.status === 'succeeded' || state.status === 'partially_refunded' || state.status === 'refunded') {
        const details = asObject(field(o, 'transaction_details'));
        const net = moneyOf(field(details, 'net_received_amount'), field(o, 'currency_id'));
        const fees = field(o, 'fee_details');
        let feeUnits = 0n;
        let fee: Money | undefined;
        if (Array.isArray(fees) && fees.length > 0) {
            const parts = fees.map((f) => asObject(f)).map((f) => (typeof field(f, 'amount') === 'number' ? unitsOfAmount(field(f, 'amount') as number) : null));
            if (!parts.includes(null)) { feeUnits = parts.reduce<bigint>((a, b) => a + (b ?? 0n), 0n); fee = MoneySchema.parse({ amount: decimalOfUnits(feeUnits), currency_code: state.amount.currency_code }); }
        }
        events.push({ event_id: eventId, type: 'payment.succeeded', ...charge, amount: state.amount, ...(fee === undefined ? {} : { fee }), ...(net === undefined ? {} : { net }) });
    } else if (state.status === 'failed') {
        events.push({ event_id: eventId, type: 'payment.failed', ...charge });
    } else if (state.status === 'expired') {
        events.push({ event_id: eventId, type: 'payment.expired', ...charge });
    }
    const refunds = field(o, 'refunds');
    for (const r of Array.isArray(refunds) ? refunds : []) {
        const refund = asObject(r);
        if (text(refund, 'status') !== 'approved') continue;
        // A refund no directive of ours asked (made on MercadoPago's own dashboard) carries none of our references, and an
        // event naming no directive fails its whole delivery, so it is not reported: it is no word to the runtime.
        const reference = text(asObject(field(refund, 'metadata')), 'zarel_reference');
        if (reference === undefined || !key(reference)) continue;
        const id = idOf(refund, 'id');
        const amount = moneyOf(field(refund, 'amount'), field(o, 'currency_id'));
        if (id === undefined || amount === undefined) return undefined;
        events.push({ event_id: `${eventId}:refund:${id}`, type: 'refund.succeeded', occurred_at: isoOf(field(refund, 'date_created')) ?? at, provider_ref: id, amount, reference });
    }
    const parsed = events.map((e) => NormalizedPaymentEventSchema.safeParse(e));
    return parsed.every((p) => p.success) ? parsed.flatMap((p) => (p.success ? [p.data] : [])) : undefined;
}

const NUMERIC = /^\d+$/;

/** A reference lookup: the payments carrying it, else the checkout (preference) created under it. */
async function byReference(session: ProviderSession, reference: string): Promise<ProviderCall<ProviderState>> {
    const q = encodeURIComponent(reference);
    const paid = await call(session, { method: 'GET', url: `${MERCADOPAGO_API_BASE}/v1/payments/search?external_reference=${q}&sort=date_created&criteria=desc` });
    // A refusal of a LOOKUP is no word that nothing is held (the reconciler reads `not_found` as that), so only a 2xx with no result is.
    if (paid.kind !== 'ok') return { status: 'unknown' };
    const results = field(asObject(paid.body), 'results');
    if (!Array.isArray(results)) return { status: 'unknown' };
    const first: unknown = results[0] as unknown;
    if (first !== undefined) return settle({ kind: 'ok', body: first }, paymentState);
    const found = await call(session, { method: 'GET', url: `${MERCADOPAGO_API_BASE}/checkout/preferences/search?external_reference=${q}` });
    if (found.kind !== 'ok') return { status: 'unknown' };
    const elements = field(asObject(found.body), 'elements');
    const id = Array.isArray(elements) ? idOf(asObject(elements[0]), 'id') : undefined;
    if (id === undefined) return Array.isArray(elements) ? { status: 'refused', code: 'not_found' } : { status: 'unknown' };
    return settle(await call(session, { method: 'GET', url: `${MERCADOPAGO_API_BASE}/checkout/preferences/${encodeURIComponent(id)}` }), preferenceState);
}

const unsupported = (): Promise<ProviderCall<never>> => Promise.resolve({ status: 'refused', code: 'unsupported_mode' });

function parseNotification(raw: Uint8Array): { readonly dataId: string } | undefined {
    try {
        const o = asObject(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)));
        const action = text(o, 'action');
        const dataId = idOf(asObject(field(o, 'data')), 'id');
        return text(o, 'type') === 'payment' && action !== undefined && action.startsWith('payment.') && dataId !== undefined && NUMERIC.test(dataId) ? { dataId } : undefined;
    } catch {
        return undefined;
    }
}

export function createMercadoPagoAdapter(): PaymentAdapter {
    const adapter: PaymentAdapter = {
        descriptor: MERCADOPAGO_PAYMENT_PROVIDER,

        async createCheckout(session, r) {
            const items = r.lines.map((l) => ({ title: l.description, quantity: l.quantity, unit_price: wireAmount(l.unit_amount, r.currency_code), currency_id: r.currency_code }));
            if (items.some((i) => i.unit_price === undefined)) return { status: 'refused', code: 'amount_precision' };
            const body = {
                items, external_reference: r.idempotency_key,
                back_urls: { success: r.return_url, failure: r.return_url, pending: r.return_url },
                expires: true, expiration_date_to: r.expires_at,
                ...(r.payer.email === undefined ? {} : { payer: { email: r.payer.email } }),
            };
            return settle(await call(session, { method: 'POST', url: `${MERCADOPAGO_API_BASE}/checkout/preferences`, key: r.idempotency_key, body: JSON.stringify(body) }),
                opened(r, session.api_key.startsWith('TEST-')));
        },

        createSubscription: () => unsupported(),
        changeSubscription: () => unsupported(),
        cancelSubscription: () => unsupported(),

        async refund(session, r) {
            const amount = wireAmount(r.amount.amount, r.amount.currency_code);
            if (amount === undefined) return { status: 'refused', code: 'amount_precision' };
            const accepted = (body: unknown): OperationAccepted | undefined => {
                const id = idOf(asObject(body), 'id');
                return id === undefined ? undefined : { provider_ref: id };
            };
            return settle(await call(session, {
                method: 'POST', url: `${MERCADOPAGO_API_BASE}/v1/payments/${encodeURIComponent(r.payment)}/refunds`, key: r.idempotency_key,
                body: JSON.stringify({ amount, metadata: { zarel_reference: r.idempotency_key } }),
            }), accepted);
        },

        async queryState(session, q: StateQuery) {
            if (q.kind === 'subscription') return { status: 'refused', code: 'unsupported_mode' };
            if (q.by === 'reference') return await byReference(session, q.reference);
            if (NUMERIC.test(q.provider_ref)) return settle(await call(session, { method: 'GET', url: `${MERCADOPAGO_API_BASE}/v1/payments/${q.provider_ref}` }), paymentState);
            return settle(await call(session, { method: 'GET', url: `${MERCADOPAGO_API_BASE}/checkout/preferences/${encodeURIComponent(q.provider_ref)}` }), preferenceState);
        },

        verifyWebhook(delivery: WebhookDelivery, webhookSecret: string, now: Date): WebhookVerdict {
            const header = delivery.headers[MERCADOPAGO_SIGNATURE_HEADER];
            const requestId = delivery.headers[MERCADOPAGO_REQUEST_ID_HEADER];
            if (header === undefined || requestId === undefined) return { verified: false, refusal: 'missing_signature' };
            const body = parseNotification(delivery.raw_body);
            if (body === undefined) return { verified: false, refusal: 'malformed' };
            const { check, seconds } = checkMercadoPagoSignature(header, webhookSecret, body.dataId, requestId);
            if (check !== 'ok') return { verified: false, refusal: check };
            if (Math.abs(now.getTime() / 1000 - (seconds ?? 0)) > MERCADOPAGO_REPLAY_WINDOW_SECONDS) return { verified: false, refusal: 'replayed' };
            return { verified: true, event_id: requestId, subject: { by: 'provider_ref', kind: 'payment', provider_ref: body.dataId } };
        },

        async normalizeWebhook(session: ProviderSession, webhook: VerifiedWebhook) {
            if (webhook.subject.by !== 'provider_ref') return { status: 'refused' as const, code: 'unsupported_subject' };
            return settle(await call(session, { method: 'GET', url: `${MERCADOPAGO_API_BASE}/v1/payments/${encodeURIComponent(webhook.subject.provider_ref)}` }), (b) => eventsOf(b, webhook.event_id));
        },
    };
    return adapter;
}
