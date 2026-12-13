# @zarel-ai/payments

**Zarel's payment-provider adapters, and the set of real providers a production deployment installs.**

`INSTALLED_PAYMENT_PROVIDERS` is declared once, on the light `@zarel-ai/payments/installed-providers` subpath,
which imports only [`@zarel-ai/payment-port`](https://www.npmjs.com/package/@zarel-ai/payment-port). Its type is
the union of the real providers' ids. It holds one provider, **MercadoPago** (`mercadopago`): hosted Checkout Pro for one-time charges, and refunds, in
ARS, BRL, CLP, COP, MXN, PEN and UYU. Recurring charges are not declared, so none can be asked of it.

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

The fake provider is not in it and this package does not depend on it. A development or test deployment widens the
set with [`@zarel-ai/payment-fake`](https://www.npmjs.com/package/@zarel-ai/payment-fake) itself.

## Install

```bash
npm install @zarel-ai/payments
```

## License

Apache-2.0 © 2026 Nicolas Moreno. See [LICENSE](LICENSE).
