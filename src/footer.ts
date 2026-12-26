/**
 * The footer line (pure: no pi, no Node I/O, no timers): the one status line
 * pi-monitor shows in pi's footer while there is something to show — the jobs
 * **about this session** (its directory's, plus the ones it touched) running
 * now or ended during this runtime, so their outcomes stay visible, and one
 * count for every other running job (spec R2, D10).
 *
 * The line is built as **segments with a tone**, not as coloured text: the
 * status API takes a plain string, so the glue wraps each segment with the
 * theme's colour (`paintFooter`) — a blocked job reads as an error while the
 * running ones next to it stay dim.
 */

import type { JobExit, JobState } from "./jobs.ts";

/** The theme colours of the spec: `error` for blocked, `warning` for stalled, `dim` otherwise. */
export type FooterTone = "error" | "warning" | "dim";

/** What the footer needs to know about a job. */
export interface FooterJob {
	id: string;
	description: string;
	startedAt: number;
	endedAt: number | undefined;
	state: JobState;
	exit: JobExit | undefined;
	/** The job-level flag (`./blocked.ts`). */
	blocked: boolean;
	/** The **watch's** stalled flag (policy `stallMs`, `./stall-timer.ts`): up after that much silence, down with the next output line, gone when the watch ends. */
	stalled: boolean;
}

export interface FooterSegment {
	text: string;
	tone: FooterTone;
}

export interface FooterLine {
	/** The plain line (what a sink without colours shows). */
	text: string;
	/** The line, tone by tone; joined they are `text`. */
	segments: readonly FooterSegment[];
	/** The strongest tone of the line (`error` > `warning` > `dim`) for a sink that takes one colour. */
	tone: FooterTone;
	/** How many jobs are running right now: the listed ones plus the collapsed ones (`elsewhere`). */
	running: number;
}

/**
 * What a session's footer is built from (`MonitorRuntime.footerJobs()`): the
 * jobs about this session, and how many other jobs are running — every
 * running record that is not in `jobs`, collapsed into one dim `+N elsewhere`
 * so the line never hides that something else runs.
 */
export interface FooterSource {
	jobs: readonly FooterJob[];
	elsewhere: number;
}

/** The knobs of `formatFooter`: how many jobs are listed before `+N more`, and how many run elsewhere. */
export interface FooterOptions {
	maxJobs?: number;
	elsewhere?: number;
}

/** Jobs listed before `+N more` (spec R1). */
export const FOOTER_MAX_JOBS = 3;
/** The description is cut to this many characters (the line is shared with every other extension). */
export const FOOTER_DESCRIPTION_CHARS = 20;

const SEPARATOR = " · ";

/** `12s` · `1m 05s` · `2h 13m`; never negative. */
export function formatElapsed(ms: number): string {
	const total = Math.max(0, Math.round(ms / 1000));
	if (total < 60) return `${total}s`;
	if (total < 3600) return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
	return `${Math.floor(total / 3600)}h ${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}m`;
}

/**
 * The description on one line, at most `max` **characters** (code points),
 * the last one being `…` when it was cut. Cutting by code units would
 * split a surrogate pair and leave a lone high surrogate before the
 * ellipsis (an emoji is two units, one character).
 */
export function shortDescription(description: string, max = FOOTER_DESCRIPTION_CHARS): string {
	const flat = description.replace(/\s+/g, " ").trim();
	const chars = Array.from(flat);
	return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

const TONE_ORDER: Record<FooterTone, number> = { error: 0, warning: 1, dim: 2 };

function jobTone(job: FooterJob): FooterTone {
	if (job.blocked) return "error";
	return job.stalled ? "warning" : "dim";
}

/** What follows `id description`: the elapsed time while running, how it ended otherwise. */
function jobOutcome(job: FooterJob, now: number): string {
	if (job.state === "running") return formatElapsed(now - job.startedAt);
	if (job.state === "killed") return "killed";
	if (job.exit?.signal) return `signal ${job.exit.signal}`;
	return `exit ${job.exit?.code ?? "unknown"}`;
}

/**
 * The footer line for these jobs, or undefined when there is nothing to show
 * — neither a job of this session nor a job running elsewhere. Blocked jobs
 * first (with `⛔`), then stalled ones (`⚠`), then the rest — each group by
 * start time; at most `maxJobs` listed, then `+N more`; the jobs running
 * elsewhere are the last segment, `+N elsewhere`, when there are any. The
 * running count is the total (the truth); the per-job segments are the given
 * ones only.
 */
export function formatFooter(jobs: readonly FooterJob[], now: number, { maxJobs = FOOTER_MAX_JOBS, elsewhere = 0 }: FooterOptions = {}): FooterLine | undefined {
	if (jobs.length === 0 && elsewhere === 0) return undefined;
	const ordered = [...jobs].sort((a, b) => TONE_ORDER[jobTone(a)] - TONE_ORDER[jobTone(b)] || a.startedAt - b.startedAt);
	const running = jobs.reduce((count, job) => count + (job.state === "running" ? 1 : 0), 0) + elsewhere;
	const segments: FooterSegment[] = [{ text: `monitor ${running} running`, tone: "dim" }];
	let tone: FooterTone = "dim";
	for (const job of ordered.slice(0, maxJobs)) {
		const jobT = jobTone(job);
		const icon = job.blocked ? "⛔ " : job.stalled ? "⚠ " : "";
		segments.push({ text: `${SEPARATOR}${icon}${job.id} ${shortDescription(job.description)} ${jobOutcome(job, now)}`, tone: jobT });
		if (TONE_ORDER[jobT] < TONE_ORDER[tone]) tone = jobT;
	}
	if (ordered.length > maxJobs) segments.push({ text: `${SEPARATOR}+${ordered.length - maxJobs} more`, tone: "dim" });
	if (elsewhere > 0) segments.push({ text: `${SEPARATOR}+${elsewhere} elsewhere`, tone: "dim" });
	return { text: segments.map((s) => s.text).join(""), segments, tone, running };
}

/** The line as one coloured string: each segment through `fg` with its own tone. */
export function paintFooter(line: FooterLine, fg: (tone: FooterTone, text: string) => string): string {
	return line.segments.map((s) => fg(s.tone, s.text)).join("");
}
