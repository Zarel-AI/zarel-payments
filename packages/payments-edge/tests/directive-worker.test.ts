// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import { ZarelAPIError } from '@zarel-ai/sdk';
import type { PaymentClaimableDirective, PaymentDirectiveClaim, PaymentDirectiveReport } from '@zarel-ai/sdk';
import { DirectiveWorker, type DirectiveSteps, type WorkerFault } from '../src/directive-worker';

const ID = '11111111-1111-4111-8111-111111111111';
const LEASE = '22222222-2222-4222-8222-222222222222';

const listed = (id: string): PaymentClaimableDirective => ({
    id, service: 'shop', kind: 'checkout', status: 'pending', transaction_id: 1, subscription_id: null, request: {}, attempts: 0,
});
const claimed = (id: string): PaymentDirectiveClaim => ({ ...listed(id), status: 'claimed', attempts: 1, lease_token: LEASE });
const conflict = (): ZarelAPIError => new ZarelAPIError(409, 'conflict', 'lease_lost', 'not held');
const step = (id: string): { id: string; status: 'claimed' } => ({ id, status: 'claimed' });

interface Harness {
    readonly worker: DirectiveWorker;
    readonly calls: string[];
    readonly faults: Array<[WorkerFault, string]>;
    readonly steps: { [K in keyof DirectiveSteps]: jest.Mock };
    readonly execute: jest.Mock;
}

function harness(over: Partial<{ [K in keyof DirectiveSteps]: jest.Mock }> = {}, execute?: jest.Mock, heartbeatMs = 10_000): Harness {
    const calls: string[] = [];
    const faults: Array<[WorkerFault, string]> = [];
    const steps = {
        claim: over.claim ?? jest.fn(async (id: string) => { calls.push('claim'); return claimed(id); }),
        heartbeat: over.heartbeat ?? jest.fn(async (id: string) => { calls.push('heartbeat'); return step(id); }),
        markSending: over.markSending ?? jest.fn(async (id: string) => { calls.push('sending'); return step(id); }),
        report: over.report ?? jest.fn(async (id: string) => { calls.push('report'); return step(id); }),
    };
    const run = execute ?? jest.fn(async (): Promise<PaymentDirectiveReport> => { calls.push('provider'); return { status: 'accepted', provider_ref: 'ref_1' }; });
    const worker = new DirectiveWorker({ steps, execute: run, onFault: (f, id): void => { faults.push([f, id]); }, heartbeatMs, concurrency: 2 });
    return { worker, calls, faults, steps, execute: run };
}

