/**
 * Text the agent sees (pure). The glue decides *when* a notice is sent and
 * delivers it; these functions only build the exact strings: notices (events,
 * exit, deadline) and the "job already ended" answer of `monitor_attach`.
 * Tool result texts live in `./results.ts`.
 */

import { questionText } from "./blocked.ts";
import type { JobExit, JobOwner } from "./jobs.ts";
import type { LogPaths } from "./paths.ts";
import { cwdSuffix } from "./paths.ts";
import { MAX_EVENTS_PER_NOTICE, MAX_LINE_LENGTH } from "./policy.ts";
import { formatElapsed } from "./footer.ts";
import { expiresAt } from "./registry-file.ts";
import { formatJobState, ownerSuffix, type JobStateView } from "./registry.ts";

/** Running totals reported in a notice. */
export interface NoticeStats {
	eventCount: number;
	dropped: number;
}

/** What `renderNotice` needs beyond the notice itself. */
export interface RenderOptions {
	now?: number;
	/** The marker's question of a `blocked` notice. */
	question?: string;
	/** The silence of a `stalled` notice. */
	silentMs?: number;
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

/** The text of one notice (events, blocked or final) for a watch — the glue's `sendMessage` content. */
export function renderNotice(watch: NoticeView, lines: string[], isFinal: boolean, reason: string | undefined, options: RenderOptions = {}): string {
	if (isFinal) return formatFinalNotice(watch, lines, reason, options.now ?? Date.now());
	if (reason === "blocked" && options.question !== undefined) return formatBlockedNotice(watch, options.question, lines.at(-1) ?? "");
	if (reason === "stalled" && options.silentMs !== undefined) return formatStalledNotice(watch, options.silentMs);
	return formatEventsNotice(watch, lines);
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
 * and the last lines the watch saw (its tail, `./event-buffer.ts`: delivered
 * as events or not; at most `MAX_EVENTS_PER_NOTICE`, so no summary line). Only the `deadline` reason adds a hint: for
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
	if (code === null && signal === null) return "exited (unknown)";
	return code === 0 ? "exited cleanly" : `exited (${signal ?? `code ${code}`})`;
}

/**
 * The instruction every blocked notice carries (spec R6): the job is left
 * running, the agent asks, and the answer decides between a re-run with it
 * and the user running the step.
 */
export const BLOCKED_INSTRUCTION =
	"ask the user in chat; do not kill or re-run the job before the answer; once the answer arrives, either monitor_stop the job and re-run it with the answer, or have the user run the step. The job is left running meanwhile.";

/**
 * The blocked notice (not final: the watch goes on and will still report the
 * exit or the deadline): the question, the instruction, the log paths, and
 * the marker line itself — tagged when it came from stderr — as the last line.
 */
export function formatBlockedNotice(watch: NoticeView, question: string, line: string): string {
	const header = `[Monitor ${watch.id} — ${watch.description}] Blocked: ${questionText(question)}`;
	const logLine = formatLogPathLine(watch.logs);
	return [header, BLOCKED_INSTRUCTION, ...(logLine ? [logLine] : []), truncateLine(line)].join("\n");
}

/**
 * What the agent does with a `Stalled:` notice (spec R6): the job is never
 * killed for a stall; the flag clears when it prints again; a job that needs
 * something it cannot ask for is handled like a blocked one.
 */
export const STALLED_HINT =
	"The job is still running and was not killed (a stall never kills it); the footer shows it as ⚠ until it prints again, and a later silence raises it again. If it is waiting for something it cannot ask for — its stdin is closed — read its log, then monitor_stop it and run the step non-interactively, or ask the user to run it.";

/**
 * The stalled notice (not final: the watch goes on and still reports the
 * exit or the deadline): the silence, the hint, the log paths.
 */
export function formatStalledNotice(watch: NoticeView, silentMs: number): string {
	const header = `[Monitor ${watch.id} — ${watch.description}] Stalled: no output for ${Math.max(1, Math.round(silentMs / 1000))}s.`;
	const logLine = formatLogPathLine(watch.logs);
	return [header, STALLED_HINT, ...(logLine ? [logLine] : [])].join("\n");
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

/** How many log lines `/monitors <id>` shows of each log. */
export const MONITORS_TAIL_LINES = 30;

/**
 * The last `max` lines of a log file's content for `/monitors <id>`: every
 * line as it is on disk (blank ones included — it is the job's output, shown
 * verbatim), the final newline not counted as a line, each cut to
 * `MAX_LINE_LENGTH`.
 */
export function tailLines(text: string, max: number = MONITORS_TAIL_LINES): string[] {
	if (text === "") return [];
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines.slice(-max).map(truncateLine);
}

/** What `monitor_attach` needs to say about a job that already ended. */
export interface EndedJobView extends JobStateView {
	id: string;
	description: string;
	logs: LogPaths;
	/** Where the job runs; absent on a record that carries none. */
	cwd?: string;
	/** The session that started the job; absent on a record without one. */
	owner?: JobOwner;
}

/** A job the `detached-jobs` notice names: the list-line fields plus when it expires (running) and its logs. */
export interface DetachedJobView extends EndedJobView {
	ttlMs?: number;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/**
 * The informational `detached-jobs` notice of a session start (spec R3, D2):
 * the session's **own** jobs (NUT-186) — the ones still running from an
 * earlier run of this session (`/reload`, a restart, a resume), unwatched,
 * with the `monitor_attach` hint, and the ones that ended since this
 * session's own last shutdown, with their exit and where their logs are.
 * undefined when there is nothing to list (then no notice is sent). It
 * triggers no turn: the glue appends it to the session with `triggerTurn:
 * false` (idle: at once, before the next prompt; busy: at the end of the
 * running turn — never steered into it). Every job is listed whatever its
 * directory; the line of one whose cwd is not `sessionCwd` ends with its cwd
 * suffix (`./paths.ts`). A job another session started is never in here.
 */
export function formatDetachedJobs(running: readonly DetachedJobView[], ended: readonly DetachedJobView[], now: number, sessionCwd?: string): string | undefined {
	if (running.length === 0 && ended.length === 0) return undefined;
	const out = [`[pi-monitor] ${plural(running.length, "job")} from an earlier run of this session ${running.length === 1 ? "is" : "are"} still running, unwatched; ${plural(ended.length, "job")} ended since the last shutdown.`];
	if (running.length > 0) {
		out.push("Still running (not watched again — their logs keep growing):");
		for (const job of running) {
			const left = expiresAt(job) - now;
			out.push(`- ${job.id} ${job.description} — ${formatJobState(job, now)}, expires in ${formatElapsed(left)} · monitor_attach({"taskId": "${job.id}"}) to watch it again, monitor_stop to end it${cwdSuffix(job.cwd, sessionCwd)}`);
		}
	}
	if (ended.length > 0) {
		out.push("Ended since the last shutdown:");
		for (const job of ended) {
			out.push(`- ${job.id} ${job.description} — ${formatJobState(job, now)} · logs: ${job.logs.stdout} (stderr: ${job.logs.stderr}); monitor_attach("${job.id}") for its last lines${cwdSuffix(job.cwd, sessionCwd)}`);
		}
	}
	return out.join("\n");
}

/** `monitor_attach` on an ended job: its exit, then the last lines of both logs (stderr tagged); the id carries the cwd suffix when the job is not the session's, and the owner suffix (`sessionId` given) when another session started it. */
export function formatJobEnded(job: EndedJobView, tails: { stdout: string[]; stderr: string[] }, now = Date.now(), sessionCwd?: string, sessionId?: string): string {
	const body = (lines: string[]) => (lines.length === 0 ? "(no output)" : lines.join("\n"));
	return [
		`Job ${job.id}${cwdSuffix(job.cwd, sessionCwd, " ")}${ownerSuffix(job.owner, sessionId, " ")} (${job.description}) already ended: ${formatJobState(job, now)}. No watch was created.`,
		`Last lines of ${job.logs.stdout}:`,
		body(tails.stdout),
		`Last lines of ${job.logs.stderr} (tagged [stderr]):`,
		body(tails.stderr.map((line) => `[stderr] ${line}`)),
	].join("\n");
}
