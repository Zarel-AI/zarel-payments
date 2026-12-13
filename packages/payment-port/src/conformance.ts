// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The conformance suite every payment adapter passes.
 *
 * It is a function, not a test file, so it runs under any test runner: an adapter's own test calls
 * `checkPaymentAdapterConformance(adapter, fixture)` and expects no failures. The adapter's author
 * supplies the fixture — signed webhook vectors, including at least one the adapter must refuse, and a
 * provider (scripted, or an in-memory one) that answers the requests the suite makes — and the suite
 * derives the rest:
 *
 *  1. THE DESCRIPTOR PARSES.
 *  2. SIGNED WEBHOOKS. Every vector gets exactly its expected verdict. Each verified vector is also
 *     refused once a byte of its body changes (unless the vector declares the signature covers only the event and subject, and what survives is unchanged), under another secret, and — when the provider signs a
 *     timestamp — once the replay window has passed, while it still verifies just inside it.
 *  3. NORMALIZATION. A verified vector normalizes to exactly its expected events, by READING the
 *     provider: every request normalization makes is a `GET`, so nothing of the body is trusted.
 *  4. IDEMPOTENCY KEY USE. Every operation the descriptor offers sends the request's key on every
 *     request that changes something (in a header when the provider's creation is idempotent, and in
 *     the request at least as its external reference otherwise), a retry sends the same requests, an
 *     accepted answer parses, and what a create made is found again by its key alone — the
 *     reconciliation after an answer that never arrived.
 *  5. A CALL THAT MAY HAVE GONE OUT IS UNKNOWN. With no response, or a 5xx, every operation answers
 *     `unknown`: never `refused`, which would let the edge treat it as never sent, and never a throw.
 */

import { PaymentProviderDescriptorSchema } from './descriptor.js';
import { CheckoutOpenedSchema, OperationAcceptedSchema } from './wire.js';
import { NormalizedPaymentEventSchema, type NormalizedPaymentEvent } from './events.js';
import type {
    PaymentAdapter,
    ProviderHttp,
    ProviderHttpRequest,
    ProviderHttpResponse,
    ProviderSession,
    WebhookDelivery,
    WebhookRefusal,
} from './adapter.js';
import type {
    CheckoutRequest,
    ProviderCall,
    RefundRequest,
    StateQuery,
    SubscriptionCancelRequest,
    SubscriptionChangeRequest,
    SubscriptionRequest,
} from './wire.js';


export type WebhookVector =
    | {
        readonly name: string;
        readonly delivery: WebhookDelivery;
        readonly expect: 'refused';
        readonly refusal: WebhookRefusal;
    }
    | {
        readonly name: string;
        readonly delivery: WebhookDelivery;
        readonly expect: 'verified';
        readonly event_id: string;
        readonly subject: StateQuery;
        /** The provider the adapter asks about the subject: a scripted one, or an in-memory provider. */
        readonly provider: ProviderHttp;
        readonly events: readonly NormalizedPaymentEvent[];
        /**
         * The provider's signature leaves part of the body out. A change to those bytes may then verify, but only to the
         * very event id and subject the untouched body gave; absent, ANY change to the body must be refused.
         */
        readonly signature_covers_only?: 'event_and_subject';
    };

export interface ConformanceFixture {
    readonly api_key: string;
    readonly webhook_secret: string;
    /** The instant every vector was signed for. */
    readonly now: Date;
    readonly webhooks: readonly WebhookVector[];
    /** Answers the operation requests below with an acceptance, and a retry of one with the same answer. */
    readonly provider: ProviderHttp;
    readonly requests: {
        readonly checkout?: CheckoutRequest;
        readonly subscription?: SubscriptionRequest;
        readonly change?: SubscriptionChangeRequest;
        readonly cancel?: SubscriptionCancelRequest;
        readonly refund: RefundRequest;
    };
}

export interface ConformanceFailure {
    readonly check: string;
    readonly detail: string;
}

const canonical = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : v);

const recording = (provider: ProviderHttp): { http: ProviderHttp; requests: ProviderHttpRequest[] } => {
    const requests: ProviderHttpRequest[] = [];
    return {
        requests,
        http: {
            send: (request): Promise<ProviderHttpResponse> => {
                requests.push(request);
                return provider.send(request);
            },
        },
    };
};

const unreachable: ProviderHttp = { send: () => Promise.reject(new Error('no response: the connection was reset')) };
const overloaded: ProviderHttp = { send: () => Promise.resolve({ status: 503, headers: {}, body: '' }) };

const describeCall = (call: ProviderCall<unknown>): string => (call.status === 'refused' ? `refused (${call.code})` : call.status);

interface Operation {
    readonly name: string;
    readonly key: string;
    /** What a create makes, which a reconciliation must find again by the key alone. */
    readonly creates?: 'payment' | 'subscription';
    /** The schema an accepted answer parses under. */
    readonly answer: { readonly safeParse: (value: unknown) => { readonly success: boolean } };
    readonly run: (session: ProviderSession) => Promise<ProviderCall<unknown>>;
}

