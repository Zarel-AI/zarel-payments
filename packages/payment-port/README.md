# @zarel-ai/payment-port

**The port a payment provider implements to work with Zarel.**

A provider ships two things: a **descriptor** that says what it can do, and an **adapter** that translates
Zarel's requests into the provider's API and the provider's webhooks into Zarel's normalized events.

## Install

```bash
npm install @zarel-ai/payment-port
```

## The descriptor

```ts
import { definePaymentProvider } from '@zarel-ai/payment-port';

export const ACME_PROVIDER = definePaymentProvider({
    provider: 'acme',
    vendor: 'acme',                        // the company that operates it
    modes: ['one_time', 'recurring'],
    currencies: [{ code: 'USD', exponent: 2 }, { code: 'EUR', exponent: 2 }],  // the provider's own exponent
    line_items: true,                      // accepts itemised lines, not only a total
    computes_taxes: false,
    idempotent_create: true,               // the same idempotency key creates once
    subscription_change: { proration: true, deferred_start: true },
    webhook_signature: { scheme: 'hmac_sha256', replay_window_seconds: 300 },
    version: 1,
});
```

A deployment installs a set of descriptors with `installPaymentProviders([...])`, and a contract may name only a
provider that set holds.

## The adapter

`PaymentAdapter` creates a checkout; creates, changes and cancels a subscription; refunds; queries the state of
a payment or a subscription; and verifies and normalizes a webhook. It holds no connection and no credential:
every call is handed the deployment's HTTP client and the tenant's API key.

Every call answers one of three things:

- `accepted`: the provider did it;
- `refused`: the provider answered and did not do it;
- `unknown`: no readable answer, so it may or may not have happened. A call that may have gone out is never sent
  again without its idempotency key.

A webhook is trusted only after its signature verifies, and its events are built from what the provider answers
when asked, never from the webhook's body.

## The conformance suite

```ts
import { checkPaymentAdapterConformance } from '@zarel-ai/payment-port';

expect(await checkPaymentAdapterConformance(adapter, fixture)).toEqual([]);
```

The fixture holds signed webhook vectors, including at least one the adapter must refuse, and a provider (scripted,
or an in-memory one) that answers the requests the suite makes. The suite checks the verdict of every vector, that a
verified one is refused once its body changes, under another secret, or past the replay window, that normalization
only reads from the provider, that every request that changes something carries the idempotency key and a retry
sends the same requests, and that a call with no response answers `unknown`.

## License

Apache-2.0 © 2026 Nicolas Moreno. See [LICENSE](LICENSE).
