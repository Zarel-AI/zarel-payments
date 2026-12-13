// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * How MercadoPago signs a webhook: `x-signature: ts=<unix>,v1=<hex>`, the hex being HMAC-SHA256 under the application's
 * secret of the manifest `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`, with `data.id` lower-cased when it is
 * alphanumeric. The signature does NOT cover the rest of the body, so nothing else of it is ever believed.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const MERCADOPAGO_SIGNATURE_HEADER = 'x-signature';
export const MERCADOPAGO_REQUEST_ID_HEADER = 'x-request-id';

const manifest = (dataId: string, requestId: string, ts: string): string => `id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`;

export function signMercadoPagoWebhook(secret: string, dataId: string, requestId: string, ts: number): string {
    const v1 = createHmac('sha256', secret).update(manifest(dataId, requestId, String(ts))).digest('hex');
    return `ts=${ts},v1=${v1}`;
}

export type SignatureCheck = 'ok' | 'malformed' | 'bad_signature';

/** Parse the header and compare in constant time; the timestamp it carries comes back, in seconds, for the replay check. */
export function checkMercadoPagoSignature(header: string, secret: string, dataId: string, requestId: string): { readonly check: SignatureCheck; readonly seconds?: number } {
    const m = /^ts=(\d{1,13}),v1=([0-9a-f]{64})$/.exec(header.trim());
    const [, ts, hex] = m ?? [];
    if (ts === undefined || hex === undefined) return { check: 'malformed' };
    const expected = createHmac('sha256', secret).update(manifest(dataId, requestId, ts)).digest();
    const seconds = ts.length > 11 ? Math.floor(Number(ts) / 1000) : Number(ts);
    return { check: timingSafeEqual(Buffer.from(hex, 'hex'), expected) ? 'ok' : 'bad_signature', seconds };
}
