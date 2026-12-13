// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nicolas Moreno
/**
 * The edge's one log chokepoint (QI-005): a line is an event NAME from a closed list and fields from a closed
 * list, each a bounded token, so no address and no provider secret can reach a log by construction.
 *
 * Nothing a request carried is ever a field: not a header, a body, a payer, a URL or an error's message. A fault is
 * logged as its class name. A value that is not a short token of letters, digits and `_.:-` is dropped, which also
 * drops anything address-shaped (`@`) and anything that is a key (a secret is longer than a token and has the same
 * characters, so the length bound is what holds it: no field here is one).
 */

import { causeOf, edgeLogger } from '@zarel-ai/edge-kit';

export const EDGE_LOG_EVENTS = [
    'directive_fault', 'discovery_fault', 'resolve_fault', 'reconcile_fault',
    'webhook_refused', 'webhook_fault', 'webhook_applied', 'edge_started', 'edge_boot_failed',
] as const;
export type EdgeLogEvent = (typeof EDGE_LOG_EVENTS)[number];

export const EDGE_LOG_FIELDS = ['directive', 'service', 'at', 'reason', 'cause', 'status', 'events', 'variable'] as const;
export type EdgeLogField = (typeof EDGE_LOG_FIELDS)[number];

export type EdgeLogFields = { readonly [K in EdgeLogField]?: string | number };

const logger = edgeLogger(EDGE_LOG_EVENTS, EDGE_LOG_FIELDS);

export type EdgeLog = (event: EdgeLogEvent, fields?: EdgeLogFields) => void;

/** The line one event is: JSON, with only the declared fields whose values are tokens. */
export const lineOf: (event: EdgeLogEvent, fields?: EdgeLogFields) => string = logger.lineOf;

/** The log of the running process: one line per event on stdout. */
export const stdoutLog: EdgeLog = logger.stdoutLog;

export { causeOf };