/** The operations the descriptor offers, each with the request the fixture supplies for it. */
function operationsOf(adapter: PaymentAdapter, fixture: ConformanceFixture, failures: ConformanceFailure[]): Operation[] {
    const d = adapter.descriptor;
    const { requests } = fixture;
    const ops: Operation[] = [];
    const need = <T extends { idempotency_key: string }>(name: string, offered: boolean, request: T | undefined,
        shape: Pick<Operation, 'creates' | 'answer'>, run: (s: ProviderSession, r: T) => Promise<ProviderCall<unknown>>): void => {
        if (!offered) return;
        if (request === undefined) {
            failures.push({ check: 'fixture', detail: `the descriptor offers ${name}, and the fixture supplies no request for it` });
            return;
        }
        ops.push({ name, key: request.idempotency_key, ...shape, run: (s) => run(s, request) });
    };
    const recurring = d.modes.includes('recurring');
    const opened = { answer: CheckoutOpenedSchema };
    const taken = { answer: OperationAcceptedSchema };
    need('createCheckout', d.modes.includes('one_time'), requests.checkout, { ...opened, creates: 'payment' }, (s, r) => adapter.createCheckout(s, r));
    need('createSubscription', recurring, requests.subscription, { ...opened, creates: 'subscription' }, (s, r) => adapter.createSubscription(s, r));
    need('changeSubscription', recurring && d.subscription_change?.proration === true, requests.change, taken, (s, r) => adapter.changeSubscription(s, r));
    need('cancelSubscription', recurring, requests.cancel, taken, (s, r) => adapter.cancelSubscription(s, r));
    need('refund', true, requests.refund, taken, (s, r) => adapter.refund(s, r));
    return ops;
}

function checkWebhooks(adapter: PaymentAdapter, fixture: ConformanceFixture, failures: ConformanceFailure[]): void {
    const refused = fixture.webhooks.filter((v) => v.expect === 'refused');
    const verified = fixture.webhooks.filter((v) => v.expect === 'verified');
    if (refused.length === 0) failures.push({ check: 'fixture', detail: 'no webhook vector the adapter must refuse' });
    if (verified.length === 0) failures.push({ check: 'fixture', detail: 'no webhook vector the adapter must verify' });

    for (const v of fixture.webhooks) {
        const verdict = adapter.verifyWebhook(v.delivery, fixture.webhook_secret, fixture.now);
        if (v.expect === 'refused') {
            if (verdict.verified || verdict.refusal !== v.refusal) {
                failures.push({ check: 'webhook', detail: `${v.name}: expected refusal \`${v.refusal}\`, got ${canonical(verdict)}` });
            }
            continue;
        }
        const expected = { verified: true, event_id: v.event_id, subject: v.subject };
        if (canonical(verdict) !== canonical(expected)) {
            failures.push({ check: 'webhook', detail: `${v.name}: expected ${canonical(expected)}, got ${canonical(verdict)}` });
        }

        const body = v.delivery.raw_body;
        // A signature that leaves part of the body out is asked about EVERY byte, so the ones it does cover are reached.
        const stride = v.signature_covers_only === undefined ? Math.max(1, Math.floor(body.length / 8)) : 1;
        for (let i = 0; i < body.length; i += stride) {
            const tampered = Uint8Array.from(body);
            tampered[i] = (tampered[i] ?? 0) ^ 0x01;
            // What survives the check is the event id and the subject, nothing else of the body (payments §3). A
            // provider whose signature leaves some of the body out verifies a change to those bytes, and no harm
            // is done while what survives is exactly what the untouched body gave: a change that moves it is refused.
            const changed = adapter.verifyWebhook({ ...v.delivery, raw_body: tampered }, fixture.webhook_secret, fixture.now);
            const covered = v.signature_covers_only === undefined;
            if (changed.verified && (covered || canonical(changed) !== canonical(expected))) {
                failures.push({ check: 'webhook', detail: `${v.name}: verified with byte ${i} of its body changed${covered ? '' : ', to a different event or subject'}` });
                break;
            }
        }
        if (adapter.verifyWebhook(v.delivery, `${fixture.webhook_secret}-another`, fixture.now).verified) {
            failures.push({ check: 'webhook', detail: `${v.name}: verified under another secret` });
        }
        const window = adapter.descriptor.webhook_signature.replay_window_seconds;
        if (window !== undefined) {
            const inside = adapter.verifyWebhook(v.delivery, fixture.webhook_secret, new Date(fixture.now.getTime() + (window - 1) * 1000));
            if (!inside.verified) {
                failures.push({ check: 'webhook', detail: `${v.name}: inside its ${window}s replay window, expected verified, got ${canonical(inside)}` });
            }
            const late = new Date(fixture.now.getTime() + (window + 1) * 1000);
            const replay = adapter.verifyWebhook(v.delivery, fixture.webhook_secret, late);
            if (replay.verified || replay.refusal !== 'replayed') {
                failures.push({ check: 'webhook', detail: `${v.name}: past its ${window}s replay window, expected \`replayed\`, got ${canonical(replay)}` });
            }
        }
    }
}

