// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The dev composition's control listener (payments §2): what a payer or the provider does, driven by HTTP.
 * `POST /control/<action>/<provider id>?host=<tenant host>&service=<service>` runs one action of the fake provider and posts the
 * signed webhook it queues to the edge's own webhook server, as the provider would. It lives in `dev/`, never in `src/`.
 */

import { createServer, request, type Server } from 'node:http';
import { FAKE_SIGNATURE_HEADER, type FakePaymentProvider } from '@zarel-ai/payment-fake';
import type { WebhookDelivery } from '@zarel-ai/payment-port';

const ACTIONS = ['pay', 'decline', 'expire', 'renew', 'failRenewal', 'end', 'settleRefund', 'rejectRefund'] as const;
const PATH = /^\/control\/([A-Za-z]+)\/([A-Za-z0-9_.-]{1,128})$/;

export interface ControlOptions {
    readonly provider: FakePaymentProvider;
    /** `http://127.0.0.1:<webhook port>`: the edge's own webhook server. */
    readonly webhookOrigin: string;
}

/** `fetch` drops a `Host` header it is given, and the edge routes by it: so the delivery goes through `node:http`. */
async function postWebhook(url: string, host: string, delivery: WebhookDelivery): Promise<number> {
    const target = new URL(url);
    return await new Promise<number>((resolve, reject) => {
        const req = request({
            host: target.hostname, port: target.port, path: target.pathname, method: 'POST',
            headers: { host, [FAKE_SIGNATURE_HEADER]: delivery.headers[FAKE_SIGNATURE_HEADER] ?? '', 'content-type': 'application/json' },
        }, (reply) => { reply.resume(); resolve(reply.statusCode ?? 502); });
        req.on('error', reject);
        req.end(Buffer.from(delivery.raw_body));
    });
}

export function controlServer(options: ControlOptions): Server {
    return createServer((req, res) => {
        void (async (): Promise<void> => {
            const url = new URL(req.url ?? '/', 'http://control.invalid');
            const match = PATH.exec(url.pathname);
            const host = url.searchParams.get('host');
            const service = url.searchParams.get('service');
            const action = ACTIONS.find((a) => a === match?.[1]);
            if (req.method !== 'POST' || match === null || action === undefined || host === null || service === null) {
                res.statusCode = 404;
                res.end();
                return;
            }
            const delivery: WebhookDelivery = options.provider[action](match[2] ?? '');
            res.statusCode = await postWebhook(`${options.webhookOrigin}/payments/${encodeURIComponent(service)}/webhook`, host, delivery);
            res.end();
        })().catch((error: unknown) => {
            if (!res.headersSent) res.statusCode = 400;
            res.end(error instanceof Error ? error.message : 'failed');
        });
    });
}
