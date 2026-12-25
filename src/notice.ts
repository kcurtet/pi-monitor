/**
 * Notification text (pure). The glue decides *when* a notice is sent and
 * delivers it; these functions only build the exact strings the agent sees.
 */

import type { LogPaths } from "./paths.ts";
import { MAX_EVENTS_PER_NOTICE, MAX_LINE_LENGTH } from "./policy.ts";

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
	startedAt: number;
	stats: NoticeStats;
	logs?: LogPaths;
}

/** The text of one notice (events or final) for a watch — the glue's `sendMessage` content. */
export function renderNotice(watch: NoticeView, lines: string[], isFinal: boolean, reason: string | undefined, now = Date.now()): string {
	return isFinal
		? formatFinalNotice(watch.id, watch.description, lines, watch.stats, reason, watch.startedAt, now, watch.logs)
		: formatEventsNotice(watch.id, watch.description, lines, watch.stats, watch.logs);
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
export function formatEventsNotice(
	id: string,
	description: string,
	lines: string[],
	stats: NoticeStats,
	logs?: LogPaths,
): string {
	const header = `[Monitor ${id} — ${description}]`;
	return `${header} ${lines.length} new event(s) (total ${stats.eventCount}):\n${withLogPath(formatEventBody(lines, stats), logs)}\nKeep working on your current task; react to this only if the events require it.`;
}

/**
 * The one final notice of a watch: why it ended, how long it ran, the totals
 * and the lines still undelivered. Only the `timeout` reason adds the re-arm hint.
 */
export function formatFinalNotice(
	id: string,
	description: string,
	lines: string[],
	stats: NoticeStats,
	reason: string | undefined,
	startedAt: number,
	now: number,
	logs?: LogPaths,
): string {
	const header = `[Monitor ${id} — ${description}]`;
	const ranFor = Math.round((now - startedAt) / 1000);
	let content = `${header} Watch ended (${reason ?? "source ended"}) after ${ranFor}s. Total events: ${stats.eventCount}${stats.dropped ? ` (${stats.dropped} dropped)` : ""}. Last events:\n${withLogPath(formatEventBody(lines, stats) || "(no events)", logs)}`;
	if (reason === "timeout") {
		content += `\nDeadline expired. Re-arm the watch (start a new Monitor with the same command) if you still need it.`;
	}
	return content;
}

/** Why a watched process ended, as worded in the final notice. */
export function exitReason(code: number | null, signal: string | null): string {
	return code === 0 ? "exited cleanly" : `exited (${signal ?? `code ${code}`})`;
}
