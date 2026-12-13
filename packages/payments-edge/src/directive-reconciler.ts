// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * A `reconcile` directive (payments §8 and §10): the runtime hands the edge a directive the provider never
 * gave a word on, `request: { directive, kind, provider_ref? }`, and the edge asks the PROVIDER what it holds.
 *
 * - The provider has it: the directive is `sent`, and what the provider says it is now reaches the provider-events
 *   door as an event, which judges it once (the event id is keyed by the directive and the state, so asking again
 *   is the door's duplicate).
 * - The provider answered that it holds nothing under the reference: the request never took effect, so the
 *   directive is `failed`.
 * - Anything else (a refusal for another reason, no readable answer, a kind the port cannot look up): no word is
 *   said and the stuck directive stays stuck for the next bound. A silence is never a `failed`.
 *
 * The reconciliation is a lookup that moves no payment, so what it reports of ITSELF is always `unknown`: the
 * stuck directive's settlement ends the need for it, and one that did not is asked again after the bound.
 */

import type { NormalizedPaymentEvent, ProviderSession, ProviderState, StateQuery } from '@zarel-ai/payment-port';
import type { PaymentDirectiveClaim, PaymentDirectiveProviderStatus, PaymentDirectiveReport } from '@zarel-ai/sdk';
import type { ExecuteDirective } from './directive-worker.js';
import type { ResolveDirectiveCall } from './directive-executor.js';

export interface ReconcilePorts {
    /** The provider's own word on the stuck directive: `PaymentDirectivesResource.providerStatus`. */
    providerStatus(directiveId: string, status: PaymentDirectiveProviderStatus): Promise<unknown>;
    /** `PaymentEventsResource.apply`. */
    apply(event: NormalizedPaymentEvent): Promise<unknown>;
}

export interface DirectiveReconcilerOptions {
    readonly resolve: ResolveDirectiveCall;
    readonly ports: ReconcilePorts;
    readonly now: () => Date;
    readonly onFault: (directiveId: string, error: unknown) => void;
}

const UNKNOWN: PaymentDirectiveReport = { status: 'unknown' };

/** The provider's code for "nothing is held under that reference", as an adapter reports a 404. */
export const NOT_FOUND_CODE = 'not_found';

/**
 * What to ask the provider about the stuck directive, or `undefined` for one the port cannot look up: a refund,
 * a change or a cancellation is an operation on something that already has its own reference, which the stuck
 * directive's own id is not, so a lookup by it would find nothing and say `failed` of what may have happened.
 */
export function queryOf(claim: PaymentDirectiveClaim): StateQuery | undefined {
    const { directive, kind, provider_ref: ref } = claim.request as { directive?: unknown; kind?: unknown; provider_ref?: unknown };
    if (typeof directive !== 'string' || typeof kind !== 'string') return undefined;
    if (kind !== 'checkout' && kind !== 'replace') return undefined;
    // A recurring checkout, and a replacement, create a subscription; a single checkout creates a payment.
    const created = kind === 'replace' || claim.subscription_id !== null ? 'subscription' : 'payment';
    return typeof ref === 'string' && ref !== ''
        ? { by: 'provider_ref', kind: created, provider_ref: ref }
        : { by: 'reference', kind: created, reference: directive };
}

const PAYMENT_EVENT: Readonly<Partial<Record<Extract<ProviderState, { kind: 'payment' }>['status'], NormalizedPaymentEvent['type']>>> = {
    succeeded: 'payment.succeeded', failed: 'payment.failed', expired: 'payment.expired',
};
const SUBSCRIPTION_EVENT: Readonly<Partial<Record<Extract<ProviderState, { kind: 'subscription' }>['status'], NormalizedPaymentEvent['type']>>> = {
    active: 'subscription.activated', past_due: 'subscription.past_due', canceled: 'subscription.canceled',
};

/** The event a found state is, or `undefined` when the state is no word yet (still open, pending, refunded). */
export function eventOf(state: ProviderState, directive: string, at: Date): NormalizedPaymentEvent | undefined {
    const type = state.kind === 'payment' ? PAYMENT_EVENT[state.status] : SUBSCRIPTION_EVENT[state.status];
    if (type === undefined) return undefined;
    return {
        event_id: `zarel.reconcile.${directive}.${state.status}`,
        type,
        occurred_at: at.toISOString(),
        provider_ref: state.provider_ref,
        reference: directive,
        ...(state.kind === 'payment' && type === 'payment.succeeded' ? { amount: state.amount } : {}),
        ...(state.kind === 'subscription' && state.current_period_end !== undefined ? { current_period_end: state.current_period_end } : {}),
    };
}

export function directiveReconciler(options: DirectiveReconcilerOptions): ExecuteDirective {
    const { ports } = options;
    return async (claim, signal): Promise<PaymentDirectiveReport> => {
        const stuck = (claim.request as { directive?: unknown }).directive;
        const query = queryOf(claim);
        if (typeof stuck !== 'string' || query === undefined) return UNKNOWN;
        try {
            const { adapter, session } = await options.resolve(claim, signal);
            const found = await adapter.queryState(session satisfies ProviderSession, query);
            if (found.status === 'refused' && found.code === NOT_FOUND_CODE) {
                await ports.providerStatus(stuck, 'failed');
            } else if (found.status === 'accepted') {
                await ports.providerStatus(stuck, 'sent');
                const event = eventOf(found.value, stuck, options.now());
                if (event !== undefined) await ports.apply(event);
            }
        } catch (error) {
            // Nothing is concluded from a failure to ask: the stuck directive is asked after again.
            options.onFault(claim.id, error);
        }
        return UNKNOWN;
    };
}

/** One executor for the worker: a reconciliation looks the provider up, every other kind makes its call. */
export function executorByKind(call: ExecuteDirective, reconcile: ExecuteDirective): ExecuteDirective {
    return async (claim, signal) => (claim.kind === 'reconcile' ? await reconcile(claim, signal) : await call(claim, signal));
}

