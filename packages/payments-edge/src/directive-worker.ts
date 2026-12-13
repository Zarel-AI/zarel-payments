// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The directive worker (payments §13): one claimable directive, worked under its lease. The order is the
 * protocol's and nothing here reorders it: claim → `sending` → the call to the provider → report, with the lease
 * renewed all the while. The provider is called ONLY after `sending` was accepted under this claim's lease
 * (QI-002), because from `sending` on an expired lease settles the directive `unknown` and the provider's own word
 * is the only thing that settles it; a call made before it would be one the runtime could not account for.
 *
 * The call itself is the `execute` the edge composes (adapter, session, egress proxy); this class knows nothing of
 * a provider. A throw out of `execute` is a call that MAY have gone out, so it is reported `unknown`, never as a
 * refusal. A `409` at any step is a lease this claim no longer holds: the work stops there, and nothing more is
 * said to the provider or the runtime for it.
 */

import { ZarelAPIError } from '@zarel-ai/sdk';
import type { PaymentClaimableDirective, PaymentDirectiveClaim, PaymentDirectiveReport, PaymentDirectiveStep } from '@zarel-ai/sdk';

/** The slice of the SDK's `PaymentDirectivesResource` the worker takes its steps through. */
export interface DirectiveSteps {
    claim(directiveId: string): Promise<PaymentDirectiveClaim>;
    heartbeat(directiveId: string, leaseToken: string): Promise<PaymentDirectiveStep>;
    markSending(directiveId: string, leaseToken: string): Promise<PaymentDirectiveStep>;
    report(directiveId: string, leaseToken: string, report: PaymentDirectiveReport): Promise<PaymentDirectiveStep>;
}

/**
 * Makes the provider call for a directive that is `sending` under its lease, and answers the port's three words. The
 * signal aborts when the lease is lost: a call still in flight is then not reported.
 */
export type ExecuteDirective = (claim: PaymentDirectiveClaim, signal: AbortSignal) => Promise<PaymentDirectiveReport>;

/** Where a step failed, for the edge's logger. A fault never carries a body or a secret, only the directive's id and the cause. */
export type WorkerFault = 'claim' | 'heartbeat' | 'sending' | 'execute' | 'report';

/** How one directive ended in this process. */
export type DirectiveWorkOutcome =
    | { readonly kind: 'reported'; readonly status: PaymentDirectiveReport['status'] }
    /** Another claim holds it, or this one's lease was lost: nothing was called, or what was called is no longer ours to report. */
    | { readonly kind: 'lease_lost'; readonly at: 'claim' | 'heartbeat' | 'sending' | 'report' }
    /** A step failed for a reason other than the lease; the directive is left to its lease's expiry. */
    | { readonly kind: 'faulted'; readonly at: WorkerFault };

export interface DirectiveWorkerOptions {
    readonly steps: DirectiveSteps;
    readonly execute: ExecuteDirective;
    readonly onFault: (fault: WorkerFault, directiveId: string, error: unknown) => void;
    /** How often the lease is renewed; under a third of the table's lease so two missed beats still hold it. */
    readonly heartbeatMs: number;
    /** At most this many directives are worked at once. */
    readonly concurrency: number;
}

const isLeaseConflict = (error: unknown): boolean => error instanceof ZarelAPIError && error.status === 409;

export class DirectiveWorker {
    private readonly inFlight = new Set<string>();

    constructor(private readonly options: DirectiveWorkerOptions) {}

    /**
     * Work a batch the discovery listed. A directive already in flight here is skipped (a list read during its work
     * still shows it), and no more than `concurrency` run at once; the rest of the batch waits its turn and is
     * re-listed by the next pass if it is still claimable.
     */
    async take(directives: readonly PaymentClaimableDirective[]): Promise<void> {
        const queue = directives.filter((d) => !this.inFlight.has(d.id));
        const lane = async (): Promise<void> => {
            for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
                await this.work(next.id);
            }
        };
        await Promise.all(Array.from({ length: Math.max(1, Math.min(this.options.concurrency, queue.length)) }, lane));
    }

    async work(directiveId: string): Promise<DirectiveWorkOutcome> {
        if (this.inFlight.has(directiveId)) return { kind: 'lease_lost', at: 'claim' };
        this.inFlight.add(directiveId);
        try {
            return await this.run(directiveId);
        } finally {
            this.inFlight.delete(directiveId);
        }
    }

    private async run(directiveId: string): Promise<DirectiveWorkOutcome> {
        const { steps, onFault } = this.options;

        let claim: PaymentDirectiveClaim;
        try {
            claim = await steps.claim(directiveId);
        } catch (error) {
            if (isLeaseConflict(error)) return { kind: 'lease_lost', at: 'claim' };
            onFault('claim', directiveId, error);
            return { kind: 'faulted', at: 'claim' };
        }

        const lease = claim.lease_token;
        const lost = new AbortController();
        const beat = setInterval(() => {
            steps.heartbeat(directiveId, lease).catch((error: unknown) => {
                // A refused beat that is not the lease's own (a 503, a dropped connection) is retried by the next one:
                // the lease is 30 s and the beat a third of it.
                if (isLeaseConflict(error)) lost.abort();
                else onFault('heartbeat', directiveId, error);
            });
        }, this.options.heartbeatMs);

        try {
            try {
                await steps.markSending(directiveId, lease);
            } catch (error) {
                // Not accepted, so NOT called: the directive is still `claimed`, and a lease that lapses puts it back.
                if (isLeaseConflict(error)) return { kind: 'lease_lost', at: 'sending' };
                onFault('sending', directiveId, error);
                return { kind: 'faulted', at: 'sending' };
            }

            let report: PaymentDirectiveReport;
            try {
                report = await this.options.execute(claim, lost.signal);
            } catch (error) {
                // The call may have reached the provider, so the honest word is `unknown`, never a refusal.
                onFault('execute', directiveId, error);
                report = { status: 'unknown' };
            }
            if (lost.signal.aborted) return { kind: 'lease_lost', at: 'heartbeat' };

            try {
                await steps.report(directiveId, lease, report);
            } catch (error) {
                if (isLeaseConflict(error)) return { kind: 'lease_lost', at: 'report' };
                // Left `sending`: the lease's expiry settles it `unknown` and `payment.reconcile` finds out what happened.
                onFault('report', directiveId, error);
                return { kind: 'faulted', at: 'report' };
            }
            return { kind: 'reported', status: report.status };
        } finally {
            clearInterval(beat);
        }
    }
}
