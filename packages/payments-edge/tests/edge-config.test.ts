// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import { loadEdgeConfig } from '../src/edge-config';

const ENV = {
    EDGE_CUSTODY_URL: 'http://edge-custody:3016',
    EDGE_CUSTODY_PAYMENTS_EDGE_SECRET: 's3cret-value-that-must-not-leak',
    PAYMENTS_EDGE_EGRESS_PROXY_URL: 'http://egress:3128',
    PAYMENTS_EDGE_RUNTIME_URL: 'http://runtime-api:3001',
    ZAREL_BASE_DOMAIN: 'Zarel.local',
};

describe('the edge reads its configuration once and refuses a boot naming the variable, never the value', () => {
    it('reads a complete environment, with the defaults the lease implies', () => {
        const config = loadEdgeConfig(ENV);
        expect(config).toMatchObject({ baseDomain: 'zarel.local', webhookPort: 3021, concurrency: 4 });
        // A lease is 30 s; a beat under a third of it keeps two missed beats from losing it.
        expect(config.heartbeatMs).toBeLessThanOrEqual(10_000);
    });

    it.each([
        ['EDGE_CUSTODY_URL', undefined], ['EDGE_CUSTODY_PAYMENTS_EDGE_SECRET', ''],
        ['PAYMENTS_EDGE_RUNTIME_URL', 'http://runtime-api:3001/v1'], ['PAYMENTS_EDGE_RUNTIME_URL', 'ftp://runtime-api'],
        ['ZAREL_BASE_DOMAIN', 'localhost'], ['PAYMENTS_EDGE_EGRESS_PROXY_URL', 'http://user:pw@egress:3128'],
        ['EDGE_CUSTODY_URL', 'ftp://custody'], ['PAYMENTS_EDGE_WEBHOOK_PORT', '99999'], ['PAYMENTS_EDGE_CONCURRENCY', '0'],
    ])('refuses %s = %p', (name, value) => {
        const env: Record<string, string | undefined> = { ...ENV, [name]: value };
        const failure = ((): Error | undefined => { try { loadEdgeConfig(env); return undefined; } catch (e) { return e as Error; } })();
        expect(failure).toMatchObject({ variable: name });
        expect(failure?.message).not.toContain('s3cret');
        expect(failure?.message).not.toContain('user:pw');
    });
});
