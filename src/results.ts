/**
 * The text the model reads from the tools (pure): what `monitor`,
 * `monitor_attach` and `monitor_stop` answer, plus the descriptions and prompt
 * guidelines the glue registers — kept here so `node --test` can read them
 * without loading pi. The runtime fills in the values; these functions and
 * constants only build the strings.
 */

import { questionText } from "./blocked.ts";
import { formatElapsed } from "./footer.ts";
import type { JobOwner } from "./jobs.ts";
import { ownerSuffix } from "./registry.ts";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, InvalidNotifyOn, type RefusalResult, type WatchPolicy } from "./policy.ts";
import type { LogPaths } from "./paths.ts";
import { cwdSuffix } from "./paths.ts";

const seconds = (ms: number) => Math.max(0, Math.round(ms / 1000));

const MINUTES = DEFAULT_TIMEOUT_MS / 60000;
const HOURS = MAX_TIMEOUT_MS / 3_600_000;

/**
 * The `notifyOn` parameter's description (`monitor` and `monitor_attach` share it): the format
 * with its example, so it is not guessed — so an agent does not write `/tick/` and get a regex
 * that matches the delimiters.
 */
export const NOTIFY_ON_TEXT = "JavaScript regular expression, written as tick, /tick/ or /tick/i: a leading / opens the literal spelling (closed by the next unescaped /, the rest flags i, m, s); a pattern that itself starts with a slash escapes it (\\/api\\/). Case-sensitive unless i. Only output lines matching it become events — everything still goes to the log files. For chatty output.";

/**
 * A `notifyOn` that does not compile: one line for the model — the pattern as given, the
 * engine's reason, the format — and the structured `details` for scripts; `isError` makes pi
 * flag the result as the error it is (a thrown error would lose the details, extensions.md
 * "Signaling errors"). `consequence` says what did not happen (`Nothing was started.` / `No
 * watch was created; the job's policy is untouched.`).
 */
export function formatInvalidNotifyOn(err: InvalidNotifyOn, consequence: string): RefusalResult {
	return {
		text: `${err.message} ${consequence} Write it as tick, /tick/ or /tick/i (flags i, m, s); a pattern that itself starts with a slash escapes it (\\/api\\/).`,
		details: { parameter: "notifyOn", pattern: err.pattern, reason: err.reason },
		isError: true,
	};
}

/** What a blocked job asks of the agent, in short (the notice carries the full instruction). */
const BLOCKED_SHORT = "Ask the user in chat; do not kill or re-run the job before the answer; once it arrives, monitor_stop it and re-run it with the answer, or have the user run the step.";

/** The `monitor` tool description (`index.ts` registers it verbatim). */
export const MONITOR_DESCRIPTION =
	"Start a background job and watch its output as live notifications. Provide a shell `command` (each stdout line is an event; the job's exit ends the watch) or a `ws` WebSocket (each text frame is an event; close ends the watch) — exactly one of the two. " +
	"Use for: log tails (`tail -f`), watching a build/test run, polling until a condition (`until <check>; do sleep 2; done`), waiting for CI (`gh run watch`). " +
	"Returns immediately with a taskId and the log paths; do NOT sleep or poll afterwards — you will be notified with the events, and they may arrive while you are waiting for the user. " +
	`The watch ends after ${MINUTES} minutes (timeout_ms, max ${HOURS} h, never beyond the job's TTL) or at the job's exit; the job itself keeps running — monitor_attach watches it again, monitor_stop kills it. Use persistent for a watch without a deadline. The job lives at most its TTL (ttl_ms, default 24 h): at expiry it is killed and recorded killed(ttl). Jobs outlive the session: a later session lists them (monitor_list) and can attach to or stop them. ` +
	"Events are batched: a notice goes out 2 s after the last new line, at most 30 s after the first pending one. For a chatty job use notifyOn (a regular expression: only matching lines become events; everything still goes to the log files), untilExit (no events notices at all — only the exit, deadline, blocked and stalled ones), or both. " +
	"stallMs (opt-in) adds a stalled notice when the job prints nothing for that long; the job is never killed for it and the flag clears when it prints again. Leave it off for jobs that are legitimately silent (an until-loop with sleep, a polling `gh run watch`). " +
	"The job's stdin is closed: a command that needs a human decision cannot ask. Prefer non-interactive flags (`--yes`, `--force`, `DEBIAN_FRONTEND=noninteractive`) or ask the user to run the step. " +
	"A wrapper that must wait for a person prints a line `::monitor-blocked:: <question>` and keeps running (it never exits on it): the job is reported `Blocked: <question>`, you ask the user in chat, and the job is left running until the answer (then monitor_stop it and re-run it with the answer, or the user runs the step). A job that goes silent under stallMs is reported `Stalled:` and is never killed for it. " +
	"Secrets never travel through chat: never put a password or token in a command, a reply or an answer.";

