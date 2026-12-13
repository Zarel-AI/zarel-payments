#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
import { logBootFailure } from './boot-failure.js';
import { INSTALLED_PAYMENT_ADAPTERS } from './installed-adapters.js';
import { main } from './main.js';

main(INSTALLED_PAYMENT_ADAPTERS).catch((error: unknown) => {
    logBootFailure(error);
    process.exit(1);
});
