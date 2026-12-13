// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The edge's client of custody's `/internal/payments/edge/*` (payments §11): where it asks for the
 * provider's API key for a directive it holds `sending`, and for its own `payments` credential for a service.
 *
 * Custody answers a key only while runtime-api says the lease holds, and every refusal hands out nothing. This client
 * keeps nothing: an answer is returned to its caller, and the caller's call is the only place it lives. A secret is
 * never in an error's message, and a refusal is told by custody's own status and code, never by guessing.
 */

import { custodyPost, type EdgeCredential } from '@zarel-ai/edge-kit';

export interface CustodyClientOptions {
    /** `http://host:port` of edge-custody on the stack's network. */
    readonly baseUrl: string;
    /** The edge's own secret, which opens these routes and nothing else of custody. */
    readonly secret: string;
    readonly timeoutMs: number;
}

export interface DirectiveKey {
    readonly service: string;
    readonly provider: string;
    readonly api_key: string;
}

export interface WebhookSecrets {
    readonly service: string;
    readonly provider: string;
    readonly api_key: string;
    readonly webhook_signing_secret: string;
}

/** One `(tenant, service)` pair custody holds the edge's `payments` credential for: names, never a credential. */
export interface EdgeScope {
    readonly tenant: string;
    readonly service: string;
}

/** Why custody handed out nothing. `fault` is any answer custody does not define: no decision was made. */
export type CustodyRefusal = 'lease_lost' | 'credential_refused' | 'not_this_service' | 'credential_not_found' | 'not_found' | 'edge_credential_unavailable' | 'fault';

export class CustodyRefusedError extends Error {
    constructor(readonly refusal: CustodyRefusal, readonly status: number) {
        super('custody handed out nothing');
        this.name = 'CustodyRefusedError';
    }
}

const REFUSALS: ReadonlySet<string> = new Set<CustodyRefusal>(['lease_lost', 'credential_refused', 'not_this_service', 'credential_not_found', 'edge_credential_unavailable']);

export class CustodyClient {
    constructor(private readonly options: CustodyClientOptions) {}

    /** The provider's API key for a directive `sending` under `leaseToken`, for the provider its service declares now. */
    async directiveKey(input: { tenant: string; service: string; credential: string; directiveId: string; leaseToken: string }): Promise<DirectiveKey> {
        const body = await this.post('/internal/payments/edge/directive', {
            tenant: input.tenant, service: input.service, credential: input.credential, directive_id: input.directiveId, lease_token: input.leaseToken,
        });
        const { service, provider, api_key: apiKey } = body;
        if (typeof service !== 'string' || typeof provider !== 'string' || typeof apiKey !== 'string' || apiKey === '') throw new CustodyRefusedError('fault', 200);
        return { service, provider, api_key: apiKey };
    }

    /** The signing secret and the API key of a service's provider, for the read-only query of the payment's real state. */
    async webhookSecrets(input: { tenant: string; service: string; credential: string }): Promise<WebhookSecrets> {
        const body = await this.post('/internal/payments/edge/webhook', { tenant: input.tenant, service: input.service, credential: input.credential });
        const { service, provider, api_key: apiKey, webhook_signing_secret: signing } = body;
        if (typeof service !== 'string' || typeof provider !== 'string' || typeof apiKey !== 'string' || apiKey === '' || typeof signing !== 'string' || signing === '') {
            throw new CustodyRefusedError('fault', 200);
        }
        return { service, provider, api_key: apiKey, webhook_signing_secret: signing };
    }

    /** The edge's own credential for one service, as custody's reconciler last stored it. */
    async edgeCredential(tenant: string, service: string): Promise<EdgeCredential> {
        const body = await this.post('/internal/payments/edge/credential', { tenant, service });
        const { credential, expires_at: expiresAt } = body;
        if (typeof credential !== 'string' || typeof expiresAt !== 'string') throw new CustodyRefusedError('fault', 200);
        return { credential, expires_at: expiresAt };
    }

    /** The `(tenant, service)` pairs custody holds a `payments` credential for: every pair this edge can serve. */
    async scopes(): Promise<readonly EdgeScope[]> {
        const body = await this.post('/internal/payments/edge/scopes', {});
        const { scopes } = body;
        if (!Array.isArray(scopes)) throw new CustodyRefusedError('fault', 200);
        return scopes.map((row: unknown) => {
            const { tenant, service } = (typeof row === 'object' && row !== null ? row : {}) as Record<string, unknown>;
            if (typeof tenant !== 'string' || tenant === '' || typeof service !== 'string' || service === '') throw new CustodyRefusedError('fault', 200);
            return { tenant, service };
        });
    }

    private async post(path: string, payload: Record<string, string>): Promise<Record<string, unknown>> {
        const { status, body: row } = await custodyPost(this.options, path, payload);
        if (status === 200) return row;
        const code = typeof row.error === 'string' ? row.error : '';
        if (code === 'directive_not_found' || code === 'service_not_declared') throw new CustodyRefusedError('not_found', status);
        throw new CustodyRefusedError(REFUSALS.has(code) ? (code as CustodyRefusal) : 'fault', status);
    }
}
