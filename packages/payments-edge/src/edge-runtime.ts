// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The edge's composition (payments §13): what `main` runs. One discovery and one worker per `(tenant, service)`
 * pair custody holds a credential for, re-read on an interval, and one webhook server for all of them, which finds the
 * pair a delivery is for by its Host (the tenant) and its path (the service).
 *
 * Everything the process reaches is injected: custody, the SDK client of a pair, the adapters, the clock, the log. The
 * edge holds no database credential and reads no environment here — `loadEdgeConfig` did that once.
 */

import type { Server } from 'node:http';
import type { NormalizedPaymentEvent, PaymentAdapter } from '@zarel-ai/payment-port';
import type { PaymentDirectivesResource, PaymentEventsResource } from '@zarel-ai/sdk';
import { CredentialHolder, DirectiveDiscovery, PairSupervisor, tenantOfHost, type RunningPair } from '@zarel-ai/edge-kit';
import type { EdgeCredential } from '@zarel-ai/edge-kit';
import type { CustodyClient, EdgeScope } from './custody-client.js';
import type { EdgeConfig } from './edge-config.js';
import { causeOf, type EdgeLog } from './edge-log.js';
import { directiveExecutor } from './directive-executor.js';
import { directiveReconciler, executorByKind } from './directive-reconciler.js';
import { directiveResolver, type DirectiveScope, type ProviderHttpOf } from './directive-resolver.js';
import type { WebhookScope } from './webhook-handler.js';
import { DirectiveWorker } from './directive-worker.js';
import { webhookServer } from './webhook-server.js';

/** The SDK surface of one pair, built under that pair's own credential. */
export interface PairClient {
    readonly directives: PaymentDirectivesResource;
    readonly events: Pick<PaymentEventsResource, 'apply'>;
}

export interface EdgeRuntimeOptions {
    readonly config: EdgeConfig;
    readonly custody: Pick<CustodyClient, 'scopes' | 'edgeCredential' | 'directiveKey' | 'webhookSecrets'>;
    readonly adapters: ReadonlyMap<string, PaymentAdapter>;
    readonly httpOf: ProviderHttpOf;
    /** The SDK client of `tenant`, asking `token()` for the credential before each request. */
    readonly clientFor: (tenant: string, token: () => Promise<string>) => PairClient;
    readonly now: () => Date;
    readonly log: EdgeLog;
}

export interface EdgeRuntime {
    readonly supervisor: PairSupervisor<EdgeScope>;
    readonly server: Server;
}

interface PairState {
    readonly tenant: string;
    readonly service: string;
    readonly holder: CredentialHolder;
    readonly client: PairClient;
}

/** A credential is renewed by custody 30 days before it ends; asking again a minute early is only for clock skew. */
const RENEW_BEFORE_MS = 60_000;
/** Custody renews a credential and revokes the old one by jti: the edge asks again at least this often. */
const MAX_CREDENTIAL_AGE_MS = 600_000;

/** What a webhook for a started pair is judged under: the pair's own tenant and service, and its credential now. */
function webhookScopeOf(state: { readonly tenant: string; readonly service: string; readonly holder: { current(): string | undefined } } | undefined): WebhookScope | undefined {
    const credential = state?.holder.current();
    return state === undefined || credential === undefined ? undefined : { tenant: state.tenant, service: state.service, credential };
}

/** The identity of a pair: one credential, one discovery and one worker per `(tenant, service)`. */
const pairKey = (pair: EdgeScope): string => `${pair.tenant}/${pair.service}`;

export function composeEdge(options: EdgeRuntimeOptions): EdgeRuntime {
    const { config, custody, log, now } = options;
    const pairs = new Map<string, PairState>();
    const byHostAndService = (host: string, service: string): PairState | undefined => {
        const tenant = tenantOfHost(host, config.baseDomain);
        return tenant === undefined ? undefined : pairs.get(pairKey({ tenant, service }));
    };

    const startPair = (pair: EdgeScope): RunningPair => {
        const holder = new CredentialHolder({ read: async (): Promise<EdgeCredential> => await custody.edgeCredential(pair.tenant, pair.service), now, renewBeforeMs: RENEW_BEFORE_MS, maxAgeMs: MAX_CREDENTIAL_AGE_MS });
        const client = options.clientFor(pair.tenant, () => holder.ensure());
        const state: PairState = { ...pair, holder, client };

        const scopeOf = (): DirectiveScope | undefined => {
            const credential = holder.current();
            return credential === undefined ? undefined : { tenant: pair.tenant, credential };
        };
        const resolve = directiveResolver({ custody, adapters: options.adapters, httpOf: options.httpOf, scopeOf });
        const execute = executorByKind(
            directiveExecutor({ resolve, onResolveFault: (directive, error): void => log('resolve_fault', { directive, service: pair.service, cause: causeOf(error) }) }),
            directiveReconciler({
                resolve,
                ports: { providerStatus: async (id, status) => await client.directives.providerStatus(id, status), apply: async (event) => await client.events.apply(event) },
                now,
                onFault: (directive, error): void => log('reconcile_fault', { directive, service: pair.service, cause: causeOf(error) }),
            }),
        );
        const worker = new DirectiveWorker({
            steps: client.directives,
            execute,
            onFault: (at, directive, error): void => log('directive_fault', { directive, service: pair.service, at, cause: causeOf(error) }),
            heartbeatMs: config.heartbeatMs,
            concurrency: config.concurrency,
        });
        const discovery = new DirectiveDiscovery({
            source: client.directives,
            onDirectives: async (directives): Promise<void> => { await worker.take(directives); },
            onFault: (at, error): void => log('discovery_fault', { service: pair.service, at, cause: causeOf(error) }),
            listIntervalMs: config.listIntervalMs,
            reopenDelayMs: config.reopenDelayMs,
        });
        pairs.set(pairKey(pair), state);
        discovery.start();
        return {
            stop: (): void => {
                discovery.stop();
                pairs.delete(pairKey(pair));
            },
        };
    };

    const supervisor = new PairSupervisor<EdgeScope>({
        keyOf: pairKey,
        scopes: async (): Promise<readonly EdgeScope[]> => await custody.scopes(),
        start: startPair,
        onFault: (at, error): void => log('discovery_fault', { at: `pairs_${at}`, cause: causeOf(error) }),
        intervalMs: config.scopesIntervalMs,
    });

    const server = webhookServer({
        custody,
        adapters: options.adapters,
        httpOf: options.httpOf,
        scopeOf: (host, service): WebhookScope | undefined => webhookScopeOf(byHostAndService(host, service)),
        apply: async (scope: WebhookScope, event: NormalizedPaymentEvent) => {
            // A pair stopped between `scopeOf` and here is a refusal the provider retries, not a guess.
            const state = pairs.get(pairKey(scope));
            if (state === undefined) throw new Error('the pair of this delivery is no longer served');
            return await state.client.events.apply(event);
        },
        now,
        log,
    });

    return { supervisor, server };
}
