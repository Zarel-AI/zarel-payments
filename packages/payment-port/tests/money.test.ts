// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * Money is summed in ten-thousandths, so a total, a ceiling or a refund's sum is never rounded by a
 * binary float, and both spellings of an amount — the port's string and a `currency`'s stored number —
 * read the same.
 */

import { DecimalAmountSchema, decimalOfUnits, roundUnitsToExponent, unitsOfAmount } from '../src/index.js';

describe('unitsOfAmount and decimalOfUnits', () => {
    it('read the port\'s string and a stored number alike, and write back the port\'s string', () => {
        for (const [amount, units, decimal] of [['0', 0n, '0'], [0.1, 1000n, '0.1'], ['25.2', 252000n, '25.2'], [120.5, 1205000n, '120.5'], ['0.0001', 1n, '0.0001'], [7, 70000n, '7']] as const) {
            expect([amount, unitsOfAmount(amount)]).toEqual([amount, units]);
            expect(decimalOfUnits(units)).toBe(decimal);
            expect(DecimalAmountSchema.safeParse(decimalOfUnits(units)).success).toBe(true);
        }
        // 0.1 + 0.2 in units is 0.3 exactly.
        expect(decimalOfUnits(unitsOfAmount(0.1)! + unitsOfAmount(0.2)!)).toBe('0.3');
    });

    it('answer no amount for what the port does not carry', () => {
        for (const amount of [-1, '-1', 0.00001, '1.00001', Number.NaN, Number.POSITIVE_INFINITY, '01', '1.', '', 'abc', 1e21]) {
            expect([amount, unitsOfAmount(amount)]).toEqual([amount, null]);
        }
    });
});

describe('roundUnitsToExponent', () => {
    const round = (amount: string, exponent: number): string => decimalOfUnits(roundUnitsToExponent(unitsOfAmount(amount)!, exponent));

    it('rounds half-even to the exponent', () => {
        expect(round('10.7393', 2)).toBe('10.74');
        expect(round('0.125', 2)).toBe('0.12');
        expect(round('0.135', 2)).toBe('0.14');
        expect(round('1500.5', 0)).toBe('1500');
        expect(round('1501.5', 0)).toBe('1502');
        expect(round('1.0005', 3)).toBe('1');
        expect(round('1.0015', 3)).toBe('1.002');
        expect(round('0.0001', 0)).toBe('0');
        expect(round('0.5001', 0)).toBe('1');
    });

    it('leaves an amount already at the exponent, and every amount at four digits, as it is', () => {
        expect(round('10.74', 2)).toBe('10.74');
        expect(round('7', 0)).toBe('7');
        expect(round('0.0001', 4)).toBe('0.0001');
        expect(round('12.3456', 4)).toBe('12.3456');
    });

    it('refuses an exponent the port does not carry', () => {
        for (const exponent of [-1, 5, 1.5, Number.NaN]) expect(() => roundUnitsToExponent(1n, exponent)).toThrow(RangeError);
    });
});
