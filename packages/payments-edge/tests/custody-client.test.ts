// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PaymentAdapter } from '@zarel-ai/payment-port';
import type { PaymentDirectiveClaim } from '@zarel-ai/sdk';
import { CustodyClient, CustodyRefusedError } from '../src/custody-client';
import { directiveResolver } from '../src/directive-resolver';

const SECRET = 'edge-secret';
const servers: Server[] = [];
afterEach(() => { while (servers.length > 0) { const s = servers.pop(); s?.closeAllConnections(); s?.close(); } });

async function custody(answer: (path: string, body: Record<string, unknown>, auth: string) => [number, unknown]): Promise<{ client: CustodyClient; seen: Array<[string, Record<string, unknown>]> }> {
    const seen: Array<[string, Record<string, unknown>]> = [];
    const server = createServer((req, res) => {
        let raw = '';
        req.on('data', (c: Buffer) => { raw += c.toString(); });
        req.on('end', () => {
            const body = JSON.parse(raw) as Record<string, unknown>;
            seen.push([req.url ?? '', body]);
            const [status, payload] = answer(req.url ?? '', body, req.headers.authorization ?? '');
            res.statusCode = status;
            res.end(JSON.stringify(payload));
        });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    return { client: new CustodyClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, secret: SECRET, timeoutMs: 2000 }), seen };
}

const ASK = { tenant: 'acme', service: 'cobros', credential: 'a.b.c', directiveId: 'd1', leaseToken: 'l1' };

describe('the edge asks custody for a directive\'s key, and holds it for that call alone', () => {
    it('asks under the edge\'s own secret and returns the key and the provider the service declares now', async () => {
        const { client, seen } = await custody((_p, _b, auth) => (auth === `Bearer ${SECRET}` ? [200, { service: 'cobros', provider: 'fake', api_key: 'sk_1' }] : [401, {}]));
        await expect(client.directiveKey(ASK)).resolves.toEqual({ service: 'cobros', provider: 'fake', api_key: 'sk_1' });
        expect(seen).toEqual([['/internal/payments/edge/directive', { tenant: 'acme', service: 'cobros', credential: 'a.b.c', directive_id: 'd1', lease_token: 'l1' }]]);
    });

    it('tells a refusal by custody\'s own code, and any other answer as a fault; no message holds a secret', async () => {
        for (const [status, error, refusal] of [[409, 'lease_lost', 'lease_lost'], [403, 'not_this_service', 'not_this_service'], [404, 'directive_not_found', 'not_found'], [404, 'credential_not_found', 'credential_not_found'], [502, 'oops', 'fault']] as const) {
            const { client } = await custody(() => [status, { error }]);
            const failure = await client.directiveKey(ASK).catch((e: unknown) => e);
            expect(failure).toBeInstanceOf(CustodyRefusedError);
            expect(failure).toMatchObject({ refusal, status });
            expect(String((failure as Error).message)).not.toContain('a.b.c');
        }
    });

    it('treats a 200 without a key as a fault, and reads the edge credential', async () => {
        const bad = await custody(() => [200, { service: 'cobros', provider: 'fake' }]);
        await expect(bad.client.directiveKey(ASK)).rejects.toMatchObject({ refusal: 'fault' });
        const ok = await custody(() => [200, { credential: 'x.y.z', expires_at: '2027-01-01T00:00:00.000Z' }]);
        await expect(ok.client.edgeCredential('acme', 'cobros')).resolves.toEqual({ credential: 'x.y.z', expires_at: '2027-01-01T00:00:00.000Z' });
        const gone = await custody(() => [404, { error: 'edge_credential_unavailable' }]);
        await expect(gone.client.edgeCredential('acme', 'cobros')).rejects.toMatchObject({ refusal: 'edge_credential_unavailable' });
    });
});

describe('the resolver builds a call from the key custody hands over', () => {
    const claim = { id: 'd1', service: 'cobros', lease_token: 'l1' } as PaymentDirectiveClaim;
    const adapter = { descriptor: { provider: 'fake' } } as unknown as PaymentAdapter;
    const http = { send: async (): Promise<never> => { throw new Error('unused'); } };
    const make = (key: Promise<{ service: string; provider: string; api_key: string }>, scope = true): ReturnType<typeof directiveResolver> => directiveResolver({
        custody: { directiveKey: async () => await key }, adapters: new Map([['fake', adapter]]), httpOf: () => http,
        scopeOf: () => (scope ? { tenant: 'acme', credential: 'a.b.c' } : undefined),
    });

    it('returns the adapter of the declared provider with a session carrying the key', async () => {
        const context = await make(Promise.resolve({ service: 'cobros', provider: 'fake', api_key: 'sk_1' }))(claim, new AbortController().signal);
        expect(context.adapter).toBe(adapter);
        expect(context.session).toEqual({ http, api_key: 'sk_1' });
    });

    it('fails, calling through no other adapter, for a provider it does not install, a service it does not work, or custody\'s refusal', async () => {
        const signal = new AbortController().signal;
        await expect(make(Promise.resolve({ service: 'cobros', provider: 'other', api_key: 'sk' }))(claim, signal)).rejects.toThrow('installs no adapter');
        await expect(make(Promise.resolve({ service: 'cobros', provider: 'fake', api_key: 'sk' }), false)(claim, signal)).rejects.toThrow('works no directive');
        await expect(make(Promise.reject(new CustodyRefusedError('lease_lost', 409)))(claim, signal)).rejects.toBeInstanceOf(CustodyRefusedError);
    });
});

describe('the edge asks custody which pairs it holds a credential for', () => {
    it('reads names only, under the edge\'s secret, and refuses an answer that is not a list of pairs', async () => {
        const { client, seen } = await custody((_p, _b, auth) => (auth === `Bearer ${SECRET}` ? [200, { scopes: [{ tenant: 'acme', service: 'cobros' }] }] : [401, {}]));
        await expect(client.scopes()).resolves.toEqual([{ tenant: 'acme', service: 'cobros' }]);
        expect(seen).toEqual([['/internal/payments/edge/scopes', {}]]);
        for (const answer of [{}, { scopes: 'x' }, { scopes: [{ tenant: 'acme' }] }, { scopes: [null] }]) {
            const { client: bad } = await custody(() => [200, answer]);
            await expect(bad.scopes()).rejects.toMatchObject({ refusal: 'fault' });
        }
    });
});
