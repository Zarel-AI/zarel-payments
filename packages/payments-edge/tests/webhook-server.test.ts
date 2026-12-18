// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * QI-003 and QI-004 over the fake provider and a real HTTP listener: a signed delivery is applied and answered
 * 2xx only after the door committed it; unsigned, forged and stale deliveries are refused before any other work; and
 * what the runtime is told is what the provider says, never the body.
 */
import type { AddressInfo } from 'node:net';
import { request as httpRequest, type Server } from 'node:http';
import { createFakePaymentAdapter, FAKE_SIGNATURE_HEADER, FakePaymentProvider, signFakeWebhook } from '@zarel-ai/payment-fake';
import type { NormalizedPaymentEvent, WebhookDelivery } from '@zarel-ai/payment-port';
import { lineOf } from '../src/edge-log';
import { MAX_WEBHOOK_BODY_BYTES, webhookServer } from '../src/webhook-server';

const API_KEY = 'sk_test_fake_0001';
const SECRET = 'whsec_fake_0001';
const NOW = new Date('2026-12-01T10:00:00.000Z');
const HOST = 'acme.zarel.local';

interface Rig {
    server: Server;
    url: string;
    provider: FakePaymentProvider;
    applied: NormalizedPaymentEvent[];
    logs: string[];
    custodyAsked: number;
    deliver: (delivery: WebhookDelivery, over?: { host?: string; path?: string }) => Promise<number>;
    ref: string;
}

const rigs: Rig[] = [];
afterEach(() => { for (const r of rigs.splice(0)) { r.server.closeAllConnections(); r.server.close(); } });

