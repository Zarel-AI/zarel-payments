// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * How the fake provider signs a webhook: `x-fake-signature: t=<unix seconds>,v1=<hex>`, where the
 * hex is HMAC-SHA256 under the webhook secret of `<t>.<raw body>`. The timestamp is inside what is
 * signed, so a replay cannot move it.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export const FAKE_SIGNATURE_HEADER = 'x-fake-signature';

const digest = (secret: string, timestamp: number, body: Uint8Array): Buffer =>
    createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();

export function signFakeWebhook(secret: string, timestamp: number, body: Uint8Array): string {
    return `t=${timestamp},v1=${digest(secret, timestamp, body).toString('hex')}`;
}

export type SignatureCheck = 'ok' | 'malformed' | 'bad_signature';

/** Parse the header and compare in constant time; the timestamp it carries is returned for the replay check. */
export function checkFakeSignature(header: string, secret: string, body: Uint8Array): { readonly check: SignatureCheck; readonly timestamp?: number } {
    const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
    const [, seconds, hex] = m ?? [];
    if (seconds === undefined || hex === undefined) return { check: 'malformed' };
    const timestamp = Number(seconds);
    const given = Buffer.from(hex, 'hex');
    const expected = digest(secret, timestamp, body);
    return { check: timingSafeEqual(given, expected) ? 'ok' : 'bad_signature', timestamp };
}
