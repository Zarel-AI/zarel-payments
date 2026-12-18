// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * Stripe's adapter: the port's requests translated into Stripe's REST API — a hosted Checkout Session (`mode=payment`) for a
 * checkout, `/v1/refunds` for a refund, and the Session with its PaymentIntent and refunds for what a payment is — and what it
 * answers translated back into the port's vocabulary. It owns no connection, credential or clock: the edge's `ProviderHttp`
 * and the tenant's secret key are handed to each call (payments §3).
 *
 * Every request names `Stripe-Version`, so a change of Stripe's default version never changes what is sent or read. Bodies are
 * form-encoded and amounts are integers of the currency's minor unit (https://docs.stripe.com/api).
 *
 * What was read of Stripe's documentation, and where:
 * - Checkout Session: https://docs.stripe.com/api/checkout/sessions/create — `expires_at` is "anywhere from 30 minutes to 24 hours after
 *   Checkout Session creation", `client_reference_id` holds up to 200 characters, `line_items` up to 100 in `payment` mode.
 * - Managed Payments: https://docs.stripe.com/payments/managed-payments — Stripe as merchant of record, on by default on new accounts;
 *   the Session's `managed_payments[enabled]` states it per request. Without it, on an account where it is on, Stripe's test mode
 *   refused the Session (driven 2026-12-17) with `invalid_request_error`: "Invalid line_items[0]: the product tax code is
 *   missing … Product tax code is required for Managed Payments, which is enabled by default on your account". The tenant is the
 *   merchant, so the adapter sends `false`.
 * - A Session cannot be listed by `client_reference_id` (https://docs.stripe.com/api/checkout/sessions/list: only `created`,
 *   `customer`, `payment_intent`, `payment_link`, `status`, `subscription`), so a lookup by the directive's key scans the newest
 *   sessions, bounded (`REFERENCE_SCAN_PAGES`): a page limit reached with more behind it answers `unknown`, never "not found".
 * - A declined card does NOT end a Session: it stays `open` and the payer may try another card, so the port's `payment.failed` is
 *   reported only for a payment whose attempt Stripe closed (a delayed method's `checkout.session.async_payment_failed`: the Session
 *   `complete`, `payment_status=unpaid`, its PaymentIntent back at `requires_payment_method` or `canceled`). A declined card on a
 *   Session nobody retries ends as `payment.expired` when the Session does.
 * - Refund: https://docs.stripe.com/api/refunds/create and /object — `status` is `pending`, `requires_action`, `succeeded`, `failed`
 *   or `canceled`; refunding more than is left on the charge is an error.
 * - Errors: https://docs.stripe.com/api/errors — a 4xx other than 409 and 429 says the request was not carried out; 409, 424, 429
 *   and 5xx do not say.
 * - Idempotency: https://docs.stripe.com/api/idempotent_requests — `Idempotency-Key` on a POST, kept 24 hours, the first answer replayed.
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
import { STRIPE_PAYMENT_PROVIDER, STRIPE_REPLAY_WINDOW_SECONDS } from './descriptor.js';
import { checkStripeSignature, STRIPE_SIGNATURE_HEADER } from './signature.js';

export const STRIPE_API_BASE = 'https://api.stripe.com';
/** The API version every request is made under (https://docs.stripe.com/api/versioning). */
export const STRIPE_API_VERSION = '2026-11-18.endive';

/** How many pages of 100 sessions a lookup by the directive's key reads before it answers `unknown`. */
const REFERENCE_SCAN_PAGES = 5;

type Answer = { readonly kind: 'ok'; readonly body: unknown } | { readonly kind: 'refused'; readonly code: string } | { readonly kind: 'unknown' };

const asObject = (v: unknown): Record<string, unknown> | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined);

/** An own field of what the provider answered (code-patterns §9: never `o[key]` on a key it chose). */
const field = (o: Record<string, unknown> | undefined, key: string): unknown =>
    o !== undefined && Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined;
const text = (o: Record<string, unknown> | undefined, key: string): string | undefined => {
    const v = field(o, key);
    return typeof v === 'string' && v !== '' ? v : undefined;
};

/** The id of an object Stripe answers either as an id or expanded into the object. */
const idOfRef = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : text(asObject(v), 'id'));

const KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;
const SESSION_ID = /^cs_[A-Za-z0-9_]{1,250}$/;
const INTENT_ID = /^pi_[A-Za-z0-9_]{1,250}$/;
const EVENT_ID = /^evt_[A-Za-z0-9_]{1,250}$/;

type Method = ProviderHttpRequest['method'];
interface Call {
    readonly method: Method;
    readonly path: string;
    readonly query?: readonly (readonly [string, string])[];
    readonly form?: readonly (readonly [string, string])[];
    readonly key?: string;
}

const encode = (pairs: readonly (readonly [string, string])[]): string => pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

/** One request: a 2xx with a JSON body is an answer; a 4xx other than 409 and 429 a refusal; anything else is unknown. */
async function call(session: ProviderSession, request: Call): Promise<Answer> {
    const headers: Record<string, string> = { authorization: `Bearer ${session.api_key}`, accept: 'application/json', 'stripe-version': STRIPE_API_VERSION };
    if (request.form !== undefined) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (request.key !== undefined) headers['idempotency-key'] = request.key;
    const url = `${STRIPE_API_BASE}${request.path}${request.query === undefined ? '' : `?${encode(request.query)}`}`;
    let response;
    try {
        response = await session.http.send({ method: request.method, url, headers, ...(request.form === undefined ? {} : { body: encode(request.form) }) });
    } catch {
        return { kind: 'unknown' };
    }
    // 408 and 429 did not say; 409 is a request that conflicts with another in flight under the same key, and 424 a failed dependency.
    if (response.status === 408 || response.status === 409 || response.status === 424 || response.status === 429) return { kind: 'unknown' };
    if (response.status >= 400 && response.status < 500) {
        let code = `http_${response.status}`;
        try {
            const error = asObject(field(asObject(JSON.parse(response.body)), 'error'));
            // A code is a token the edge reports and the runtime stores: Stripe's `message` is prose that may quote a payer.
            const named = text(error, 'code') ?? text(error, 'type');
            if (named !== undefined && TOKEN.test(named)) code = named;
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

const exponentOf = (code: string): number | undefined => STRIPE_PAYMENT_PROVIDER.currencies.find((c) => c.code === code)?.exponent;

/** A decimal string as integer minor units of `currency`; `undefined` for a currency not declared or digits it cannot hold. */
function minorUnits(amount: string, currency: string): string | undefined {
    const exponent = exponentOf(currency);
    const units = unitsOfAmount(amount);
    if (exponent === undefined || units === null) return undefined;
    const step = 10n ** BigInt(4 - exponent);
    return units % step === 0n ? String(units / step) : undefined;
}

/** Integer minor units Stripe answered, as the port's money; `undefined` for anything that is not an amount of a declared currency. */
function moneyOf(minor: unknown, currency: unknown): Money | undefined {
    if (typeof minor !== 'number' || !Number.isSafeInteger(minor) || minor < 0 || typeof currency !== 'string') return undefined;
    const code = currency.toUpperCase();
    const exponent = exponentOf(code);
    if (exponent === undefined) return undefined;
    const parsed = MoneySchema.safeParse({ amount: decimalOfUnits(BigInt(minor) * 10n ** BigInt(4 - exponent)), currency_code: code });
    return parsed.success ? parsed.data : undefined;
}

const isoOfSeconds = (v: unknown): string | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? new Date(v * 1000).toISOString() : undefined);

const opened = (body: unknown): CheckoutOpened | undefined => {
    const o = asObject(body);
    const id = text(o, 'id');
    const url = text(o, 'url');
    const expires = isoOfSeconds(field(o, 'expires_at'));
    if (id === undefined || !SESSION_ID.test(id) || url === undefined || expires === undefined) return undefined;
    const page = CheckoutOpenedSchema.safeParse({ provider_ref: id, checkout_url: url, expires_at: expires });
    return page.success ? page.data : undefined;
};

/** What a payment is, as Stripe holds it: the Session expanded to its PaymentIntent, and the PaymentIntent's refunds. */
interface Snapshot {
    readonly session: Record<string, unknown>;
    readonly refunds: readonly Record<string, unknown>[];
}

type PaymentStatus = Extract<ProviderState, { kind: 'payment' }>['status'];

const SESSION_EXPAND: readonly (readonly [string, string])[] = [['expand[]', 'payment_intent.latest_charge.balance_transaction']];

const intentOf = (s: Record<string, unknown>): Record<string, unknown> | undefined => asObject(field(s, 'payment_intent'));

const refundedUnits = (refunds: readonly Record<string, unknown>[], currency: string): bigint | undefined => {
    let sum = 0n;
    for (const r of refunds) {
        if (text(r, 'status') !== 'succeeded') continue;
        const amount = moneyOf(field(r, 'amount'), field(r, 'currency') ?? currency);
        const units = amount === undefined ? null : unitsOfAmount(amount.amount);
        if (units === null) return undefined;
        sum += units;
    }
    return sum;
};

/** What Stripe says a payment is, in the port's states; `undefined` for a status the port has no state for. */
function paymentStatus(s: Snapshot, amount: Money): PaymentStatus | undefined {
    switch (text(s.session, 'status')) {
    case 'expired': return 'expired';
    case 'open': return 'open';
    case 'complete': {
        const paid = text(s.session, 'payment_status');
        if (paid === 'unpaid') {
            // A delayed method that did not settle: the attempt is over only once the PaymentIntent is back to asking for a method or canceled.
            const status = text(intentOf(s.session), 'status');
            return status === 'requires_payment_method' || status === 'canceled' ? 'failed' : 'open';
        }
        if (paid !== 'paid') return undefined;
        const refunded = refundedUnits(s.refunds, amount.currency_code);
        const total = unitsOfAmount(amount.amount) ?? 0n;
        if (refunded === undefined) return undefined;
        return refunded === 0n ? 'succeeded' : refunded >= total ? 'refunded' : 'partially_refunded';
    }
    default: return undefined;
    }
}

/** The directive's key a Session or refund carries (the Session's `client_reference_id` or `metadata.zarel_reference`); another integration's carries neither. */
const referenceOf = (o: Record<string, unknown>): string | undefined => {
    for (const r of [text(o, 'client_reference_id'), text(asObject(field(o, 'metadata')), 'zarel_reference')]) {
        if (r !== undefined && KEY.test(r)) return r;
    }
    return undefined;
};

function paymentState(s: Snapshot): ProviderState | undefined {
    const id = text(s.session, 'id');
    const amount = moneyOf(field(s.session, 'amount_total'), field(s.session, 'currency'));
    if (id === undefined || amount === undefined) return undefined;
    const status = paymentStatus(s, amount);
    if (status === undefined) return undefined;
    const reference = referenceOf(s.session);
    return { kind: 'payment', provider_ref: id, status, amount, ...(reference === undefined ? {} : { reference }) };
}

/** The events a payment, as Stripe holds it now, is: its charge's outcome, and each refund of it that ended. */
function eventsOf(s: Snapshot, eventId: string, only: 'payment_and_refunds' | 'refunds'): readonly NormalizedPaymentEvent[] | undefined {
    const state = paymentState(s);
    if (state === undefined || state.kind !== 'payment') return undefined;
    const intent = intentOf(s.session);
    const charge = asObject(field(intent, 'latest_charge'));
    const at = isoOfSeconds(field(charge, 'created')) ?? isoOfSeconds(field(intent, 'created')) ?? isoOfSeconds(field(s.session, 'created'));
    if (at === undefined) return undefined;
    const base = { occurred_at: at, provider_ref: state.provider_ref, reference: state.reference };
    const events: unknown[] = [];
    // A refund's delivery is about the refund: the charge's own outcome was reported by its own events, and said again it would reach the runtime under a new id.
    if (only === 'refunds') {
        // no charge event
    } else if (state.status === 'succeeded' || state.status === 'partially_refunded' || state.status === 'refunded') {
        const bt = asObject(field(charge, 'balance_transaction'));
        const fee = moneyOf(field(bt, 'fee'), field(bt, 'currency'));
        const net = moneyOf(field(bt, 'net'), field(bt, 'currency'));
        events.push({ event_id: eventId, type: 'payment.succeeded', ...base, amount: state.amount, ...(fee === undefined ? {} : { fee }), ...(net === undefined ? {} : { net }) });
    } else if (state.status === 'failed') {
        events.push({ event_id: eventId, type: 'payment.failed', ...base });
    } else if (state.status === 'expired') {
        events.push({ event_id: eventId, type: 'payment.expired', ...base, occurred_at: isoOfSeconds(field(s.session, 'expires_at')) ?? at });
    }
    for (const refund of s.refunds) {
        const status = text(refund, 'status');
        if (status !== 'succeeded' && status !== 'failed' && status !== 'canceled') continue;
        // A refund no directive of ours asked (made on Stripe's dashboard) carries none of our keys: it is no word to the runtime.
        const reference = referenceOf(refund);
        if (reference === undefined) continue;
        const id = text(refund, 'id');
        const amount = moneyOf(field(refund, 'amount'), field(refund, 'currency'));
        if (id === undefined || amount === undefined) return undefined;
        events.push({
            event_id: `${eventId}:refund:${id}`, type: status === 'succeeded' ? 'refund.succeeded' : 'refund.failed',
            occurred_at: isoOfSeconds(field(refund, 'created')) ?? at, provider_ref: id, amount, reference,
        });
    }
    const parsed = events.map((e) => NormalizedPaymentEventSchema.safeParse(e));
    return parsed.every((p) => p.success) ? parsed.flatMap((p) => (p.success ? [p.data] : [])) : undefined;
}

type Loaded = { readonly kind: 'ok'; readonly snapshot: Snapshot } | { readonly kind: 'none' } | { readonly kind: 'refused'; readonly code: string } | { readonly kind: 'unknown' };

const failed = (a: Answer): Loaded | undefined => (a.kind === 'refused' ? a : a.kind === 'unknown' ? a : undefined);

/** The Session `id` (or the one of a PaymentIntent), expanded, with the refunds of its PaymentIntent. */
async function load(session: ProviderSession, ref: string): Promise<Loaded> {
    let sessionBody: Record<string, unknown> | undefined;
    if (SESSION_ID.test(ref)) {
        const answer = await call(session, { method: 'GET', path: `/v1/checkout/sessions/${encodeURIComponent(ref)}`, query: SESSION_EXPAND });
        const bad = failed(answer);
        if (bad !== undefined) return bad;
        sessionBody = answer.kind === 'ok' ? asObject(answer.body) : undefined;
    } else if (INTENT_ID.test(ref)) {
        const listed = await call(session, { method: 'GET', path: '/v1/checkout/sessions', query: [['payment_intent', ref], ['limit', '1']] });
        const bad = failed(listed);
        if (bad !== undefined) return bad;
        const data = listed.kind === 'ok' ? field(asObject(listed.body), 'data') : undefined;
        if (!Array.isArray(data)) return { kind: 'unknown' };
        const id = text(asObject(data[0]), 'id');
        if (id === undefined) return { kind: 'none' };
        return await load(session, id);
    } else {
        return { kind: 'refused', code: 'unsupported_reference' };
    }
    if (sessionBody === undefined) return { kind: 'unknown' };
    // A Session no directive of ours opened (another integration's, on the same account) carries none of our keys: whatever its mode
    // or currency it is no word to the runtime, and decided before any of them is read, so that an event naming no directive, or a
    // mode and a currency we do not take, never fails a delivery Stripe then retries for days.
    if (referenceOf(sessionBody) === undefined) return { kind: 'none' };
    if (text(sessionBody, 'mode') !== 'payment') return { kind: 'unknown' };
    const intent = idOfRef(field(sessionBody, 'payment_intent'));
    let refunds: Record<string, unknown>[] = [];
    if (intent !== undefined) {
        const answer = await call(session, { method: 'GET', path: '/v1/refunds', query: [['payment_intent', intent], ['limit', '100']] });
        const bad = failed(answer);
        if (bad !== undefined) return bad;
        const list = answer.kind === 'ok' ? asObject(answer.body) : undefined;
        const data = field(list, 'data');
        // More than a page of refunds of one payment is not read whole: the sum would be wrong.
        if (!Array.isArray(data) || field(list, 'has_more') === true) return { kind: 'unknown' };
        refunds = data.flatMap((r) => { const o = asObject(r); return o === undefined ? [] : [o]; });
    }
    return { kind: 'ok', snapshot: { session: sessionBody, refunds } };
}

function settleLoaded<T>(loaded: Loaded, read: (s: Snapshot) => T | undefined, none: () => ProviderCall<T>): ProviderCall<T> {
    if (loaded.kind === 'none') return none();
    if (loaded.kind === 'refused') return { status: 'refused', code: loaded.code };
    if (loaded.kind === 'unknown') return { status: 'unknown' };
    const value = read(loaded.snapshot);
    return value === undefined ? { status: 'unknown' } : { status: 'accepted', value };
}

/** A lookup by the directive's key: the newest sessions, until one carries it. */
async function byReference(session: ProviderSession, reference: string): Promise<ProviderCall<ProviderState>> {
    let after: string | undefined;
    for (let page = 0; page < REFERENCE_SCAN_PAGES; page += 1) {
        const answer = await call(session, { method: 'GET', path: '/v1/checkout/sessions', query: [['limit', '100'], ...(after === undefined ? [] : [['starting_after', after] as const])] });
        // A refusal of a LOOKUP is no word that nothing is held (the reconciler reads `not_found` as that), so only a complete scan with no match is.
        if (answer.kind !== 'ok') return { status: 'unknown' };
        const list = asObject(answer.body);
        const data = field(list, 'data');
        if (!Array.isArray(data)) return { status: 'unknown' };
        const found = data.map((d) => asObject(d)).find((d) => d !== undefined && referenceOf(d) === reference);
        const id = text(found, 'id');
        if (id !== undefined) return settleLoaded(await load(session, id), paymentState, () => ({ status: 'refused', code: 'not_found' }));
        const last = text(asObject(data[data.length - 1]), 'id');
        if (field(list, 'has_more') !== true || last === undefined) return { status: 'refused', code: 'not_found' };
        after = last;
    }
    return { status: 'unknown' };
}

const unsupported = (): Promise<ProviderCall<never>> => Promise.resolve({ status: 'refused', code: 'unsupported_mode' });

/** The events whose body names a Session or, for a refund's, the PaymentIntent it is of (https://docs.stripe.com/api/events/types). */
const SESSION_EVENTS: ReadonlySet<string> = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'checkout.session.expired']);
const REFUND_EVENTS: ReadonlySet<string> = new Set(['refund.created', 'refund.updated', 'refund.failed', 'charge.refund.updated']);

