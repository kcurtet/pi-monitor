/**
 * The monitors widget (NUT-215; pure: no pi, no Node I/O, no timers): the
 * lines `ctx.ui.setWidget` shows above the editor, one per job of the
 * session — description, state, age and the last event line — so several
 * jobs read at a glance where the footer line has one segment each. The
 * footer keeps its summary (`./footer.ts`) and `monitor_list` the detail.
 *
 * Every line is built to a **width in characters** (code points; the width
 * of a wide glyph is not measured) so nothing wraps: the description is cut
 * with an ellipsis, the last line takes what is left and is left out when
 * there is none, the state and the age are never cut. A job that ended
 * stays `ended` for `WIDGET_ENDED_LINGER_MS`, so the settle is seen, then
 * leaves; with no job to show there are no lines (no empty box). Lines the
 * overflow cap dropped are one counter on their own line.
 */

import type { FooterJob } from "./footer.ts";
import { formatElapsed, shortDescription } from "./footer.ts";

/** The key the widget is set under (`ctx.ui.setWidget`): one, fixed. */
export const WIDGET_KEY = "pi-monitor-widget";

/** The states of the widget, strongest first on the list. */
export type WidgetState = "running" | "quiet" | "stalled" | "blocked" | "ended";

/** What the widget needs to know about a job (`MonitorRuntime.widgetJobs()`). */
export interface WidgetJob {
	id: string;
	description: string;
	state: WidgetState;
	startedAt: number;
	endedAt: number | undefined;
	/** The last event's text (the watch's tail, or the job's log); undefined when nothing was printed. */
	lastLine: string | undefined;
	/** How an ended job ended: `exit 0`, `signal TERM`, `killed(ttl)`. */
	outcome: string | undefined;
	/** Lines the overflow cap dropped over the job's watches (the notice budget). */
	dropped: number;
}

/** The description's bound in characters; cut harder only when the width leaves no room for the state. */
export const WIDGET_DESCRIPTION_CHARS = 24;

/** How long an ended job stays in the widget as `ended` before it leaves. */
export const WIDGET_ENDED_LINGER_MS = 5_000;

/** pi's own padding around a `string[]` widget: one column a side (`Text(line, paddingX = 1)` in pi's interactive mode), so the lines are built to `columns − 2`. */
export const WIDGET_PADDING = 2;

/** The width the lines are built to for a terminal of `columns` columns (80 when unknown): the content width under pi's padding. */
export function widgetWidth(columns: number | undefined): number {
	return (columns ?? 80) - WIDGET_PADDING;
}

/** The separator between a line's segments (the explorer's lines use it too). */
export const SEPARATOR = " · ";

/** The states, strongest first on a list (the `/monitors` explorer orders by it too). */
export const STATE_ORDER: Record<WidgetState, number> = { blocked: 0, stalled: 1, running: 2, quiet: 3, ended: 4 };

/**
 * The jobs in list order: the live ones first — blocked, then stalled, then
 * the running, then the quiet, each group by start time — then the ended,
 * newest end first. (`./monitors-screen.ts` lists the registry this way.)
 */
export function liveFirst<T extends WidgetJob>(jobs: readonly T[]): T[] {
	const live = jobs.filter((job) => job.state !== "ended").sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.startedAt - b.startedAt);
	const ended = jobs.filter((job) => job.state === "ended").sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
	return [...live, ...ended];
}

/** At most `max` characters, the last one `…` when cut — the footer's `shortDescription` (nothing at all under one character of room). */
function cut(text: string, max: number): string {
	return max < 1 ? "" : shortDescription(text, max);
}

/** How an ended job ended: `exit 0`, `killed(ttl)`, `signal TERM` (the outcome the runtime recorded, `exit unknown` when none). */
export function jobOutcome(job: WidgetJob): string {
	return job.outcome ?? "exit unknown";
}

/** How long a job ran: from its start to its end (`12s`). */
export function jobDuration(job: WidgetJob, now: number): string {
	return formatElapsed((job.endedAt ?? now) - job.startedAt);
}

/** The state and the age: `running 1m 05s`; for an ended job `ended exit 0 · ran 12s`. */
export function stateSegment(job: WidgetJob, now: number): string {
	if (job.state === "ended") return `ended ${jobOutcome(job)}${SEPARATOR}ran ${jobDuration(job, now)}`;
	return `${job.state} ${formatElapsed(now - job.startedAt)}`;
}

/**
 * The widget's lines for these jobs at this width: a job running now, or
 * ended within the linger; blocked first, then stalled, then the running
 * ones, then the quiet ones, then the ended — each group by start time; a
 * `+N dropped (overflow)` line closes the list when the jobs dropped lines.
 */
export function renderWidget(jobs: readonly WidgetJob[], now: number, width: number): string[] {
	const live = jobs.filter((job) => job.state !== "ended" || (job.endedAt ?? 0) + WIDGET_ENDED_LINGER_MS >= now);
	if (live.length === 0) return [];
	const ordered = liveFirst(live);
	const lines = ordered.map((job) => jobLine(job, now, width));
	const dropped = live.reduce((sum, job) => sum + job.dropped, 0);
	if (dropped > 0) lines.push(`+${dropped} dropped (overflow)`);
	return lines;
}

/**
 * `● id description · state age · last line`, at most `width` characters:
 * the description at most `WIDGET_DESCRIPTION_CHARS` and never past what the
 * state needs (it gives way first, down to one character); the last line in
 * what is left (at least an ellipsis) or out.
 */
function jobLine(job: WidgetJob, now: number, width: number): string {
	const head = `● ${job.id} `;
	const state = stateSegment(job, now);
	const stateRoom = Array.from(head).length + Array.from(SEPARATOR).length + Array.from(state).length;
	const descriptionRoom = Math.max(1, width - stateRoom);
	const description = shortDescription(job.description, Math.min(WIDGET_DESCRIPTION_CHARS, descriptionRoom));
	const line = `${head}${description}${SEPARATOR}${state}`;
	if (job.lastLine === undefined) return cutTo(line, width);
	const left = width - Array.from(line).length - Array.from(SEPARATOR).length;
	if (left < 2) return cutTo(line, width);
	return `${line}${SEPARATOR}${cut(job.lastLine, left)}`;
}

/** What the controller drives (`./footer-controller.ts`, any line with a `running` count): the widget's lines, and how many jobs run now. */
export interface WidgetLine {
	lines: string[];
	running: number;
}

/** The widget's lines as the controller takes them: undefined when there is nothing to show. */
export function widgetLine(jobs: readonly WidgetJob[], now: number, width: number): WidgetLine | undefined {
	const lines = renderWidget(jobs, now, width);
	if (lines.length === 0) return undefined;
	return { lines, running: jobs.filter((job) => job.state !== "ended").length };
}

/** A line that would still exceed the width (an id or a state longer than the width leaves no room even for a one-character description): cut as a last resort. The `/monitors` explorer cuts its lines with it too (`./monitors-screen.ts`). */
export function cutTo(line: string, width: number): string {
	return Array.from(line).length > width ? cut(line, width) : line;
}
