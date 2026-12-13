// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * One inbound provider webhook (payments §13; QI-003, QI-004).
 *
 * The order is the protocol's and nothing reorders it:
 *   1. the signature, over the RAW body, inside the replay window — unsigned, forged and stale are refused before
 *      anything else is done, and the body is read for nothing but that;
 *   2. what the delivery is ABOUT comes only from the provider's own read of the thing (`normalizeWebhook`): the body
 *      is never what the runtime is told;
 *   3. every event it normalizes is applied through the runtime's door, and the delivery is answered `2xx` only after
 *      the door answered that each was committed. Anything else is non-2xx so the provider sends it again, and the
 *      door's dedupe by event id makes the second delivery cost nothing.
 *
 * A refusal says only its status: a forger learns nothing about which part failed beyond what the status class tells
 * a provider's own retry logic.
 */

import type { NormalizedPaymentEvent, PaymentAdapter, WebhookDelivery } from '@zarel-ai/payment-port';
import type { CustodyClient } from './custody-client.js';
import { CustodyRefusedError } from './custody-client.js';
import type { DirectiveScope } from './directive-resolver.js';
import { causeOf, type EdgeLog } from './edge-log.js';

/** The tenant a request's Host names, and the credential the edge holds for the service: absent means "not ours". */
export type WebhookScope = DirectiveScope & { readonly service: string };
export type WebhookScopeOf = (host: string, service: string) => WebhookScope | undefined;

export interface WebhookHandlerOptions {
    readonly custody: Pick<CustodyClient, 'webhookSecrets'>;
    readonly adapters: ReadonlyMap<string, PaymentAdapter>;
    readonly http: import('@zarel-ai/payment-port').ProviderHttp;
    readonly scopeOf: WebhookScopeOf;
    /** `PaymentEventsResource.apply` for the scope's credential. */
    readonly apply: (scope: WebhookScope, event: NormalizedPaymentEvent) => Promise<unknown>;
    readonly now: () => Date;
    readonly log: EdgeLog;
}

export interface WebhookRequest {
    readonly host: string;
    readonly service: string;
    readonly raw_body: Uint8Array;
    /** Header names in lower case. */
    readonly headers: Readonly<Record<string, string>>;
}

export interface WebhookAnswer {
    readonly status: 200 | 401 | 404 | 502 | 503;
}

export async function handleWebhook(options: WebhookHandlerOptions, request: WebhookRequest): Promise<WebhookAnswer> {
    const { log } = options;
    const scope = options.scopeOf(request.host, request.service);
    if (scope === undefined) return { status: 404 };

    let secrets;
    try {
        secrets = await options.custody.webhookSecrets(scope);
    } catch (error) {
        const refused = error instanceof CustodyRefusedError;
        log('webhook_fault', { service: scope.service, at: 'custody', cause: refused ? error.refusal : causeOf(error) });
        // Custody handed out nothing: nothing was verified, so nothing is accepted, and the provider sends it again.
        return { status: 503 };
    }
    const adapter = options.adapters.get(secrets.provider);
    if (adapter === undefined) {
        log('webhook_fault', { service: scope.service, at: 'adapter', reason: 'not_installed' });
        return { status: 503 };
    }

    const delivery: WebhookDelivery = { raw_body: request.raw_body, headers: request.headers };
    const verdict = adapter.verifyWebhook(delivery, secrets.webhook_signing_secret, options.now());
    if (!verdict.verified) {
        log('webhook_refused', { service: scope.service, reason: verdict.refusal });
        return { status: 401 };
    }

    try {
        const normalized = await adapter.normalizeWebhook({ http: options.http, api_key: secrets.api_key }, verdict);
        if (normalized.status !== 'accepted') {
            // The provider's read of its own event was not an answer: refuse so it is delivered again.
            log('webhook_fault', { service: scope.service, at: 'normalize', status: normalized.status });
            return { status: 502 };
        }
        for (const event of normalized.value) await options.apply(scope, event);
        log('webhook_applied', { service: scope.service, events: normalized.value.length });
        return { status: 200 };
    } catch (error) {
        // The door did not answer that it committed, or the provider could not be asked: the delivery is not acknowledged.
        log('webhook_fault', { service: scope.service, at: 'apply', cause: causeOf(error) });
        return { status: 503 };
    }
}
