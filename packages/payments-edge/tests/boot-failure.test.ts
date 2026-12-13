// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import { logBootFailure } from '../src/boot-failure.js';
import { loadEdgeConfig } from '../src/edge-config.js';

describe('a boot that fails is logged through the chokepoint', () => {
    const lineOf = (error: unknown): string => {
        const written: string[] = [];
        const spy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array): boolean => { written.push(String(chunk)); return true; });
        try { logBootFailure(error); } finally { spy.mockRestore(); }
        return written.join('');
    };

    it('names the refused variable and why, and never its value', () => {
        const failure = ((): unknown => { try { loadEdgeConfig({ PAYMENTS_EDGE_RUNTIME_URL: 'http://user:s3cret@runtime' }); return undefined; } catch (e) { return e; } })();
        const line = lineOf(failure);
        expect(JSON.parse(line)).toEqual({ event: 'edge_boot_failed', cause: 'EdgeConfigError', variable: 'PAYMENTS_EDGE_RUNTIME_URL', reason: 'not_an_http_origin' });
        expect(line).not.toContain('s3cret');
    });

    it('names only the class of any other fault', () => {
        expect(JSON.parse(lineOf(new TypeError('connect to 10.0.0.1 failed')))).toEqual({ event: 'edge_boot_failed', cause: 'TypeError' });
    });
});