/** The `monitor` tool's prompt guidelines (`<rules>` bullets; each names the tool it refers to). */
export const MONITOR_GUIDELINES = [
	"Do not sleep between commands that can run immediately — just run them.",
	"To wait for a condition, use monitor with an until-loop (e.g. `until <check>; do sleep 2; done`) instead of sleeping: you get a notification when the loop exits.",
	"For one-shot 'wait until done', prefer starting the command with monitor anyway and reacting to its exit notification.",
	"Do not re-check a monitor: notifications arrive by themselves.",
	"When a watch ends at its deadline the job is still running: use monitor_attach to keep receiving its output, or monitor_stop it once it is no longer needed — never start the command again for that.",
	"A command that needs a human decision cannot ask — its stdin is closed. Give such a wrapper non-interactive flags (`--yes`, `--force`, `DEBIAN_FRONTEND=noninteractive`), or ask the user to run the step instead of starting monitor.",
	"A wrapper that must wait for a person prints `::monitor-blocked:: <question>` and keeps running (it never exits on it). When a monitor job reports `Blocked: <question>`, ask the user in chat and wait: do not kill or re-run the job before the answer; once it arrives, monitor_stop the job and re-run it with the answer, or have the user run the step.",
	"A chatty job (a busy `tail -f`, a verbose build) would wake you on every batch: start it with monitor and notifyOn (only the lines you care about become events) or untilExit (only the exit, deadline, blocked and stalled notices). Leave stallMs off for jobs that are legitimately silent (until-loops with sleep, polling watchers); with stallMs on, a `Stalled:` notice means the job is silent, not dead — it is never killed for it.",
	"Secrets never travel through chat or the model: never answer a blocked job, or write a command for monitor, with a password or token in it.",
];

/** The `monitor_attach` tool description. */
export const MONITOR_ATTACH_DESCRIPTION =
	"Watch again a job of the registry (same taskId) — one this session started, or one still running from an earlier pi session or another pi sharing the registry: its new output from now on is delivered as events (nothing is replayed — the log files hold the earlier output), one notice when it exits, and the watch ends at its deadline like a fresh one. " +
	"It takes the same policy parameters as monitor — timeout_ms, persistent, notifyOn, untilExit, stallMs; with none of them it restores the job's last watch policy, and with any of them the others take their defaults. " +
	"A job that is blocked (it printed `::monitor-blocked:: <question>` and is waiting for a person) is reported as such in the result, with its question. " +
	"A job of another session, or of an earlier one, is checked when it is listed (`monitor_list`, `/monitors`) or attached: one whose process is already gone is recorded `exited` with `exit unknown` — it ended while nobody watched — and answered as ended. " +
	"A job that already ended is answered with its exit info and the last lines of its logs, and no watch is created; a job with an active watch cannot get a second one.";

/**
 * The line `monitor_list` ends with when the listing checked a job of
 * another session (or of an earlier one) — one this runtime holds no handle
 * for: the listing itself is what refreshed it, so a `running` read there is
 * true now, and `exit unknown` is a job that ended unwatched, not a bug.
 */
export const MONITOR_LIST_NOTE = "A job of another pi session (or of an earlier one) is checked when listed and when attached: `running` means its process is alive now; one that ended while nobody watched is recorded `exit unknown` (nobody saw it end).";

