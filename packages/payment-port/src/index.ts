// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * @zarel-ai/payment-port — the payment-provider port.
 *
 * What a provider's adapter imports: the descriptor it ships, the adapter interface it implements,
 * the requests it is handed and the normalized events it reports, the set a composition installs,
 * and the conformance suite it passes.
 */

export { CurrencyCodeSchema, DecimalAmountSchema, MoneySchema, UNITS_PER_WHOLE, decimalOfUnits, roundUnitsToExponent, unitsOfAmount } from './money.js';
export type { CurrencyCode, DecimalAmount, Money } from './money.js';

export {
    PAYMENT_MODES,
    WEBHOOK_SIGNATURE_SCHEMES,
    PaymentModeSchema,
    PaymentProviderDescriptorSchema,
    PaymentProviderIdSchema,
    PaymentVendorSchema,
    CheckoutLifetimeSchema,
    SubscriptionChangeSupportSchema,
    WebhookSignatureSchema,
    definePaymentProvider,
} from './descriptor.js';
export type {
    CheckoutLifetime,
    PaymentMode,
    PaymentProviderDescriptor,
    PaymentProviderId,
    PaymentVendor,
    SubscriptionChangeSupport,
    WebhookSignature,
} from './descriptor.js';

export {
    PAYMENT_STATES,
    SUBSCRIPTION_STATES,
    BillingIntervalSchema,
    CheckoutOpenedSchema,
    CheckoutRequestSchema,
    EffectiveSchema,
    LineItemSchema,
    OperationAcceptedSchema,
    PayerSchema,
    PaymentIdempotencyKeySchema,
    ProviderRefSchema,
    RefundRequestSchema,
    SubscriptionCancelRequestSchema,
    SubscriptionChangeRequestSchema,
    SubscriptionRequestSchema,
} from './wire.js';
export type {
    BillingInterval,
    CheckoutOpened,
    CheckoutRequest,
    Effective,
    LineItem,
    OperationAccepted,
    Payer,
    PaymentIdempotencyKey,
    ProviderCall,
    ProviderRef,
    ProviderState,
    RefundRequest,
    StateQuery,
    SubscriptionCancelRequest,
    SubscriptionChangeRequest,
    SubscriptionRequest,
} from './wire.js';

export { PAYMENT_EVENT_TYPES, NormalizedPaymentEventSchema, PaymentEventTypeSchema } from './events.js';
export type { NormalizedPaymentEvent, PaymentEventType } from './events.js';

export { WEBHOOK_REFUSALS } from './adapter.js';
export type {
    PaymentAdapter,
    ProviderHttp,
    ProviderHttpMethod,
    ProviderHttpRequest,
    ProviderHttpResponse,
    ProviderSession,
    VerifiedWebhook,
    WebhookDelivery,
    WebhookRefusal,
    WebhookVerdict,
} from './adapter.js';

export { installPaymentProviders } from './installed.js';
export type { InstalledPaymentProviders } from './installed.js';

export { checkPaymentAdapterConformance } from './conformance.js';
export type { ConformanceFailure, ConformanceFixture, WebhookVector } from './conformance.js';
