/**
 * Watch policy constants and resolution. The notification and tool-description
 * text is built from these values, so changing one changes user-visible wording.
 */

export const DEFAULT_TIMEOUT_MS = 10 * 60_000; // 10 min
/** Ends the watch only (the job keeps running); a job's deadline is further clamped to the job's TTL. */
export const MAX_TIMEOUT_MS = 24 * 60 * 60_000; // 24 h
/** Job TTL (spec R3, D1): a job is killed this long after its start — the zombie guard, since jobs outlive pi. */
export const DEFAULT_TTL_MS = 24 * 60 * 60_000; // 24 h
export const MIN_TTL_MS = 60_000; // 1 min
export const MAX_TTL_MS = 7 * 24 * 60 * 60_000; // 7 days
export const FLUSH_INTERVAL_MS = 2_000; // debounce: an events notice goes out this long after the last new line
export const MAX_WAIT_MS = 30_000; // … or at most this long after the first pending one, so a continuous stream still notifies
export const MAX_EVENTS_PER_NOTICE = 15;
export const MAX_LINE_LENGTH = 500;
export const MAX_PENDING = 200; // drop-oldest cap on buffered lines

/** The quiet-watch parameters (spec R5), as `monitor` and `monitor_attach` take them. */
export interface QuietPolicyParams {
	/** A JavaScript regular expression (case-sensitive, no flags); only lines matching it become events. */
	notifyOn?: string;
	/** No `events` notices: only exit, deadline, blocked and stalled ones. */
	untilExit?: boolean;
	/** Opt-in stall detection: a `stalled` notice once the job is silent this long. */
	stallMs?: number;
}

/** The watch policy as the tools take it. */
export interface WatchPolicyParams extends QuietPolicyParams {
	timeout_ms?: number;
	persistent?: boolean;
}

/** `monitor`'s `ttl_ms` (spec R3, D11): the job's TTL from its start. */
export interface TtlParams {
	ttl_ms?: number;
}

/**
 * The job's TTL: `ttl_ms` when given (1 min – 7 days, else a tool error like
 * an out-of-range `timeout_ms`), the default 24 h when absent.
 */
export function resolveTtlMs(ttl_ms: number | undefined): number {
	if (ttl_ms === undefined) return DEFAULT_TTL_MS;
	if (!Number.isFinite(ttl_ms) || ttl_ms < MIN_TTL_MS || ttl_ms > MAX_TTL_MS) {
		throw new Error(`ttl_ms must be between ${MIN_TTL_MS} and ${MAX_TTL_MS} ms (1 min – 7 days); got ${JSON.stringify(ttl_ms)}.`);
	}
	return ttl_ms;
}

/** The resolved quiet part of a policy. */
export interface QuietPolicy {
	/** undefined = every line is an event. Case-sensitive, no flags (so the regex is stateless across lines). */
	notifyOn: RegExp | undefined;
	untilExit: boolean;
	/** ms of silence that makes a `stalled` notice; 0 = off (the default, D3: an until-loop is legitimately silent). */
	stallMs: number;
}

/** A resolved watch policy; `timeoutMs` 0 means no deadline (persistent). */
export interface WatchPolicy extends QuietPolicy {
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
	const quiet = resolveQuietPolicy(params); // may throw on an invalid notifyOn, before anything is started
	if (params.persistent === true) return { timeoutMs: 0, persistent: true, ...quiet };
	const maxMs = defaults.maxMs ?? MAX_TIMEOUT_MS;
	const requested = params.timeout_ms;
	const timeoutMs = Math.min(requested !== undefined && requested > 0 ? requested : (defaults.defaultMs ?? DEFAULT_TIMEOUT_MS), maxMs);
	return { timeoutMs, persistent: false, ...quiet };
}

/**
 * The quiet part: `notifyOn` as a real RegExp (an invalid pattern throws —
 * the tools refuse it before starting anything; the empty string is no
 * filter at all, not a regex that matches everything), `untilExit` only when
 * true, `stallMs` only when positive.
 */
export function resolveQuietPolicy(params: QuietPolicyParams): QuietPolicy {
	return {
		notifyOn: params.notifyOn === "" ? undefined : compileNotifyOn(params.notifyOn),
		untilExit: params.untilExit === true,
		stallMs: params.stallMs !== undefined && params.stallMs > 0 ? params.stallMs : 0,
	};
}

/** `notifyOn` as a JavaScript regular expression: case-sensitive, no flags. */
export function compileNotifyOn(pattern: string | undefined): RegExp | undefined {
	if (pattern === undefined) return undefined;
	try {
		return new RegExp(pattern);
	} catch (err) {
		throw new Error(`notifyOn must be a valid JavaScript regular expression (${JSON.stringify(pattern)}: ${err instanceof Error ? err.message : String(err)}).`);
	}
}

/** Whether an output line is an event under the policy — the raw line of either log, before the `[stderr] ` tag. */
export function isEventLine(policy: QuietPolicy, line: string): boolean {
	return policy.notifyOn === undefined || policy.notifyOn.test(line);
}
