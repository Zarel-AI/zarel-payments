# @zarel-ai/payment-fake

**A fake payment provider for developing and testing with Zarel. It moves no money.**

`FakePaymentProvider` is an in-memory provider that answers HTTP-shaped requests: it keeps payments,
subscriptions and refunds, answers a retried create with the same result, refuses a refund past a payment's
total, and signs every webhook with HMAC-SHA256 over a timestamp. `createFakePaymentAdapter()` is its adapter,
written the way a real one is, and it passes the port's conformance suite.

## Install

```bash
npm install --save-dev @zarel-ai/payment-fake
```

## Use

```ts
import { installPaymentProviders } from '@zarel-ai/payment-port';
import { INSTALLED_PAYMENT_PROVIDERS } from '@zarel-ai/payments/installed-providers';
import { FAKE_PAYMENT_PROVIDER, FakePaymentProvider, createFakePaymentAdapter } from '@zarel-ai/payment-fake';

// A dev or test composition widens the real set with the fake one. Production never imports this package.
const installed = installPaymentProviders([...INSTALLED_PAYMENT_PROVIDERS, FAKE_PAYMENT_PROVIDER]);

const provider = new FakePaymentProvider({ apiKey: 'sk_test', webhookSecret: 'whsec_test', now: () => new Date() });
const adapter = createFakePaymentAdapter();
const opened = await adapter.createCheckout({ http: provider, api_key: 'sk_test' }, request);

// What a payer or the provider's schedule does, each returning the signed webhook it sends:
provider.pay(ref);          provider.decline(ref);      provider.expire(ref);
provider.renew(ref);        provider.failRenewal(ref);  provider.end(ref);
provider.settleRefund(ref); provider.rejectRefund(ref);
```

## License

Apache-2.0 © 2026 Nicolas Moreno. See [LICENSE](LICENSE).
