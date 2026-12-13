# @zarel-ai/payments-edge

The payments edge: a DB-less process that claims payment directives through the Zarel SDK, calls the
provider through the egress proxy under the directive's idempotency key, reports the outcome, and admits
the provider's signed webhooks. It holds no database credential and imports nothing of the private runtime.

Part of the `zarel-payments` repository. Rules in force: `docs/policies/payments.md` §13.
