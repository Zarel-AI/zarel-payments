// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The dev composition's entry point (`docs/policies/payments.md` §2): the production edge, `main` of
 * `../dist/index.js`, handed its installed adapters widened with the fake. Each adapter has its own transport
 * (`./composition.ts`): the fake adapter's is the fake provider, which answers in process; every real adapter's is the egress
 * proxy's, as in production, so a real provider is reachable from the dev stack with its own key. A control listener
 * drives what a payer does (`./control.ts`). It lives outside `src/`, is built into `dist-dev/` by `npm run build:dev`, and only the dev image target (`Dockerfile.node`, `runtime-dev`) holds the fake.
 */

import { createFakePaymentAdapter, FakePaymentProvider } from '@zarel-ai/payment-fake';
import { INSTALLED_PAYMENT_ADAPTERS, loadEdgeConfig, logBootFailure, main } from '../dist/index.js';
import { devHttpFor } from './composition.js';
import { controlServer } from './control.js';

const controlPort = Number(process.env.PAYMENTS_EDGE_DEV_CONTROL_PORT ?? 3022);
const provider = new FakePaymentProvider({
    apiKey: process.env.PAYMENTS_EDGE_DEV_FAKE_API_KEY ?? 'fake-dev-api-key',
    webhookSecret: process.env.PAYMENTS_EDGE_DEV_FAKE_WEBHOOK_SECRET ?? 'fake-dev-webhook-secret',
    now: (): Date => new Date(),
});

main([...INSTALLED_PAYMENT_ADAPTERS, createFakePaymentAdapter()], process.env, devHttpFor(provider))
    .then(() => { controlServer({ provider, webhookOrigin: `http://127.0.0.1:${loadEdgeConfig(process.env).webhookPort}` }).listen(controlPort); })
    .catch((error: unknown) => {
        logBootFailure(error);
        process.exit(1);
    });
