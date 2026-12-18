// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The payments edge process (payments §13): reads its configuration, composes the edge and runs until told to
 * stop. It is DB-less: custody, the egress proxy and each tenant's runtime-api are the only things it reaches.
 *
 * The adapters are handed in by the composition (`bin.ts` hands production's, `dev/bin.ts` the set widened with the fake,
 * payments §2): this module loads nothing by name and reads no provider id from the environment.
 */

import type { PaymentAdapter, ProviderHttp } from '@zarel-ai/payment-port';
import { tenantHostBesidePlatform, Zarel } from '@zarel-ai/sdk';
import { egressHttp } from '@zarel-ai/egress-http';
import { hostPinnedStreamingFetch } from '@zarel-ai/edge-kit';
import { CustodyClient } from './custody-client.js';
import { loadEdgeConfig } from './edge-config.js';
import { composeEdge } from './edge-runtime.js';
import { adaptersByProvider } from './installed-adapters.js';
import { stdoutLog } from './edge-log.js';

export async function main(
    installed: readonly PaymentAdapter[],
    env: Readonly<Record<string, string | undefined>> = process.env,
    /**
     * The transport of each adapter, given the egress proxy's. Production hands none, so every adapter goes through the egress
     * proxy; the dev composition hands the fake provider to the fake adapter alone and the egress to every other (payments §2).
     */
    httpFor: (adapter: PaymentAdapter, egress: ProviderHttp) => ProviderHttp = (_adapter, egress) => egress,
): Promise<void> {
    const config = loadEdgeConfig(env);
    const adapters = adaptersByProvider(installed);
    const egress = egressHttp({ proxyUrl: config.proxyUrl, timeoutMs: config.providerTimeoutMs, maxBodyBytes: config.providerMaxBodyBytes });
    const edge = composeEdge({
        config,
        custody: new CustodyClient({ baseUrl: config.custodyUrl, secret: config.custodySecret, timeoutMs: config.custodyTimeoutMs }),
        adapters,
        httpOf: (adapter) => httpFor(adapter, egress),
        clientFor: (tenant, token) => new Zarel({ runtimeBaseUrl: config.runtimeOrigin, runtimeToken: token, fetch: hostPinnedStreamingFetch(tenantHostBesidePlatform(`platform.${config.baseDomain}`, tenant) ?? '') }).runtime.payments,
        now: () => new Date(),
        log: stdoutLog,
    });

    await new Promise<void>((resolve, reject) => {
        edge.server.once('error', reject);
        edge.server.listen(config.webhookPort, resolve);
    });
    edge.supervisor.start();
    stdoutLog('edge_started', { events: adapters.size });

    const stop = (): void => {
        edge.supervisor.stop();
        edge.server.close(() => process.exit(0));
        edge.server.closeAllConnections();
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
}