function parseEvent(raw: Uint8Array): { readonly id: string; readonly ref: string } | undefined {
    try {
        const event = asObject(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)));
        const id = text(event, 'id');
        const type = text(event, 'type');
        const object = asObject(field(asObject(field(event, 'data')), 'object'));
        if (id === undefined || !EVENT_ID.test(id) || type === undefined) return undefined;
        const ref = SESSION_EVENTS.has(type) ? text(object, 'id') : REFUND_EVENTS.has(type) ? text(object, 'payment_intent') : undefined;
        const fits = ref !== undefined && (SESSION_EVENTS.has(type) ? SESSION_ID.test(ref) : INTENT_ID.test(ref));
        return fits ? { id, ref } : undefined;
    } catch {
        return undefined;
    }
}

export function createStripeAdapter(): PaymentAdapter {
    const adapter: PaymentAdapter = {
        descriptor: STRIPE_PAYMENT_PROVIDER,

        async createCheckout(session, r) {
            const form: (readonly [string, string])[] = [
                ['mode', 'payment'], ['success_url', r.return_url], ['cancel_url', r.return_url],
                ['client_reference_id', r.idempotency_key], ['expires_at', String(Math.floor(Date.parse(r.expires_at) / 1000))],
                ['metadata[zarel_reference]', r.idempotency_key], ['payment_intent_data[metadata][zarel_reference]', r.idempotency_key],
                // The tenant is the merchant, never Stripe: Managed Payments (Stripe as merchant of record, on by default on new
                // accounts) is turned off by the request, so a checkout never depends on how the merchant's account is configured.
                ['managed_payments[enabled]', 'false'],
            ];
            if (r.payer.email !== undefined) form.push(['customer_email', r.payer.email]);
            for (const [i, l] of r.lines.entries()) {
                const unit = minorUnits(l.unit_amount, r.currency_code);
                if (unit === undefined) return { status: 'refused', code: 'amount_precision' };
                form.push(
                    [`line_items[${i}][quantity]`, String(l.quantity)],
                    [`line_items[${i}][price_data][currency]`, r.currency_code.toLowerCase()],
                    [`line_items[${i}][price_data][unit_amount]`, unit],
                    [`line_items[${i}][price_data][product_data][name]`, l.description],
                );
            }
            return settle(await call(session, { method: 'POST', path: '/v1/checkout/sessions', form, key: r.idempotency_key }), opened);
        },

        createSubscription: () => unsupported(),
        changeSubscription: () => unsupported(),
        cancelSubscription: () => unsupported(),

        async refund(session, r) {
            const amount = minorUnits(r.amount.amount, r.amount.currency_code);
            if (amount === undefined) return { status: 'refused', code: 'amount_precision' };
            // The port names the payment by the Session's id; Stripe refunds its PaymentIntent.
            const loaded = await load(session, r.payment);
            if (loaded.kind === 'none') return { status: 'refused', code: 'not_found' };
            if (loaded.kind !== 'ok') return loaded.kind === 'refused' ? { status: 'refused', code: loaded.code } : { status: 'unknown' };
            const paidSession = loaded.snapshot.session;
            const intent = idOfRef(field(paidSession, 'payment_intent'));
            if (intent === undefined || text(paidSession, 'payment_status') !== 'paid') return { status: 'refused', code: 'payment_not_paid' };
            const accepted = (body: unknown): OperationAccepted | { readonly refused: string } | undefined => {
                const o = asObject(body);
                const id = text(o, 'id');
                if (id === undefined) return undefined;
                const status = text(o, 'status');
                if (status === 'failed' || status === 'canceled') return { refused: TOKEN.test(text(o, 'failure_reason') ?? '') ? text(o, 'failure_reason') ?? 'refund_failed' : 'refund_failed' };
                return { provider_ref: id };
            };
            const call1 = settle(await call(session, {
                method: 'POST', path: '/v1/refunds', key: r.idempotency_key,
                form: [['payment_intent', intent], ['amount', amount], ['metadata[zarel_reference]', r.idempotency_key]],
            }), accepted);
            if (call1.status !== 'accepted') return call1;
            return 'refused' in call1.value ? { status: 'refused', code: call1.value.refused } : { status: 'accepted', value: call1.value };
        },

        async queryState(session, q: StateQuery) {
            if (q.kind === 'subscription') return { status: 'refused', code: 'unsupported_mode' };
            if (q.by === 'reference') return await byReference(session, q.reference);
            return settleLoaded(await load(session, q.provider_ref), paymentState, () => ({ status: 'refused', code: 'not_found' }));
        },

        verifyWebhook(delivery: WebhookDelivery, webhookSecret: string, now: Date): WebhookVerdict {
            const header = delivery.headers[STRIPE_SIGNATURE_HEADER];
            if (header === undefined) return { verified: false, refusal: 'missing_signature' };
            const { check, seconds } = checkStripeSignature(header, webhookSecret, delivery.raw_body);
            if (check !== 'ok') return { verified: false, refusal: check };
            if (Math.abs(now.getTime() / 1000 - (seconds ?? 0)) > STRIPE_REPLAY_WINDOW_SECONDS) return { verified: false, refusal: 'replayed' };
            const event = parseEvent(delivery.raw_body);
            if (event === undefined) return { verified: false, refusal: 'malformed' };
            return { verified: true, event_id: event.id, subject: { by: 'provider_ref', kind: 'payment', provider_ref: event.ref } };
        },

        async normalizeWebhook(session: ProviderSession, webhook: VerifiedWebhook) {
            if (webhook.subject.by !== 'provider_ref') return { status: 'refused' as const, code: 'unsupported_subject' };
            // A PaymentIntent no Checkout Session holds is another integration's: nothing to report to the runtime.
            return settleLoaded(await load(session, webhook.subject.provider_ref), (s) => eventsOf(s, webhook.event_id, INTENT_ID.test(webhook.subject.by === 'provider_ref' ? webhook.subject.provider_ref : '') ? 'refunds' : 'payment_and_refunds'), () => ({ status: 'accepted', value: [] }));
        },
    };
    return adapter;
}

