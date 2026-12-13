// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * PaymentAdapter — the port a payment provider's implementation fulfils.
 *
 * An adapter is a TRANSLATOR. It owns no connection, no credential and no clock: the payments edge
 * hands it each of those on every call. HTTP goes through the `ProviderHttp` it is given, which is
 * the edge's client over the egress proxy, so an adapter never opens a socket of its own and the
 * conformance suite can watch every request it makes. Credentials are the tenant's, read from
 * custody at the moment of the call and dropped after it.
 *
 * An adapter never throws for a provider's answer. A transport failure, a timeout or an answer it
 * cannot read is `unknown`; a provider's explicit refusal is `refused` (see `./wire.ts`).
 */

import type { PaymentProviderDescriptor } from './descriptor.js';
import type { NormalizedPaymentEvent } from './events.js';
import type {
    CheckoutOpened,
    CheckoutRequest,
    OperationAccepted,
    ProviderCall,
    ProviderState,
    RefundRequest,
    StateQuery,
    SubscriptionCancelRequest,
    SubscriptionChangeRequest,
    SubscriptionRequest,
} from './wire.js';

export type ProviderHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ProviderHttpRequest {
    readonly method: ProviderHttpMethod;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
}

export interface ProviderHttpResponse {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
}

/** The edge's HTTP client. It rejects when no response arrived; a response of any status resolves. */
export interface ProviderHttp {
    send(request: ProviderHttpRequest): Promise<ProviderHttpResponse>;
}

/** What one call to the provider is made with. */
export interface ProviderSession {
    readonly http: ProviderHttp;
    /** The tenant's API credential for this service. */
    readonly api_key: string;
}

export interface WebhookDelivery {
    readonly raw_body: Uint8Array;
    /** Header names in lower case. */
    readonly headers: Readonly<Record<string, string>>;
}

export const WEBHOOK_REFUSALS = ['missing_signature', 'bad_signature', 'replayed', 'malformed'] as const;
export type WebhookRefusal = (typeof WEBHOOK_REFUSALS)[number];

/**
 * A webhook whose signature verified: the provider's event id, and what to ask the provider about.
 * Nothing else from the body is carried forward.
 */
export interface VerifiedWebhook {
    readonly event_id: string;
    readonly subject: StateQuery;
}

export type WebhookVerdict =
    | ({ readonly verified: true } & VerifiedWebhook)
    | { readonly verified: false; readonly refusal: WebhookRefusal };

export interface PaymentAdapter {
    readonly descriptor: PaymentProviderDescriptor;

    createCheckout(session: ProviderSession, request: CheckoutRequest): Promise<ProviderCall<CheckoutOpened>>;
    createSubscription(session: ProviderSession, request: SubscriptionRequest): Promise<ProviderCall<CheckoutOpened>>;
    changeSubscription(session: ProviderSession, request: SubscriptionChangeRequest): Promise<ProviderCall<OperationAccepted>>;
    cancelSubscription(session: ProviderSession, request: SubscriptionCancelRequest): Promise<ProviderCall<OperationAccepted>>;
    refund(session: ProviderSession, request: RefundRequest): Promise<ProviderCall<OperationAccepted>>;
    queryState(session: ProviderSession, query: StateQuery): Promise<ProviderCall<ProviderState>>;

    /**
     * Authenticity, fail-closed: anything but `verified: true` means the edge drops the delivery
     * before anything else reads it. `now` is the edge's clock, for the replay window.
     */
    verifyWebhook(delivery: WebhookDelivery, webhookSecret: string, now: Date): WebhookVerdict;

    /** Ask the provider what the verified webhook is about, and report it in the normalized vocabulary. */
    normalizeWebhook(session: ProviderSession, webhook: VerifiedWebhook): Promise<ProviderCall<readonly NormalizedPaymentEvent[]>>;
}
