/**
 * Watch policy constants and resolution. The notification and tool-description
 * text is built from these values, so changing one changes user-visible wording.
 */

export const DEFAULT_TIMEOUT_MS = 10 * 60_000; // 10 min
/** Ends the watch only (the job keeps running). The job TTL of the durable-registry ticket will bound it. */
export const MAX_TIMEOUT_MS = 24 * 60 * 60_000; // 24 h
export const FLUSH_INTERVAL_MS = 2_000; // batch events, notify at most every 2s
export const MAX_EVENTS_PER_NOTICE = 15;
export const MAX_LINE_LENGTH = 500;
export const MAX_PENDING = 200; // drop-oldest cap on buffered lines

/** The watch policy as the tools take it. */
export interface WatchPolicyParams {
	timeout_ms?: number;
	persistent?: boolean;
}

/** A resolved watch policy; `timeoutMs` 0 means no deadline (persistent). */
export interface WatchPolicy {
	timeoutMs: number;
	persistent: boolean;
}

export interface PolicyDefaults {
	defaultMs?: number;
	maxMs?: number;
}

/**
 * `persistent` wins over `timeout_ms`; an absent deadline is the default; above
 * the maximum it is clamped. A deadline of 0 or less is treated as absent — it is
 * only reachable from the Node runtime (pi's schema enforces `minimum: 1000`)
 * and would otherwise arm no timer while reading as a non-persistent policy.
 */
export function resolveWatchPolicy(params: WatchPolicyParams, defaults: PolicyDefaults = {}): WatchPolicy {
	if (params.persistent === true) return { timeoutMs: 0, persistent: true };
	const maxMs = defaults.maxMs ?? MAX_TIMEOUT_MS;
	const requested = params.timeout_ms;
	const timeoutMs = Math.min(requested !== undefined && requested > 0 ? requested : (defaults.defaultMs ?? DEFAULT_TIMEOUT_MS), maxMs);
	return { timeoutMs, persistent: false };
}
