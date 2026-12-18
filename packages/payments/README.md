# @zarel-ai/payments

**Zarel's payment-provider adapters, and the set of real providers a production deployment installs.**

`INSTALLED_PAYMENT_PROVIDERS` is declared once, on the light `@zarel-ai/payments/installed-providers` subpath,
which imports only [`@zarel-ai/payment-port`](https://www.npmjs.com/package/@zarel-ai/payment-port). Its type is
the union of the real providers' ids. It holds two providers, each for one-time charges and refunds, and neither declares recurring charges, so none can be asked of them:

- **MercadoPago** (`mercadopago`): hosted Checkout Pro, in ARS, BRL, CLP, COP, MXN, PEN and UYU.
- **Stripe** (`stripe`): hosted Checkout, in USD.

### What the adapter sends MercadoPago, and how it checks a webhook

- A checkout is a `POST /checkout/preferences` with the items, `external_reference` set to the idempotency key (the
  directive's id), `X-Idempotency-Key`, the return URLs and the deadline. The payer is sent to `sandbox_init_point` when the
  access token starts with `TEST-` and to `init_point` otherwise.
- A refund is a `POST /v1/payments/{id}/refunds` with `X-Idempotency-Key` and the amount.
- A webhook is believed only when `x-signature` (`ts=…,v1=…`) is the HMAC-SHA256, under the application's secret, of
  `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`, with `ts` inside 300 seconds. MercadoPago does not sign the rest of the
  body, so nothing else of it is read: the adapter asks `GET /v1/payments/{id}` and reports what MercadoPago answers.
- A call that may have reached MercadoPago and got no readable answer is `unknown`, never `refused`.

A tenant uses its own MercadoPago account: its access token and webhook secret are stored per service in the shard's
custody. Switching from the sandbox to production is storing the production account's credentials (`APP_USR-…`) the same way.

### What the adapter sends Stripe, and how it checks a webhook

Every request carries `Stripe-Version: 2026-11-18.endive` (`STRIPE_API_VERSION`), so a change of Stripe's default version changes nothing sent or read.

- A checkout is a `POST /v1/checkout/sessions`, form-encoded: `mode=payment`, one `line_items[i][price_data]` per line of the order (its
  description, quantity and unit amount in cents, never a catalogue product), `client_reference_id` and `metadata[zarel_reference]` set to the
  idempotency key (the directive's id), `Idempotency-Key`, the return URL as `success_url` and `cancel_url`, and `expires_at`
  (Stripe takes 30 minutes to 24 hours). The payer is sent to the Session's `url`.
- A refund is a `POST /v1/refunds` of the Session's PaymentIntent, with `Idempotency-Key`, the amount in cents (a partial one is a smaller
  amount) and `metadata[zarel_reference]`. A refund is refused beyond what is left on the charge by Stripe itself.
- A webhook is believed only when `Stripe-Signature` (`t=…,v1=…`) holds at least one `v1` that is the HMAC-SHA256, under the endpoint's
  signing secret, of `<t>.<the unmodified body>`, and `t` is inside 300 seconds. `v0` and the debug entries are never read. The body is
  signed whole, so the adapter takes the Session's or the refund's PaymentIntent from it and nothing else: it asks Stripe (`GET
  /v1/checkout/sessions/{id}`, expanded to its PaymentIntent, charge and balance transaction, and `GET /v1/refunds?payment_intent=…`) and reports what Stripe answers.
- Subscribe the endpoint to exactly: `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
  `checkout.session.async_payment_failed`, `checkout.session.expired`, `refund.created`, `refund.updated` and `refund.failed`. An event of
  another type, signed correctly, is refused as `malformed`.
- A card that is **declined** does not end a Session: the page stays open for another card. The payment is reported `failed` only when Stripe
  closed the attempt (a delayed method that did not settle); a Session nobody pays ends as `expired` when its deadline passes.
- A call that may have reached Stripe and got no readable answer (no response, a 5xx, 408, 409, 424 or 429) is `unknown`, never `refused`.
- A lookup by the directive's key scans the 500 newest Sessions, because Stripe cannot list Sessions by `client_reference_id`; a key not found
  within that bound is `unknown`, never "not found".

A tenant uses its own Stripe account: its secret key (`sk_test_…` or `sk_live_…`) and the endpoint's signing secret (`whsec_…`) are stored per
service in the shard's custody. Switching from test mode to live is storing the live account's secret key and its endpoint's signing secret
the same way. Stripe lists the countries where a business can charge for real; a tenant outside them uses test mode.

The fake provider is not in it and this package does not depend on it. A development or test deployment widens the
set with [`@zarel-ai/payment-fake`](https://www.npmjs.com/package/@zarel-ai/payment-fake) itself.

## Install

```bash
npm install @zarel-ai/payments
```

## License

Apache-2.0 © 2026 Nicolas Moreno. See [LICENSE](LICENSE).
