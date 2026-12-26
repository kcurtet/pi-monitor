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

/** The flags `notifyOn` honours in its `/…/flags` spelling — the three honoured; any other letter refuses the pattern like a syntax error. */
export const NOTIFY_ON_FLAGS = "ims";

/** A `notifyOn` that does not compile: the message names the parameter, the pattern as given and the engine's reason (both kept as fields for the tool's `details`). */
export class InvalidNotifyOn extends Error {
	readonly pattern: string;
	readonly reason: string;
	constructor(pattern: string, reason: string) {
		super(`notifyOn must be a valid JavaScript regular expression (${JSON.stringify(pattern)}: ${reason}).`);
		this.pattern = pattern;
		this.reason = reason;
	}
}

/** The details of a refused `notifyOn` (`monitor` and `monitor_attach`): no task was touched. */
export interface PolicyRefusal {
	parameter: "notifyOn";
	pattern: string;
	reason: string;
	/** `monitor_attach` only: the job it was about to re-watch. */
	taskId?: string;
	attached?: false;
}

/** A refused parameter as a tool answers it: the error result, `isError` set (built by `formatInvalidNotifyOn`, `./results.ts`). */
export interface RefusalResult {
	text: string;
	details: PolicyRefusal;
	isError: true;
}

/** The quiet-watch parameters (spec R5), as `monitor` and `monitor_attach` take them. */
export interface QuietPolicyParams {
	/** A JavaScript regular expression, written `tick`, `/tick/` or `/tick/i` (flags `i`, `m`, `s`); only lines matching it become events. */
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
	/** undefined = every line is an event. Flags are at most `i`, `m`, `s` — none that moves `lastIndex`, so the regex is stateless across lines. */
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
 * filter at all, not a regex that matches everything — and neither is an
 * empty literal source, `//`), `untilExit` only when
 * true, `stallMs` only when positive.
 */
export function resolveQuietPolicy(params: QuietPolicyParams): QuietPolicy {
	return {
		notifyOn: params.notifyOn === "" ? undefined : compileNotifyOn(params.notifyOn),
		untilExit: params.untilExit === true,
		stallMs: params.stallMs !== undefined && params.stallMs > 0 ? params.stallMs : 0,
	};
}

/**
 * `notifyOn` as written, into its source and flags — one grammar for the tool parameter, the
 * registry and the details: `tick` is the bare pattern; `/tick/` and `/tick/i` are the literal
 * spelling, a leading `/` closed by the first unescaped `/`, the rest its flags (the
 * delimiters are never part of the regex). A pattern that merely starts with a slash and has no
 * closing one (`/api`) is a bare pattern. An escaped slash inside the literal (`\/`) stays as
 * written: it is the source's own escape. The scanner does not track character classes: a `/`
 * inside one closes the literal too, so `/a[/]b/` is refused (read as the source `a[` carrying
 * the flags `]b/`) — write `\/` there (`/a[\/]b/`).
 */
export function parseNotifyOn(pattern: string): { source: string; flags: string } {
	if (!pattern.startsWith("/")) return { source: pattern, flags: "" };
	const end = closingSlash(pattern);
	if (end === -1) return { source: pattern, flags: "" };
	const flags = pattern.slice(end + 1);
	for (const letter of flags) {
		if (!NOTIFY_ON_FLAGS.includes(letter)) throw new InvalidNotifyOn(pattern, `flags i, m, s are honoured, "${letter}" is not (the pattern runs on every line, so g or y would make it stateful)`);
	}
	return { source: pattern.slice(1, end), flags };
}

/** The index of the first `/` after the leading one that no backslash escapes; -1 when there is none. */
function closingSlash(pattern: string): number {
	for (let i = 1; i < pattern.length; i++) {
		if (pattern[i] === "\\") {
			i++; // the escaped character, whatever it is
			continue;
		}
		if (pattern[i] === "/") return i;
	}
	return -1;
}

/**
 * `notifyOn` as a JavaScript regular expression: `tick`, `/tick/` and `/tick/i` compile to the
 * same source (the last with flag `i`). An invalid pattern throws `InvalidNotifyOn` — the tools
 * turn it into an error result before starting anything. An empty source is no filter: `//` and
 * `//i` resolve like the empty string, not to a regex that matches everything.
 */
export function compileNotifyOn(pattern: string | undefined): RegExp | undefined {
	if (pattern === undefined) return undefined;
	const { source, flags } = parseNotifyOn(pattern);
	if (source === "") return undefined;
	try {
		return flags === "" ? new RegExp(source) : new RegExp(source, flags);
	} catch (err) {
		throw new InvalidNotifyOn(pattern, err instanceof Error ? err.message : String(err));
	}
}

/**
 * A compiled `notifyOn` back as text, in the input grammar: the bare source (`tick`), or
 * `/source/flags` when it has flags (`/tick/i`) — what the registry stores and the details
 * carry. Bare when there are no flags, so a registry written without flags is byte-identical to
 * what an earlier version wrote and reads back as is.
 */
export function notifyOnText(regex: RegExp): string {
	return regex.flags === "" ? regex.source : `/${regex.source}/${regex.flags}`;
}

/** Whether an output line is an event under the policy — the raw line of either log, before the `[stderr] ` tag. */
export function isEventLine(policy: QuietPolicy, line: string): boolean {
	return policy.notifyOn === undefined || policy.notifyOn.test(line);
}
