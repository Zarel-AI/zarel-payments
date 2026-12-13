// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * A directive's `request` as the port's request for the call its kind makes (payments §13).
 *
 * The runtime wrote the `request` and the edge is a TRANSLATOR: it adds only what the runtime keeps from the
 * provider's own surface, the directive's id as the idempotency key (and so the external reference), and, when the
 * provider asks for one, the payer's verified email read from custody. Nothing here reads a tenant's configuration.
 *
 * A `request` the port's schema refuses is a call that was NEVER made, so it is `refused` under `invalid_request`
 * and not `unknown`: the call that is not made cannot have reached the provider.
 */

import type { ProviderCall } from '@zarel-ai/payment-port';
import {
    CheckoutRequestSchema,
    RefundRequestSchema,
    SubscriptionCancelRequestSchema,
    SubscriptionChangeRequestSchema,
    SubscriptionRequestSchema,
} from '@zarel-ai/payment-port';
import type { PaymentAdapter, Payer, ProviderSession } from '@zarel-ai/payment-port';
import type { PaymentDirectiveClaim, PaymentDirectiveReport } from '@zarel-ai/sdk';

/** What the call is made with, besides the directive itself: resolved per directive from custody (T022). */
export interface DirectiveCallContext {
    readonly adapter: PaymentAdapter;
    readonly session: ProviderSession;
    /** The payer's verified email, present only when the provider's descriptor requires one. */
    readonly payer: Payer;
}

type Row = Readonly<Record<string, unknown>>;

const asRow = (value: unknown): Row | undefined => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Row) : undefined);
const text = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);

/**
 * What the payer reads on the provider's page for a line: the line's own `description`, else its extra line's
 * `name`, else the item it is for (`plans:3`), else the service the tenant declared. Never prose the edge makes up.
 */
const describedBy = (line: Row, request: Row, service: string): string =>
    text(line.description) ?? text(line.name) ?? text(request.item) ?? service;

const lineItemOf = (line: Row, request: Row, service: string): Row => ({
    description: describedBy(line, request, service),
    quantity: line.quantity,
    unit_amount: line.unit_amount,
});

/** The subscription's line: the one read off its item (`source: 'item'`), which is what the provider charges each period. */
const subscriptionItemOf = (request: Row, service: string): Row | undefined => {
    const lines = Array.isArray(request.lines) ? request.lines.map(asRow) : [];
    const line = lines.find((l) => l?.source === 'item');
    return line === undefined ? undefined : lineItemOf(line, request, service);
};

const REFUSED_INVALID: ProviderCall<never> = { status: 'refused', code: 'invalid_request' };

/** What the call answered, as the report the runtime takes. */
export function reportOf(call: ProviderCall<{ readonly provider_ref: string; readonly checkout_url?: string; readonly expires_at?: string }>): PaymentDirectiveReport {
    switch (call.status) {
    case 'accepted':
        return {
            status: 'accepted',
            provider_ref: call.value.provider_ref,
            ...(call.value.checkout_url === undefined ? {} : { checkout_url: call.value.checkout_url }),
            ...(call.value.expires_at === undefined ? {} : { expires_at: call.value.expires_at }),
        };
    case 'refused':
        return { status: 'refused', refusal_code: call.code };
    case 'unknown':
        return { status: 'unknown' };
    }
}

/**
 * Make the call the directive's kind names, once. The kinds that open a page are `checkout` and `replace`, which
 * are a one-time checkout or a subscription by whether the request names an `interval`; `cancel` and `cancel_replaced`
 * are one call; `reconcile` asks the provider and is the reconciler's, never this.
 */
export async function callProvider(claim: PaymentDirectiveClaim, context: DirectiveCallContext): Promise<PaymentDirectiveReport> {
    const { adapter, session, payer } = context;
    const key = claim.id;
    const request = claim.request as Row;
    const refused = (): PaymentDirectiveReport => reportOf(REFUSED_INVALID);

    switch (claim.kind) {
    case 'checkout':
    case 'replace': {
        if (request.interval === undefined) {
            const parsed = CheckoutRequestSchema.safeParse({
                idempotency_key: key,
                currency_code: request.currency_code,
                lines: (Array.isArray(request.lines) ? request.lines : []).map((l) => lineItemOf(asRow(l) ?? {}, request, claim.service)),
                payer,
                return_url: request.return_url,
                expires_at: request.expires_at,
            });
            return parsed.success ? reportOf(await adapter.createCheckout(session, parsed.data)) : refused();
        }
        const item = subscriptionItemOf(request, claim.service);
        const parsed = SubscriptionRequestSchema.safeParse({
            idempotency_key: key,
            currency_code: request.currency_code,
            item,
            interval: request.interval,
            ...(request.starts_at === undefined ? {} : { starts_at: request.starts_at }),
            payer,
            return_url: request.return_url,
            expires_at: request.expires_at,
        });
        return parsed.success ? reportOf(await adapter.createSubscription(session, parsed.data)) : refused();
    }
    case 'change': {
        const parsed = SubscriptionChangeRequestSchema.safeParse({
            idempotency_key: key,
            subscription: request.subscription,
            item: subscriptionItemOf(request, claim.service),
            effective: request.effective,
        });
        return parsed.success ? reportOf(await adapter.changeSubscription(session, parsed.data)) : refused();
    }
    case 'cancel':
    case 'cancel_replaced': {
        const parsed = SubscriptionCancelRequestSchema.safeParse({ idempotency_key: key, subscription: request.subscription, effective: request.effective });
        return parsed.success ? reportOf(await adapter.cancelSubscription(session, parsed.data)) : refused();
    }
    case 'refund': {
        const parsed = RefundRequestSchema.safeParse({ idempotency_key: key, payment: request.payment, amount: request.amount });
        return parsed.success ? reportOf(await adapter.refund(session, parsed.data)) : refused();
    }
    case 'reconcile':
        // A reconcile directive asks what happened and is answered by `providerStatus`, never by a new call.
        return refused();
    }
}