/** `…watch ends in 60s unless the job exits first — the job itself keeps running` / `…persistent — …`. */
export function formatWatchExpiry(policy: WatchPolicy, noun: "job" | "source" = "job"): string {
	if (policy.persistent) return noun === "job" ? `persistent — no watch deadline; the job ends at its exit, monitor_stop or its TTL` : `persistent — runs until monitor_stop or session end`;
	return `watch ends in ${seconds(policy.timeoutMs)}s unless the ${noun} exits first — the job itself keeps running`;
}

export function formatStarted(view: { id: string; description: string; kind: "command" | "websocket"; policy: WatchPolicy; logs: LogPaths | undefined; ttlMs?: number }): string {
	const expiry = formatWatchExpiry(view.policy, view.kind === "command" ? "job" : "source");
	const logs = view.logs ? ` Logs: ${view.logs.stdout} (stderr: ${view.logs.stderr}).` : "";
	const ttl = view.ttlMs === undefined ? "" : ` The job itself is killed after ${formatElapsed(view.ttlMs)} (its TTL, ttl_ms).`;
	const what = view.policy.untilExit
		? "You will be notified when it exits, at the deadline, and if it blocks or stalls — not on each event (untilExit). Keep working — do not poll or sleep. A notice may arrive while you are waiting for the user — it is not their reply."
		: "You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.";
	return `Monitor started (task ${view.id}, ${view.kind}, ${expiry}).${ttl}${logs} ${what}${formatQuietPolicy(view.policy, view.kind)}`;
}

/**
 * The quiet parameters the call set, as the result states them (nothing when
 * none was). `stallMs` is a promise about a job: a ws watch has none and
 * ignores it, so it is never stated for one.
 */
export function formatQuietPolicy(policy: WatchPolicy, kind: "command" | "websocket" = "command"): string {
	const parts: string[] = [];
	if (policy.notifyOn) parts.push(`Only lines matching /${policy.notifyOn.source}/${policy.notifyOn.flags} become events (everything still goes to the log files).`); // the effective regex as JS prints it: /tick/, /tick/i
	if (kind === "command" && policy.stallMs > 0) parts.push(`If the job prints nothing for ${seconds(policy.stallMs)}s you get a stalled notice (the job is never killed for it).`);
	return parts.length === 0 ? "" : ` ${parts.join(" ")}`;
}

function cap(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/** `monitor_attach` on a running job; `blocked` (the marker's question) adds that the job is blocked, with the instruction in short. A job whose cwd is not `sessionCwd` is named `mon-N [dir]`, a job another session started `mon-N [dir] [owner]` (`sessionId` given; `./registry.ts`). */
export function formatAttachResult(view: { id: string; description: string; policy: WatchPolicy; runningMs: number; blocked?: string; cwd?: string; owner?: JobOwner }, sessionCwd?: string, sessionId?: string): string {
	const blocked = view.blocked === undefined ? "" : ` The job is blocked: ${questionText(view.blocked)}. ${BLOCKED_SHORT}`;
	const events = view.policy.untilExit
		? "its new output is not delivered as events (untilExit): you get the notice when it exits, at the deadline, and if it blocks or stalls"
		: "its new output from now on is delivered as events (nothing is replayed — read the log files for earlier output), then one notice when it exits";
	return `Attached to job ${view.id}${cwdSuffix(view.cwd, sessionCwd, " ")}${ownerSuffix(view.owner, sessionId, " ")} (${view.description}, running ${seconds(view.runningMs)}s): ${events}. ${cap(formatWatchExpiry(view.policy))}. Keep working — do not poll or sleep.${formatQuietPolicy(view.policy)}${blocked}`;
}

/** A job whose cwd is not `sessionCwd` is named `mon-N [dir]`, a job another session started `mon-N [dir] [owner]`; a ws watch has no job, hence neither. */
export function formatStopped(view: { id: string; description: string; kind: "job" | "ws"; cwd?: string; owner?: JobOwner }, sessionCwd?: string, sessionId?: string): string {
	if (view.kind === "ws") return `Stopped ${view.id} (${view.description}): the WebSocket watch ended without a notice.`;
	return `Stopped ${view.id}${cwdSuffix(view.cwd, sessionCwd, " ")}${ownerSuffix(view.owner, sessionId, " ")} (${view.description}): its process group was signalled (SIGTERM, SIGKILL after 5 s) and its watch ended without a notice.`;
}
