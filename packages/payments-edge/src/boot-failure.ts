// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import { EdgeConfigError } from '@zarel-ai/edge-kit';
import { causeOf, stdoutLog } from './edge-log.js';

/** A boot that failed, through the edge's log chokepoint: a refused variable by name and reason, never its value; anything else by class. */
export function logBootFailure(error: unknown): void {
    stdoutLog('edge_boot_failed', error instanceof EdgeConfigError ? { cause: causeOf(error), variable: error.variable, reason: error.problem } : { cause: causeOf(error) });
}