async function rig(options: { apply?: (event: NormalizedPaymentEvent) => Promise<unknown>; now?: Date } = {}): Promise<Rig> {
    const provider = new FakePaymentProvider({ apiKey: API_KEY, webhookSecret: SECRET, now: (): Date => NOW });
    const adapter = createFakePaymentAdapter();
    const opened = await adapter.createCheckout({ http: provider, api_key: API_KEY }, {
        idempotency_key: 'checkout-key-0001', currency_code: 'USD', lines: [{ description: 'Pizza', quantity: 1, unit_amount: '25.5' }],
        payer: {}, return_url: 'https://acme.zarel.local', expires_at: '2099-01-01T00:00:00.000Z',
    });
    if (opened.status !== 'accepted') throw new Error('the rig could not open a checkout');
    const applied: NormalizedPaymentEvent[] = [];
    const logs: string[] = [];
    const state = { custodyAsked: 0 };
    const server = webhookServer({
        custody: { webhookSecrets: async () => { state.custodyAsked += 1; return { service: 'cobros', provider: 'fake', api_key: API_KEY, webhook_signing_secret: SECRET }; } },
        adapters: new Map([['fake', adapter]]),
        httpOf: () => provider,
        scopeOf: (host, service) => (host === HOST && service === 'cobros' ? { tenant: 'acme', service, credential: 'a.b.c' } : undefined),
        apply: async (_scope, event): Promise<void> => { await (options.apply ?? ((e): Promise<unknown> => { applied.push(e); return Promise.resolve(); }))(event); },
        now: () => options.now ?? NOW,
        log: (event, fields) => logs.push(lineOf(event, fields)),
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const r: Rig = {
        server, url, provider, applied, logs, ref: opened.value.provider_ref,
        get custodyAsked() { return state.custodyAsked; },
        deliver: async (delivery, over = {}) => await new Promise<number>((resolve, reject) => {
            // `fetch` does not let a caller set `Host`, which is what names the tenant here.
            const req = httpRequest(`${url}${over.path ?? '/payments/cobros/webhook'}`, { method: 'POST', headers: { ...delivery.headers, host: over.host ?? HOST } }, (res) => {
                res.resume();
                res.on('end', () => resolve(res.statusCode ?? 0));
            });
            req.on('error', reject);
            req.end(Buffer.from(delivery.raw_body));
        }),
    };
    rigs.push(r);
    return r;
}

const signed = (body: string, secret = SECRET, at = NOW): WebhookDelivery => {
    const raw = new TextEncoder().encode(body);
    return { raw_body: raw, headers: { [FAKE_SIGNATURE_HEADER]: signFakeWebhook(secret, Math.floor(at.getTime() / 1000), raw) } };
};

describe('the webhook surface answers 2xx only for a delivery it verified and the runtime committed', () => {
    it('applies the events the provider reports for a signed delivery, and answers 200 after the door answered', async () => {
        const r = await rig();
        const delivery = r.provider.pay(r.ref);
        expect(await r.deliver(delivery)).toBe(200);
        expect(r.applied).toEqual([expect.objectContaining({ type: 'payment.succeeded', provider_ref: r.ref, amount: { amount: '25.5', currency_code: 'USD' } })]);
    });

    it('refuses an unsigned, a forged, an unreadable and a stale delivery with 401, before any provider read or door call', async () => {
        const r = await rig();
        const good = r.provider.pay(r.ref);
        const body = new TextDecoder().decode(good.raw_body);
        const stale = rig({ now: new Date(NOW.getTime() + 3_600_000) });
        for (const bad of [
            { raw_body: good.raw_body, headers: {} },
            signed(body, 'whsec_attacker'),
            { raw_body: good.raw_body, headers: { [FAKE_SIGNATURE_HEADER]: 't=abc,v1=00' } },
        ]) expect(await r.deliver(bad)).toBe(401);
        const late = await stale;
        expect(await late.deliver(late.provider.pay(late.ref))).toBe(401);
        expect(r.applied).toEqual([]);
        expect(late.applied).toEqual([]);
    });

    it('never tells the runtime what the body says: a signed body naming an amount is read back from the provider', async () => {
        const r = await rig();
        const delivery = r.provider.pay(r.ref);
        const forged = signed(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(delivery.raw_body)) as object, amount: '0.01', status: 'failed' }));
        expect(await r.deliver(forged)).toBe(200);
        expect(r.applied).toHaveLength(1);
        expect(r.applied[0]).toMatchObject({ type: 'payment.succeeded', amount: { amount: '25.5', currency_code: 'USD' } });
    });

    it('answers non-2xx while the door has not committed, so the provider sends the delivery again', async () => {
        let fail = true;
        const applied: NormalizedPaymentEvent[] = [];
        const r = await rig({ apply: async (e) => { if (fail) throw new Error('503 from the runtime'); applied.push(e); } });
        const delivery = r.provider.pay(r.ref);
        expect(await r.deliver(delivery)).toBe(503);
        fail = false;
        expect(await r.deliver(delivery)).toBe(200);
        expect(applied).toHaveLength(1);
    });

    it('does not answer before the door does', async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const r = await rig({ apply: async () => { await gate; } });
        let answered = false;
        const pending = r.deliver(r.provider.pay(r.ref)).then((status) => { answered = true; return status; });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(answered).toBe(false);
        release();
        expect(await pending).toBe(200);
    });

    it('answers an oversize body 413, which the sender receives, and asks custody for nothing', async () => {
        const r = await rig();
        const huge = { raw_body: new Uint8Array(MAX_WEBHOOK_BODY_BYTES + 1024), headers: {} };
        expect(await r.deliver(huge)).toBe(413);
        expect(r.custodyAsked).toBe(0);
    });

    it('answers 404 for a host or a service it does not work, asking custody for nothing', async () => {
        const r = await rig();
        const delivery = r.provider.pay(r.ref);
        expect(await r.deliver(delivery, { host: 'other.zarel.local' })).toBe(404);
        expect(await r.deliver(delivery, { path: '/payments/other/webhook' })).toBe(404);
        expect(await r.deliver(delivery, { path: '/elsewhere' })).toBe(404);
        expect(r.custodyAsked).toBe(0);
    });

    it('logs no address, no body and no secret: a refusal is its service and reason', async () => {
        const r = await rig();
        await r.deliver({ raw_body: new TextEncoder().encode('{"payer":"buyer@acme.test"}'), headers: {} });
        await r.deliver(r.provider.pay(r.ref));
        const text = r.logs.join('\n');
        expect(r.logs).toEqual([
            '{"event":"webhook_refused","service":"cobros","reason":"missing_signature"}',
            '{"event":"webhook_applied","service":"cobros","events":1}',
        ]);
        for (const secret of ['buyer@acme.test', SECRET, API_KEY, 'a.b.c']) expect(text).not.toContain(secret);
    });
});
