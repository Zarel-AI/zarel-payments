// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * How Stripe signs a webhook (https://docs.stripe.com/webhooks, "Verify webhook signatures manually"):
 * `Stripe-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>…][,v0=…][,secret=…,destination=…,payload=…]`, each `v1` the
 * HMAC-SHA256, under the endpoint's signing secret, of `<t>.<the unmodified request body>`. More than one `v1` appears while a
 * rolled secret is still active; any one matching verifies. `v0` and the debug entries (`secret`, `destination`, `payload`)
 * are not covered by the HMAC and are never read. The signature covers the whole body, so a changed byte is a refusal.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const STRIPE_SIGNATURE_HEADER = 'stripe-signature';

const signedPayload = (ts: string, body: Uint8Array): Buffer => Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), Buffer.from(body)]);

export function signStripeWebhook(secret: string, body: Uint8Array, ts: number): string {
    return `t=${ts},v1=${createHmac('sha256', secret).update(signedPayload(String(ts), body)).digest('hex')}`;
}

export type SignatureCheck = 'ok' | 'malformed' | 'bad_signature';

/** Parse the header and compare every `v1` in constant time; the signed timestamp comes back, in seconds, for the replay check. */
export function checkStripeSignature(header: string, secret: string, body: Uint8Array): { readonly check: SignatureCheck; readonly seconds?: number } {
    let ts: string | undefined;
    const signatures: string[] = [];
    for (const element of header.split(',')) {
        const at = element.indexOf('=');
        if (at < 0) continue;
        const prefix = element.slice(0, at).trim();
        const value = element.slice(at + 1).trim();
        if (prefix === 't' && ts === undefined) ts = value;
        else if (prefix === 'v1') signatures.push(value);
    }
    if (ts === undefined || !/^\d{1,13}$/.test(ts)) return { check: 'malformed' };
    const candidates = signatures.filter((s) => /^[0-9a-f]{64}$/.test(s));
    if (candidates.length === 0) return { check: 'malformed' };
    const expected = createHmac('sha256', secret).update(signedPayload(ts, body)).digest();
    const seconds = Number(ts);
    // Every candidate is compared, so the time taken does not say which one matched.
    const matches = candidates.map((c) => timingSafeEqual(Buffer.from(c, 'hex'), expected));
    return { check: matches.includes(true) ? 'ok' : 'bad_signature', seconds };
}
