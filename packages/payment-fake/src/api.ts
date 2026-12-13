// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The fake provider's own API — what goes over the wire between `FakePaymentProvider` and the
 * adapter. It is deliberately NOT the port's vocabulary: the adapter translates it, the way a real
 * adapter translates its vendor's, so the conformance suite exercises a real translation.
 */

export const FAKE_API_BASE = 'https://fake-payments.invalid/v1';
export const FAKE_CHECKOUT_BASE = 'https://fake-payments.invalid/checkout';

export interface FakeLine {
    readonly description: string;
    readonly quantity: number;
    readonly unit_amount: string;
}

export interface FakePayment {
    readonly object: 'payment';
    readonly id: string;
    readonly reference: string;
    readonly status: 'open' | 'paid' | 'declined' | 'expired' | 'partially_refunded' | 'refunded';
    readonly currency_code: string;
    readonly total: string;
    readonly refunded_total: string;
    readonly url: string;
    readonly expires_at: string;
}

export interface FakeSubscription {
    readonly object: 'subscription';
    readonly id: string;
    readonly reference: string;
    readonly status: 'pending' | 'active' | 'past_due' | 'canceled';
    readonly currency_code: string;
    readonly item: FakeLine;
    readonly interval: string;
    readonly starts_at: string | null;
    readonly current_period_end: string | null;
    readonly cancel_at_period_end: boolean;
    readonly pending_item: FakeLine | null;
    readonly url: string;
    readonly expires_at: string;
}

export interface FakeRefund {
    readonly object: 'refund';
    readonly id: string;
    readonly reference: string;
    readonly payment: string;
    readonly status: 'pending' | 'settled' | 'rejected';
    readonly currency_code: string;
    readonly amount: string;
}

export const FAKE_EVENT_TYPES = [
    'checkout.paid',
    'checkout.declined',
    'checkout.expired',
    'subscription.authorized',
    'subscription.declined',
    'subscription.expired',
    'subscription.charged',
    'subscription.charge_failed',
    'subscription.updated',
    'subscription.ended',
    'refund.settled',
    'refund.rejected',
] as const;
export type FakeEventType = (typeof FAKE_EVENT_TYPES)[number];

export interface FakeEvent {
    readonly object: 'event';
    readonly id: string;
    readonly type: FakeEventType;
    readonly created: string;
    /** The object as it stood when the event happened. */
    readonly data: FakePayment | FakeSubscription | FakeRefund;
    /** The amount charged, on an event that charges. */
    readonly charge: string | null;
}

/** What a webhook's body says: which event happened, and the object it is about. Nothing else. */
export interface FakeWebhookBody {
    readonly event: string;
    readonly object: 'payment' | 'subscription';
    readonly id: string;
}

export interface FakeError {
    readonly error: string;
}
