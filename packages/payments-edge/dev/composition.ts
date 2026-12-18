// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The dev composition's choice of transport, declared ONCE (`docs/policies/payments.md` §2): the in-process fake provider
 * serves the fake adapter alone, and every other adapter the composition installs goes through the egress transport `main`
 * builds, exactly as in production. The fake adapter is named by its descriptor, never by a literal.
 */

import { FAKE_PAYMENT_PROVIDER } from '@zarel-ai/payment-fake';
import type { PaymentAdapter, ProviderHttp } from '@zarel-ai/payment-port';

export function devHttpFor(fake: ProviderHttp): (adapter: PaymentAdapter, egress: ProviderHttp) => ProviderHttp {
    return (adapter, egress) => adapter.descriptor.provider === FAKE_PAYMENT_PROVIDER.provider ? fake : egress;
}
