// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * What a directive's call is made with (payments §11): the adapter of the provider its service declares NOW,
 * and a session over the egress proxy carrying the tenant's API key, asked of custody for this claim alone.
 *
 * The key is read after `sending` was accepted (custody refuses it before) and lives only in the session this
 * returns: nothing here stores it, logs it or passes it anywhere but the adapter's one call. The provider custody
 * names is the one the contract declares at this moment, so an adapter this edge does not install is a resolution
 * that fails, never a call through a different provider's adapter.
 */

import type { PaymentAdapter, ProviderHttp } from '@zarel-ai/payment-port';
import type { PaymentDirectiveClaim } from '@zarel-ai/sdk';
import type { DirectiveCallContext } from './directive-call.js';
import type { CustodyClient } from './custody-client.js';
import type { ResolveDirectiveCall } from './directive-executor.js';

/** The transport an adapter's calls go through: chosen per adapter by the composition, never one for the whole edge. */
export type ProviderHttpOf = (adapter: PaymentAdapter) => ProviderHttp;

/** The tenant and the credential a directive is worked for: what custody is asked in. */
export interface DirectiveScope {
    readonly tenant: string;
    /** The edge's `payments` credential for the claim's service, held in memory by the edge. */
    readonly credential: string;
}

export interface DirectiveResolverOptions {
    readonly custody: Pick<CustodyClient, 'directiveKey'>;
    /** The adapters this edge installs, by the provider id a descriptor states. */
    readonly adapters: ReadonlyMap<string, PaymentAdapter>;
    /** The transport this adapter's calls go through (`ProviderHttpOf`). */
    readonly httpOf: ProviderHttpOf;
    /** The scope of a claim's service; absent means this edge works nothing for it. */
    readonly scopeOf: (claim: PaymentDirectiveClaim) => DirectiveScope | undefined;
}

export function directiveResolver(options: DirectiveResolverOptions): ResolveDirectiveCall {
    return async (claim): Promise<DirectiveCallContext> => {
        const scope = options.scopeOf(claim);
        if (scope === undefined) throw new Error('this edge works no directive of that service');
        const key = await options.custody.directiveKey({
            tenant: scope.tenant, service: claim.service, credential: scope.credential, directiveId: claim.id, leaseToken: claim.lease_token,
        });
        const adapter = options.adapters.get(key.provider);
        if (adapter === undefined) throw new Error('this edge installs no adapter of the provider the service declares');
        // The payer types their email on the provider's page: the runtime keeps none and the descriptor asks for none.
        return { adapter, session: { http: options.httpOf(adapter), api_key: key.api_key }, payer: {} };
    };
}
