// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * Production's installed set never holds the fake provider, by construction: this package does not
 * depend on it, so a production composition that installs `INSTALLED_PAYMENT_PROVIDERS` resolves no
 * `fake`. A dev or test composition widens the set with it, and only then does it resolve.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { installPaymentProviders, PaymentProviderDescriptorSchema, type PaymentProviderDescriptor } from '@zarel-ai/payment-port';
import { FAKE_PAYMENT_PROVIDER } from '@zarel-ai/payment-fake';
import { INSTALLED_PAYMENT_PROVIDERS } from '../src/installed-providers';

describe('the installed payment providers', () => {
    it('are real providers only: each declares its vendor, and none is the fake', () => {
        for (const d of INSTALLED_PAYMENT_PROVIDERS as readonly unknown[]) {
            const parsed = PaymentProviderDescriptorSchema.parse(d);
            expect(parsed.vendor).toBeDefined();
            expect(parsed.provider).not.toBe(FAKE_PAYMENT_PROVIDER.provider);
        }
    });

    it('resolve no fake in a production composition', () => {
        expect(installPaymentProviders(INSTALLED_PAYMENT_PROVIDERS).resolve(FAKE_PAYMENT_PROVIDER.provider)).toBeUndefined();
    });

    it('resolve the fake once a dev or test composition widens the set with it', () => {
        const dev = installPaymentProviders([...INSTALLED_PAYMENT_PROVIDERS, FAKE_PAYMENT_PROVIDER]);
        expect(dev.resolve(FAKE_PAYMENT_PROVIDER.provider)).toBe(FAKE_PAYMENT_PROVIDER);
        expect(dev.descriptors.map((d) => d.provider)).toEqual([...(INSTALLED_PAYMENT_PROVIDERS as readonly PaymentProviderDescriptor[]).map((d) => d.provider), 'fake']);
    });

    it('are a set this package declares without depending on the fake', () => {
        const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
        expect(Object.keys(manifest.dependencies ?? {})).not.toContain('@zarel-ai/payment-fake');
    });
});
