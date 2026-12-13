// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The edge's configuration, read once from the environment at boot (payments §13).
 *
 * The process is DB-less, so everything it needs is here: custody's address and its own secret, the egress proxy,
 * where a tenant's runtime-api is, and the domain the tenants' hosts live under. A value that is missing or malformed
 * aborts the boot naming the VARIABLE, never its value (a secret is among them).
 */

import { EdgeConfigError, baseDomainOf, httpOrigin, integer, originOf, required, type EdgeEnv } from '@zarel-ai/edge-kit';
import { parseProxyUrl } from '@zarel-ai/egress-http';

export interface EdgeConfig {
    readonly custodyUrl: string;
    readonly custodySecret: string;
    readonly proxyUrl: string;
    /** runtime-api's internal origin on the shard network; each tenant's host rides as the `Host` header. */
    readonly runtimeOrigin: string;
    /** The domain a tenant's host is a label of: `acme.zarel.local` is tenant `acme` under `zarel.local`. */
    readonly baseDomain: string;
    readonly webhookPort: number;
    readonly scopesIntervalMs: number;
    readonly listIntervalMs: number;
    readonly reopenDelayMs: number;
    readonly heartbeatMs: number;
    readonly concurrency: number;
    readonly custodyTimeoutMs: number;
    readonly providerTimeoutMs: number;
    readonly providerMaxBodyBytes: number;
}

/** The port the webhook server listens on unless told: the one nginx, the compose services and the shard's task name. */
export const DEFAULT_WEBHOOK_PORT = 3021;

export function loadEdgeConfig(env: EdgeEnv): EdgeConfig {
    const runtimeOrigin = originOf(env, 'PAYMENTS_EDGE_RUNTIME_URL');
    const baseDomain = baseDomainOf(env);

    const proxyUrl = required(env, 'PAYMENTS_EDGE_EGRESS_PROXY_URL');
    try { parseProxyUrl(proxyUrl); } catch { throw new EdgeConfigError('PAYMENTS_EDGE_EGRESS_PROXY_URL', 'not_a_proxy_url'); }

    return {
        custodyUrl: httpOrigin('EDGE_CUSTODY_URL', required(env, 'EDGE_CUSTODY_URL')),
        custodySecret: required(env, 'EDGE_CUSTODY_PAYMENTS_EDGE_SECRET'),
        proxyUrl,
        runtimeOrigin,
        baseDomain,
        webhookPort: integer(env, 'PAYMENTS_EDGE_WEBHOOK_PORT', DEFAULT_WEBHOOK_PORT, 1, 65535),
        scopesIntervalMs: integer(env, 'PAYMENTS_EDGE_SCOPES_INTERVAL_MS', 30_000, 1_000, 3_600_000),
        listIntervalMs: integer(env, 'PAYMENTS_EDGE_LIST_INTERVAL_MS', 15_000, 1_000, 3_600_000),
        reopenDelayMs: integer(env, 'PAYMENTS_EDGE_REOPEN_DELAY_MS', 5_000, 100, 600_000),
        heartbeatMs: integer(env, 'PAYMENTS_EDGE_HEARTBEAT_MS', 8_000, 500, 60_000),
        concurrency: integer(env, 'PAYMENTS_EDGE_CONCURRENCY', 4, 1, 64),
        custodyTimeoutMs: integer(env, 'PAYMENTS_EDGE_CUSTODY_TIMEOUT_MS', 5_000, 100, 60_000),
        providerTimeoutMs: integer(env, 'PAYMENTS_EDGE_PROVIDER_TIMEOUT_MS', 20_000, 1_000, 120_000),
        providerMaxBodyBytes: integer(env, 'PAYMENTS_EDGE_PROVIDER_MAX_BODY_BYTES', 1_048_576, 1_024, 16_777_216),
    };
}
