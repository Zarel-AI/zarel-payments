# zarel-payments

The payment providers of [Zarel](https://zarel.ai), a platform for building AI agents.
What the agent can do and who authorizes it is in a contract, and an engine checks each action against it before it runs: code, not AI.
These packages are open so that anyone can read what Zarel sends a payment provider and how it checks every webhook.

Each tenant connects its own account with a provider, and Zarel never receives the money. Checkout is always
hosted by the provider, so Zarel never sees card data. The model never charges anyone: it can only propose the
state change that opens a checkout.

| package | what it is |
|---|---|
| [`@zarel-ai/payment-port`](packages/payment-port) | The port: the provider descriptor, the adapter interface a provider implements, the requests and normalized events it handles, and the conformance suite every adapter passes. |
| [`@zarel-ai/payment-fake`](packages/payment-fake) | A fake provider for development and tests: an in-memory provider with idempotent creates and signed webhooks, and its adapter. It moves no money, and no production deployment installs it. |
| [`@zarel-ai/payments`](packages/payments) | Zarel's own adapters, and `INSTALLED_PAYMENT_PROVIDERS`, the real providers a production deployment installs. |

Each package's README shows how to use it.

## Building and testing

Each package builds and tests on its own, on Node 22.12 or later:

```bash
cd packages/payment-port   # or packages/payment-fake, packages/payments
npm install
npm test
npm run build
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Every commit needs a `Signed-off-by:` line, under the
[Developer Certificate of Origin](DCO).

## License

Apache-2.0 © 2026 Nicolas Moreno. See [LICENSE](LICENSE).
