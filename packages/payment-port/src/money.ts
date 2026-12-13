// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * An amount of money as it crosses the port: a decimal string and its ISO 4217 code, the same pair
 * a Zarel `currency` value carries (`{ amount, currency_code }`).
 *
 * The amount is a STRING, never a number: the runtime computes a total from records, and a binary
 * float would round it on the way to the provider. Each adapter converts the decimal into whatever
 * its provider expects (minor units, a decimal number), knowing that provider's exponent for the code.
 */

import { z } from 'zod';

export const CurrencyCodeSchema = z.string().regex(/^[A-Z]{3}$/, 'an ISO 4217 alphabetic code, upper case');
export type CurrencyCode = z.infer<typeof CurrencyCodeSchema>;

/** A non-negative decimal with at most four fractional digits (ISO 4217's widest exponent). */
export const DecimalAmountSchema = z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d{1,4})?$/, 'a non-negative decimal string, at most four fractional digits');
export type DecimalAmount = z.infer<typeof DecimalAmountSchema>;

export const MoneySchema = z
    .object({
        amount: DecimalAmountSchema,
        currency_code: CurrencyCodeSchema,
    })
    .strict();
export type Money = z.infer<typeof MoneySchema>;

/**
 * Amounts are summed as integers of ten-thousandths — ISO 4217's widest exponent, the four fractional
 * digits `DecimalAmountSchema` admits — so no binary float rounds a total, a ceiling or a refund's sum.
 */
export const UNITS_PER_WHOLE = 10_000n;

/**
 * An amount as ten-thousandths: the port's decimal string, or a `currency`'s stored JSON number, whose
 * shortest spelling (`String`) is the amount stored. `null` for anything that is no amount the port
 * carries: negative, a fifth fractional digit, not finite.
 */
export function unitsOfAmount(amount: string | number): bigint | null {
    const text = typeof amount === 'number' ? (Number.isFinite(amount) ? String(amount) : '') : amount;
    const match = /^(0|[1-9]\d*)(?:\.(\d{1,4}))?$/.exec(text);
    if (match === null) return null;
    return BigInt(match[1] ?? '0') * UNITS_PER_WHOLE + BigInt((match[2] ?? '').padEnd(4, '0'));
}

/** Non-negative ten-thousandths as the port's decimal string, without trailing fractional zeros. */
export function decimalOfUnits(units: bigint): DecimalAmount {
    const fraction = (units % UNITS_PER_WHOLE).toString().padStart(4, '0').replace(/0+$/, '');
    return fraction === '' ? (units / UNITS_PER_WHOLE).toString() : `${units / UNITS_PER_WHOLE}.${fraction}`;
}

/**
 * Ten-thousandths rounded half-even (a tie goes to the even digit) to `exponent` fractional digits, a
 * currency's own minor unit as its provider declares it: the ONE rounding of a priced amount, so no adapter
 * rounds. `exponent` is an integer from 0 to 4; the answer is still in ten-thousandths.
 */
export function roundUnitsToExponent(units: bigint, exponent: number): bigint {
    if (!Number.isInteger(exponent) || exponent < 0 || exponent > 4) throw new RangeError('an exponent is an integer from 0 to 4');
    const step = 10n ** BigInt(4 - exponent);
    if (step === 1n) return units;
    const quotient = units / step;
    const remainder = units % step;
    const half = step / 2n;
    const up = remainder > half || (remainder === half && quotient % 2n === 1n);
    return (up ? quotient + 1n : quotient) * step;
}
