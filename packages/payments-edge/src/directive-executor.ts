// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The `execute` of the directive worker (payments §13): resolve what the call is made with, then make it.
 *
 * What a directive is called with is resolved PER DIRECTIVE, after `sending` was accepted and no earlier: the
 * credential is the tenant's, read from custody for this claim, handed to the adapter for this one call and held by
 * nothing afterwards. A resolution that fails is a call never made, so it is a throw the worker reports `unknown`
 * only when the call may have gone out: a failure BEFORE the call is `refused`, because nothing was sent.
 */

import type { PaymentDirectiveClaim, PaymentDirectiveReport } from '@zarel-ai/sdk';
import { callProvider, type DirectiveCallContext } from './directive-call.js';
import type { ExecuteDirective } from './directive-worker.js';

/** Resolves the adapter, the session and the payer for a claim; a rejection means no call was made. */
export type ResolveDirectiveCall = (claim: PaymentDirectiveClaim, signal: AbortSignal) => Promise<DirectiveCallContext>;

export interface DirectiveExecutorOptions {
    readonly resolve: ResolveDirectiveCall;
    /** Where a resolution failed, for the edge's logger: the directive's id and the cause, never a credential. */
    readonly onResolveFault: (directiveId: string, error: unknown) => void;
}

export function directiveExecutor(options: DirectiveExecutorOptions): ExecuteDirective {
    return async (claim, signal): Promise<PaymentDirectiveReport> => {
        let context: DirectiveCallContext;
        try {
            context = await options.resolve(claim, signal);
        } catch (error) {
            options.onResolveFault(claim.id, error);
            // Nothing went out: the provider was never asked, so this is neither an answer nor an unknown one. `unresolvable`
            // is the edge's own code, and the directive is not asked for again until a person looks at why.
            return { status: 'refused', refusal_code: 'unresolvable' };
        }
        return await callProvider(claim, context);
    };
}
