// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The composition: a pair custody lists is served (its credential held, its discovery running), the webhook
 * finds a pair by Host and path alone, and a host or service the edge does not serve is no pair of its own.
 */
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createFakePaymentAdapter, FakePaymentProvider } from '@zarel-ai/payment-fake';
import { loadEdgeConfig } from '../src/edge-config';
import { composeEdge, type PairClient } from '../src/edge-runtime';

const config = loadEdgeConfig({
    EDGE_CUSTODY_URL: 'http://custody:1', EDGE_CUSTODY_PAYMENTS_EDGE_SECRET: 's', PAYMENTS_EDGE_EGRESS_PROXY_URL: 'http://egress:3128',
    PAYMENTS_EDGE_RUNTIME_URL: 'http://runtime', ZAREL_BASE_DOMAIN: 'zarel.local',
    PAYMENTS_EDGE_SCOPES_INTERVAL_MS: '3600000', PAYMENTS_EDGE_LIST_INTERVAL_MS: '3600000',
});

interface EdgeRig {
    readonly edge: ReturnType<typeof composeEdge>;
    readonly listed: string[];
    readonly asked: string[];
    readonly logs: string[];
}

function rig(): EdgeRig {
    const listed: string[] = [];
    const asked: string[] = [];
    const logs: string[] = [];
    const provider = new FakePaymentProvider({ apiKey: 'sk', webhookSecret: 'wh', now: (): Date => new Date('2026-12-01T10:00:00.000Z') });
    const edge = composeEdge({
        config,
        custody: {
            scopes: async () => [{ tenant: 'acme', service: 'cobros' }],
            edgeCredential: async () => ({ credential: 'edge.cred.1', expires_at: '2099-01-01T00:00:00.000Z' }),
            directiveKey: async () => { throw new Error('unused'); },
            webhookSecrets: async (input) => { asked.push(`${input.tenant}/${input.service}/${input.credential}`); return { service: input.service, provider: 'fake', api_key: 'sk', webhook_signing_secret: 'wh' }; },
        },
        adapters: new Map([['fake', createFakePaymentAdapter()]]),
        httpOf: () => provider,
        clientFor: (tenant, token) => ({
            directives: {
                list: async () => { await token(); listed.push(tenant); return { directives: [] }; },
                stream: (): { close: () => void } => ({ close: (): void => undefined }),
            } as unknown as PairClient['directives'],
            events: { apply: async () => ({}) } as unknown as PairClient['events'],
        }),
        now: () => new Date('2026-12-01T10:00:00.000Z'),
        log: (event, fields) => { logs.push(JSON.stringify({ event, ...fields })); },
    });
    return { edge, listed, asked, logs };
}

// `fetch` refuses a `Host` header of its own, so the request is made with `node:http`.
const post = async (port: number, host: string, path: string): Promise<number> => await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers: { host } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', reject);
    req.end('{}');
});

describe('the edge composes one discovery per listed pair and one webhook server over all of them', () => {
    it('serves the listed pair under its own credential, and routes a webhook by Host and service', async () => {
        const { edge, listed, asked } = rig();
        await new Promise<void>((r) => edge.server.listen(0, '127.0.0.1', r));
        const port = (edge.server.address() as AddressInfo).port;
        try {
            // Before the first read nothing is served: the host is not a pair's.
            expect(await post(port, 'acme.zarel.local', '/payments/cobros/webhook')).toBe(404);
            edge.supervisor.start();
            await edge.supervisor.refresh();
            await new Promise((r) => setImmediate(r));
            expect(edge.supervisor.served()).toEqual(['acme/cobros']);
            expect(listed).toEqual(['acme']);
            // Served pair, unsigned delivery: custody is asked under the pair's credential and the signature refuses it.
            expect(await post(port, 'acme.zarel.local', '/payments/cobros/webhook')).toBe(401);
            expect(asked).toEqual(['acme/cobros/edge.cred.1']);
            // Another tenant, another service, a host that is no tenant's: no pair, and custody is not asked.
            for (const [host, path] of [['beta.zarel.local', '/payments/cobros/webhook'], ['acme.zarel.local', '/payments/pagos/webhook'], ['evil.test', '/payments/cobros/webhook']] as const) {
                expect(await post(port, host, path)).toBe(404);
            }
            expect(asked).toHaveLength(1);
        } finally {
            edge.supervisor.stop();
            edge.server.closeAllConnections();
            edge.server.close();
        }
    });

    it('stops serving a pair custody no longer lists: its webhook is no pair\'s', async () => {
        const { edge } = rig();
        await new Promise<void>((r) => edge.server.listen(0, '127.0.0.1', r));
        const port = (edge.server.address() as AddressInfo).port;
        try {
            edge.supervisor.start();
            await edge.supervisor.refresh();
            await new Promise((r) => setImmediate(r));
            expect(await post(port, 'acme.zarel.local', '/payments/cobros/webhook')).toBe(401);
            edge.supervisor.stop();
            expect(await post(port, 'acme.zarel.local', '/payments/cobros/webhook')).toBe(404);
        } finally {
            edge.server.closeAllConnections();
            edge.server.close();
        }
    });
});
