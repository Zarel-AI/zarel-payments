// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * Exact arithmetic over the port's decimal strings, at the four fractional digits the port admits.
 * A float would round a sum of lines; a scaled integer does not.
 */

const SCALE = 4;
const FACTOR = BigInt(10) ** BigInt(SCALE);

export function toUnits(decimal: string): bigint {
    const [whole = '0', fraction = ''] = decimal.split('.');
    return BigInt(whole) * FACTOR + BigInt(fraction.padEnd(SCALE, '0'));
}

export function fromUnits(units: bigint): string {
    const whole = units / FACTOR;
    const fraction = (units % FACTOR).toString().padStart(SCALE, '0').replace(/0+$/, '');
    return fraction === '' ? whole.toString() : `${whole}.${fraction}`;
}

export const lineTotal = (quantity: number, unitAmount: string): bigint => BigInt(quantity) * toUnits(unitAmount);