describe('the directive worker', () => {
    beforeEach(() => { jest.useFakeTimers(); });
    afterEach(() => { jest.useRealTimers(); });

    it('claims, marks sending, calls the provider, then reports — in that order', async () => {
        const h = harness();
        await expect(h.worker.work(ID)).resolves.toEqual({ kind: 'reported', status: 'accepted' });
        expect(h.calls).toEqual(['claim', 'sending', 'provider', 'report']);
        expect(h.steps.report).toHaveBeenCalledWith(ID, LEASE, { status: 'accepted', provider_ref: 'ref_1' });
    });

    it('QI-002: never calls the provider when `sending` is refused for the lease', async () => {
        const h = harness({ markSending: jest.fn(async () => { throw conflict(); }) });
        await expect(h.worker.work(ID)).resolves.toEqual({ kind: 'lease_lost', at: 'sending' });
        expect(h.execute).not.toHaveBeenCalled();
        expect(h.steps.report).not.toHaveBeenCalled();
    });

    it('QI-002: never calls the provider when `sending` fails for any other reason either', async () => {
        const h = harness({ markSending: jest.fn(async () => { throw new Error('connection reset'); }) });
        await expect(h.worker.work(ID)).resolves.toEqual({ kind: 'faulted', at: 'sending' });
        expect(h.execute).not.toHaveBeenCalled();
        expect(h.faults).toEqual([['sending', ID]]);
    });

    it('touches nothing when another claim holds the directive', async () => {
        const h = harness({ claim: jest.fn(async () => { throw conflict(); }) });
        await expect(h.worker.work(ID)).resolves.toEqual({ kind: 'lease_lost', at: 'claim' });
        expect(h.steps.markSending).not.toHaveBeenCalled();
        expect(h.faults).toEqual([]);
    });

    it('reports `unknown`, never a refusal, when the call throws', async () => {
        const h = harness({}, jest.fn(async () => { throw new Error('socket hang up'); }));
        await expect(h.worker.work(ID)).resolves.toEqual({ kind: 'reported', status: 'unknown' });
        expect(h.steps.report).toHaveBeenCalledWith(ID, LEASE, { status: 'unknown' });
        expect(h.faults).toEqual([['execute', ID]]);
    });

    it('stops without reporting when the report finds the lease lost', async () => {
        const h = harness({ report: jest.fn(async () => { throw conflict(); }) });
        await expect(h.worker.work(ID)).resolves.toEqual({ kind: 'lease_lost', at: 'report' });
        expect(h.faults).toEqual([]);
    });

    it('leaves a report that failed for another reason to the lease expiry, and says so', async () => {
        const h = harness({ report: jest.fn(async () => { throw new Error('503'); }) });
        await expect(h.worker.work(ID)).resolves.toEqual({ kind: 'faulted', at: 'report' });
        expect(h.faults).toEqual([['report', ID]]);
    });

    it('renews the lease while the call is in flight, and stops renewing once it ends', async () => {
        let finish: (r: PaymentDirectiveReport) => void = () => undefined;
        const h = harness({}, jest.fn(() => new Promise<PaymentDirectiveReport>((resolve) => { finish = resolve; })), 1_000);
        const done = h.worker.work(ID);
        await jest.advanceTimersByTimeAsync(3_500);
        expect(h.steps.heartbeat).toHaveBeenCalledTimes(3);
        expect(h.steps.heartbeat).toHaveBeenCalledWith(ID, LEASE);
        finish({ status: 'refused', refusal_code: 'card_declined' });
        await expect(done).resolves.toEqual({ kind: 'reported', status: 'refused' });
        await jest.advanceTimersByTimeAsync(5_000);
        expect(h.steps.heartbeat).toHaveBeenCalledTimes(3);
    });

    it('does not report a call whose lease was lost under it, and aborts the call', async () => {
        let signal: AbortSignal | undefined;
        let finish: (r: PaymentDirectiveReport) => void = () => undefined;
        const execute = jest.fn((_c: PaymentDirectiveClaim, s: AbortSignal) => { signal = s; return new Promise<PaymentDirectiveReport>((resolve) => { finish = resolve; }); });
        const h = harness({ heartbeat: jest.fn(async () => { throw conflict(); }) }, execute, 1_000);
        const done = h.worker.work(ID);
        await jest.advanceTimersByTimeAsync(1_500);
        expect(signal?.aborted).toBe(true);
        finish({ status: 'accepted', provider_ref: 'ref_1' });
        await expect(done).resolves.toEqual({ kind: 'lease_lost', at: 'heartbeat' });
        expect(h.steps.report).not.toHaveBeenCalled();
    });

    it('a heartbeat that fails for another reason is a fault, not a lost lease', async () => {
        let finish: (r: PaymentDirectiveReport) => void = () => undefined;
        const h = harness({ heartbeat: jest.fn(async () => { throw new Error('503'); }) }, jest.fn(() => new Promise<PaymentDirectiveReport>((resolve) => { finish = resolve; })), 1_000);
        const done = h.worker.work(ID);
        await jest.advanceTimersByTimeAsync(1_500);
        finish({ status: 'accepted', provider_ref: 'ref_1' });
        await expect(done).resolves.toEqual({ kind: 'reported', status: 'accepted' });
        expect(h.faults).toEqual([['heartbeat', ID]]);
    });

    it('works a directive once when a list that still shows it arrives mid-work, within the concurrency bound', async () => {
        let finish: (r: PaymentDirectiveReport) => void = () => undefined;
        const h = harness({}, jest.fn(() => new Promise<PaymentDirectiveReport>((resolve) => { finish = resolve; })));
        const first = h.worker.take([listed(ID)]);
        await jest.advanceTimersByTimeAsync(0);
        await h.worker.take([listed(ID)]);
        expect(h.steps.claim).toHaveBeenCalledTimes(1);
        finish({ status: 'accepted', provider_ref: 'ref_1' });
        await first;
    });

    it('never works more than `concurrency` directives at once', async () => {
        let live = 0;
        let peak = 0;
        const execute = jest.fn(async (): Promise<PaymentDirectiveReport> => {
            live++; peak = Math.max(peak, live);
            await new Promise((r) => setTimeout(r, 10));
            live--;
            return { status: 'accepted', provider_ref: 'ref_1' };
        });
        const ids = ['a', 'b', 'c', 'd', 'e'].map((c) => c.repeat(8) + '-1111-4111-8111-111111111111');
        const h = harness({}, execute);
        const all = h.worker.take(ids.map(listed));
        await jest.advanceTimersByTimeAsync(100);
        await all;
        expect(execute).toHaveBeenCalledTimes(5);
        expect(peak).toBe(2);
    });
});
