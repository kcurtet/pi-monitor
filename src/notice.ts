/**
 * Text the agent sees (pure). The glue decides *when* a notice is sent and
 * delivers it; these functions only build the exact strings: notices (events,
 * exit, deadline) and the "job already ended" answer of `monitor_attach`.
 * Tool result texts live in `./results.ts`.
 */

import type { JobExit } from "./jobs.ts";
import type { LogPaths } from "./paths.ts";
import { MAX_EVENTS_PER_NOTICE, MAX_LINE_LENGTH } from "./policy.ts";
import { formatJobState, type JobStateView } from "./registry.ts";

/** Running totals reported in a notice. */
export interface NoticeStats {
	eventCount: number;
	dropped: number;
}

/** The line every notice of a command watch ends with: where the full output is. */
export function formatLogPathLine(logs: LogPaths | undefined): string | undefined {
	return logs ? `Full output: ${logs.stdout} (stderr: ${logs.stderr})` : undefined;
}

/** What the notice formatters need to know about the watch. */
export interface NoticeView {
	id: string;
	description: string;
	/** A command watch has a job behind it (its deadline notice re-attaches); a ws watch has none. */
	kind?: "bash" | "ws";
	/** The job's pid, named in the deadline notice. */
	pid?: number;
	startedAt: number;
	stats: NoticeStats;
	logs?: LogPaths;
}

/** The text of one notice (events or final) for a watch — the glue's `sendMessage` content. */
export function renderNotice(watch: NoticeView, lines: string[], isFinal: boolean, reason: string | undefined, now = Date.now()): string {
	return isFinal ? formatFinalNotice(watch, lines, reason, now) : formatEventsNotice(watch, lines);
}

function withLogPath(body: string, logs: LogPaths | undefined): string {
	const line = formatLogPathLine(logs);
	return line === undefined ? body : `${body}\n${line}`;
}

export function truncateLine(line: string): string {
	return line.length > MAX_LINE_LENGTH ? line.slice(0, MAX_LINE_LENGTH) + "…" : line;
}

/** The lines carried by a notice: the first 15, truncated, with any overflow summarised. */
export function formatEventBody(lines: string[], stats: NoticeStats): string {
	if (lines.length > MAX_EVENTS_PER_NOTICE) {
		const shown = lines.slice(0, MAX_EVENTS_PER_NOTICE).map(truncateLine).join("\n");
		return `${shown}\n… (+${lines.length - MAX_EVENTS_PER_NOTICE} more, total ${stats.eventCount} events${stats.dropped ? `, ${stats.dropped} dropped (overflow)` : ""})`;
	}
	return lines.map(truncateLine).join("\n");
}

/** Periodic delivery of new event lines (not final). */
export function formatEventsNotice(watch: NoticeView, lines: string[]): string {
	const header = `[Monitor ${watch.id} — ${watch.description}]`;
	return `${header} ${lines.length} new event(s) (total ${watch.stats.eventCount}):\n${withLogPath(formatEventBody(lines, watch.stats), watch.logs)}\nKeep working on your current task; react to this only if the events require it.`;
}

/**
 * The one final notice of a watch: why it ended, how long it ran, the totals
 * and the lines still undelivered. Only the `deadline` reason adds a hint: for
 * a command watch the job is still running and can be re-attached; a ws watch
 * has nothing behind it and must be re-armed.
 */
export function formatFinalNotice(watch: NoticeView, lines: string[], reason: string | undefined, now = Date.now()): string {
	const header = `[Monitor ${watch.id} — ${watch.description}]`;
	const ranFor = Math.round((now - watch.startedAt) / 1000);
	let content = `${header} Watch ended (${reason ?? "source ended"}) after ${ranFor}s. Total events: ${watch.stats.eventCount}${watch.stats.dropped ? ` (${watch.stats.dropped} dropped)` : ""}. Last events:\n${withLogPath(formatEventBody(lines, watch.stats) || "(no events)", watch.logs)}`;
	if (reason === "deadline") {
		content += watch.kind === "bash"
			? `\nThe job is still running${watch.pid ? ` (pid ${watch.pid})` : ""} and keeps writing to its logs; only this watch ended. Re-attach with monitor_attach({"taskId": "${watch.id}"}) to get its new output again, or monitor_stop it once you no longer need it.`
			: "\nDeadline expired. Re-arm the watch (start a new Monitor with the same command) if you still need it.";
	}
	return content;
}

/** Why a watched process ended, as worded in the final notice. */
export function exitReason(code: number | null, signal: string | null): string {
	return code === 0 ? "exited cleanly" : `exited (${signal ?? `code ${code}`})`;
}

/**
 * The last lines of a log file's content: its last `MAX_EVENTS_PER_NOTICE`
 * complete lines (a trailing line without its newline counts), blank lines
 * dropped, each truncated to `MAX_LINE_LENGTH` — the per-notice caps.
 */
export function lastLines(text: string): string[] {
	const lines: string[] = [];
	for (const piece of text.split("\n")) {
		if (piece.trim()) lines.push(truncateLine(piece));
	}
	return lines.slice(-MAX_EVENTS_PER_NOTICE);
}

/** What `monitor_attach` needs to say about a job that already ended. */
export interface EndedJobView extends JobStateView {
	id: string;
	description: string;
	logs: LogPaths;
}

/** `monitor_attach` on an ended job: its exit, then the last lines of both logs (stderr tagged). */
export function formatJobEnded(job: EndedJobView, tails: { stdout: string[]; stderr: string[] }, now = Date.now()): string {
	const body = (lines: string[]) => (lines.length === 0 ? "(no output)" : lines.join("\n"));
	return [
		`Job ${job.id} (${job.description}) already ended: ${formatJobState(job, now)}. No watch was created.`,
		`Last lines of ${job.logs.stdout}:`,
		body(tails.stdout),
		`Last lines of ${job.logs.stderr} (tagged [stderr]):`,
		body(tails.stderr.map((line) => `[stderr] ${line}`)),
	].join("\n");
}
