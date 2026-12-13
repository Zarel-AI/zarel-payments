// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FakePaymentProvider } from '@zarel-ai/payment-fake';
import { controlServer } from '../dev/control.js';

const listen = (server: Server): Promise<number> => new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)); });
const close = (server: Server): Promise<void> => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });

describe('the dev control listener', () => {
    const provider = new FakePaymentProvider({ apiKey: 'k', webhookSecret: 's', now: (): Date => new Date('2026-01-01T00:00:00Z') });
    const posted: string[] = [];
    const hosts: Array<string | undefined> = [];
    const sink = createServer((req, res): void => { posted.push(req.url ?? ''); hosts.push(req.headers.host); req.resume(); res.statusCode = 200; res.end(); });
    let control: Server;
    let base = '';
    beforeAll(async () => {
        const sinkPort = await listen(sink);
        control = controlServer({ provider, webhookOrigin: `http://127.0.0.1:${sinkPort}` });
        base = `http://127.0.0.1:${await listen(control)}`;
    });
    afterAll(async () => { await close(control); await close(sink); });

    it('refuses what is not a known action with a tenant host and a service', async () => {
        expect((await fetch(`${base}/control/nothing/x?host=a&service=s`, { method: 'POST' })).status).toBe(404);
        expect((await fetch(`${base}/control/pay/x`, { method: 'POST' })).status).toBe(404);
        expect((await fetch(`${base}/control/pay/x?host=a&service=s`)).status).toBe(404);
    });

    it('answers 400 for a payment that is not open and posts nothing', async () => {
        expect((await fetch(`${base}/control/pay/missing?host=a.zarel.local&service=s`, { method: 'POST' })).status).toBe(400);
        expect(posted).toHaveLength(0);
    });

    it('posts a paid checkout\'s signed webhook to the edge under the tenant host it was given', async () => {
        const created = await provider.send({
            method: 'POST', url: 'https://fake-payments.invalid/v1/payments', headers: { authorization: 'Bearer k', 'idempotency-key': 'one' },
            body: JSON.stringify({ reference: 'one', currency_code: 'USD', lines: [{ description: 'd', quantity: 1, unit_amount: '1.00' }], expires_at: '2027-01-01T00:00:00Z' }),
        } as never);
        const id = (JSON.parse(String(created.body)) as { id?: string }).id ?? '';
        expect((await fetch(`${base}/control/pay/${id}?host=a.zarel.local&service=s`, { method: 'POST' })).status).toBe(200);
        expect(posted).toEqual(['/payments/s/webhook']);
        expect(hosts).toEqual(['a.zarel.local']);
    });
});
