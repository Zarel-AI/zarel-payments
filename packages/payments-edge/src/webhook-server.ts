// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The HTTP face of the webhook handler: `POST /payments/{service}/webhook` on the tenant's own host, and
 * `GET /health` for the container's probe, which nginx never routes here. The body is read raw under a ceiling and never parsed here; the Host header names the tenant.
 */

import type { Server } from 'node:http';
import { webhookDoor } from '@zarel-ai/edge-kit';
import { handleWebhook, type WebhookHandlerOptions } from './webhook-handler.js';

export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

const PATH = /^\/payments\/([a-z][a-z0-9_-]{0,63})\/webhook$/;

export function webhookServer(options: WebhookHandlerOptions): Server {
    return webhookDoor({
        path: PATH,
        maxBodyBytes: MAX_WEBHOOK_BODY_BYTES,
        handle: async (request) => (await handleWebhook(options, { host: request.host, service: request.name, raw_body: request.raw_body, headers: request.headers })).status,
    });
}