async function checkNormalization(adapter: PaymentAdapter, fixture: ConformanceFixture, failures: ConformanceFailure[]): Promise<void> {
    for (const v of fixture.webhooks) {
        if (v.expect !== 'verified') continue;
        const { http, requests } = recording(v.provider);
        const call = await adapter.normalizeWebhook({ http, api_key: fixture.api_key }, { event_id: v.event_id, subject: v.subject });
        if (call.status !== 'accepted') {
            failures.push({ check: 'normalization', detail: `${v.name}: expected events, got ${describeCall(call)}` });
            continue;
        }
        for (const e of call.value) {
            const parsed = NormalizedPaymentEventSchema.safeParse(e);
            if (!parsed.success) failures.push({ check: 'normalization', detail: `${v.name}: an event does not parse: ${parsed.error.message}` });
        }
        if (canonical(call.value) !== canonical(v.events)) {
            failures.push({ check: 'normalization', detail: `${v.name}: expected ${canonical(v.events)}, got ${canonical(call.value)}` });
        }
        if (requests.length === 0) failures.push({ check: 'normalization', detail: `${v.name}: normalized without asking the provider` });
        for (const r of requests) {
            if (r.method !== 'GET') failures.push({ check: 'normalization', detail: `${v.name}: normalization sent a ${r.method} ${r.url}` });
        }
    }
}

const carriesInHeader = (r: ProviderHttpRequest, key: string): boolean => Object.values(r.headers).includes(key);
const carries = (r: ProviderHttpRequest, key: string): boolean => carriesInHeader(r, key) || (r.body ?? '').includes(key);

async function checkIdempotency(adapter: PaymentAdapter, fixture: ConformanceFixture, ops: readonly Operation[], failures: ConformanceFailure[]): Promise<void> {
    for (const op of ops) {
        const first = recording(fixture.provider);
        const call = await op.run({ http: first.http, api_key: fixture.api_key });
        if (call.status !== 'accepted') failures.push({ check: 'idempotency', detail: `${op.name}: expected accepted from the fixture's provider, got ${describeCall(call)}` });
        else if (!op.answer.safeParse(call.value).success) failures.push({ check: 'idempotency', detail: `${op.name}: its accepted answer does not parse: ${canonical(call.value)}` });
        const writes = first.requests.filter((r) => r.method !== 'GET');
        if (writes.length === 0) failures.push({ check: 'idempotency', detail: `${op.name}: sent no request that changes anything` });
        for (const r of writes) {
            const ok = adapter.descriptor.idempotent_create ? carriesInHeader(r, op.key) : carries(r, op.key);
            if (!ok) failures.push({ check: 'idempotency', detail: `${op.name}: ${r.method} ${r.url} does not carry the idempotency key` });
        }
        const retry = recording(fixture.provider);
        await op.run({ http: retry.http, api_key: fixture.api_key });
        if (canonical(retry.requests) !== canonical(first.requests)) {
            failures.push({ check: 'idempotency', detail: `${op.name}: a retry of the same request sent different requests` });
        }
        if (op.creates !== undefined && call.status === 'accepted') {
            const found = await adapter.queryState({ http: fixture.provider, api_key: fixture.api_key }, { by: 'reference', kind: op.creates, reference: op.key });
            const created = (call.value as { provider_ref?: unknown }).provider_ref;
            if (found.status !== 'accepted' || found.value.provider_ref !== created) {
                failures.push({ check: 'idempotency', detail: `${op.name}: the ${op.creates} it created is not found again by its key (${describeCall(found)}), so a reconciliation after a lost answer finds nothing` });
            }
        }
    }
}

async function checkUnknown(ops: readonly Operation[], fixture: ConformanceFixture, failures: ConformanceFailure[]): Promise<void> {
    const lost: readonly (readonly [string, ProviderHttp])[] = [['no response', unreachable], ['a 503', overloaded]];
    for (const op of ops) {
        for (const [what, http] of lost) {
            try {
                const call = await op.run({ http, api_key: fixture.api_key });
                if (call.status !== 'unknown') failures.push({ check: 'unknown', detail: `${op.name}: with ${what}, expected unknown, got ${describeCall(call)}` });
            } catch {
                failures.push({ check: 'unknown', detail: `${op.name}: threw with ${what}, where it must answer unknown` });
            }
        }
    }
}

/** Run the suite. An empty answer is a conforming adapter. */
export async function checkPaymentAdapterConformance(adapter: PaymentAdapter, fixture: ConformanceFixture): Promise<readonly ConformanceFailure[]> {
    const failures: ConformanceFailure[] = [];
    const parsed = PaymentProviderDescriptorSchema.safeParse(adapter.descriptor);
    if (!parsed.success) {
        failures.push({ check: 'descriptor', detail: parsed.error.message });
        return failures;
    }
    checkWebhooks(adapter, fixture, failures);
    await checkNormalization(adapter, fixture, failures);
    const ops = operationsOf(adapter, fixture, failures);
    await checkIdempotency(adapter, fixture, ops, failures);
    await checkUnknown(ops, fixture, failures);
    return failures;
}
