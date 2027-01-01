/**
 * The `/monitors` explorer (NUT-240; pure: no pi, no Node I/O, no timers):
 * one component with two screens. The **list** — one line per job of the
 * registry, live first then ended (newest end first), at most
 * `MONITORS_LIST_CAP` — in the widget's line shape (`./widget.ts`: the same
 * state segment and the same cut) with the cursor on a `>` prefix. The
 * **detail** — a header, the cwd line, then the stdout and stderr tails
 * under their titles, read when the screen opens — scrolls by a line or by a
 * page only when it does not fit the rows given. Keys are matched by the
 * glue (`index.ts`) and arrive here as names, so what a key does is tested
 * without pi. The glue paints the lines with the theme; here they are plain.
 */

import { formatElapsed, shortDescription } from "./footer.ts";
import { cutTo, WIDGET_DESCRIPTION_CHARS, type WidgetJob } from "./widget.ts";

/** A job as the explorer lists it: the widget's view plus the blocked question (`MonitorRuntime.explorerJobs()`). */
export interface ExplorerJob extends WidgetJob {
	/** The blocked job's question (`::monitor-blocked::` capture), undefined otherwise. */
	question: string | undefined;
}

/** Job lines the list shows at most. */
export const MONITORS_LIST_CAP = 20;

/** The names of the keys the explorer knows; the glue maps pi's keybindings to them. */
export type ScreenKey = "up" | "down" | "pageUp" | "pageDown" | "confirm" | "cancel" | "backspace" | "quit";

export type Screen = "list" | "detail";

/** What a key press did, for the glue to know whether to render or to finish. */
export type KeyEffect = "changed" | "back" | "closed";

/** What the detail screen shows of a job: its description, where it runs and the two tails (the last `MONITORS_TAIL_LINES` of each log). */
export interface ExplorerDetail {
	description: string;
	cwd: string;
	stdout: string[];
	stderr: string[];
}

const SEPARATOR = " · ";
const LIST_FOOTER = "↑↓ move · enter open · esc close";
const DETAIL_FOOTER = "↑↓ pgup/pgdn scroll · esc back";
const STATE_ORDER: Record<WidgetJob["state"], number> = { blocked: 0, stalled: 1, running: 2, quiet: 3, ended: 4 };

/**
 * One list line in the widget's shape, the state segment replaced by what
 * the list carries: `● id description · 1m 20s`, `… · <question>`,
 * `… · stalled`, `… · quiet`, or `✓ id description · exit 0 · 12s` (`✗` when
 * killed or non-zero). The description is cut with an ellipsis to `width`,
 * the state never.
 */
export function explorerLine(job: ExplorerJob, now: number, width: number): string {
	if (job.state === "ended") {
		const mark = job.outcome === "exit 0" ? "✓" : "✗";
		const head = `${mark} ${job.id} `;
		const state = `${job.outcome ?? "exit unknown"}${SEPARATOR}${formatDuration(job, now)}`;
		return `${head}${shortDescription(job.description, descriptionRoom(head, state, width))}${SEPARATOR}${state}`;
	}
	const head = `● ${job.id} `;
	const state = stateText(job, now);
	return `${head}${shortDescription(job.description, descriptionRoom(head, state, width))}${SEPARATOR}${state}`;
}

/** The live segment: the elapsed time, or `quiet`, `stalled`, or the blocked question. */
function stateText(job: ExplorerJob, now: number): string {
	if (job.state === "blocked") return job.question || "(no question)";
	if (job.state === "stalled") return "stalled";
	if (job.state === "quiet") return "quiet";
	return formatDuration(job, now);
}

/** The header's state: `running 1m 20s`, `blocked 1m 20s`, `stalled …`, `quiet …`, or `ended exit 0 · ran 12s`. */
function headerState(job: WidgetJob, now: number): string {
	if (job.state === "ended") return `ended ${job.outcome ?? "exit unknown"}${SEPARATOR}ran ${formatDuration(job, now)}`;
	return `${job.state} ${formatDuration(job, now)}`;
}

function formatDuration(job: WidgetJob, now: number): string {
	return formatElapsed((job.endedAt ?? now) - job.startedAt);
}

function descriptionRoom(head: string, state: string, width: number): number {
	return Math.min(WIDGET_DESCRIPTION_CHARS, Math.max(1, width - chars(head) - chars(SEPARATOR) - chars(state)));
}

const chars = (text: string) => Array.from(text).length;

/**
 * The detail screen's content lines, before the viewport: the header
 * `id · description · running 1m`, the cwd line, a blank line, `stdout` and
 * its tail, then — only when non-empty — a blank line, `stderr` and its tail.
 */
export function detailContent(job: ExplorerJob, detail: ExplorerDetail, now: number): string[] {
	const lines = [`${job.id} · ${detail.description} · ${headerState(job, now)}`, `cwd ${detail.cwd}`, "", "stdout", ...detail.stdout];
	if (detail.stderr.length > 0) lines.push("", "stderr", ...detail.stderr);
	return lines;
}

/** The window of `lines` shown from `top`: at most `rows` lines, `top` never past what keeps the window full. */
export function viewport(lines: readonly string[], top: number, rows: number): string[] {
	const max = Math.max(0, lines.length - rows);
	const start = Math.min(Math.max(0, top), max);
	return lines.slice(start, start + rows);
}

/** The explorer's state and rendering: the list, or the detail of the job the cursor opened. */
export class MonitorsScreen {
	readonly jobs: readonly ExplorerJob[];
	screen: Screen = "list";
	/** The cursor's line on the list, kept across a detail screen. */
	index = 0;
	private readonly now: number;
	private detail: { job: ExplorerJob; content: string[] } | undefined;
	private top = 0;
	/** The first job line of the list window, moved only as far as the cursor needs. */
	private listTop = 0;

	constructor(jobs: readonly ExplorerJob[], now: number) {
		this.now = now;
		const live = jobs.filter((job) => job.state !== "ended").sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.startedAt - b.startedAt);
		const ended = jobs.filter((job) => job.state === "ended").sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
		this.jobs = [...live, ...ended].slice(0, MONITORS_LIST_CAP);
	}

	/** What the glue draws: the screen's lines, cut to `width`, at most `rows` of them with the footer line last. */
	render(width: number, rows: number): { lines: string[] } {
		const body = this.screen === "list" ? this.listLines(width, rows) : this.detailLines(width, rows);
		return { lines: body.map((line) => cutTo(line, width)) };
	}

	/**
	 * A key press: `changed` when the screen moves (the glue renders), `back`
	 * from the detail to the list, `closed` when the explorer ends; undefined
	 * when the key does nothing here (an empty list opens nothing).
	 */
	press(key: ScreenKey): KeyEffect | undefined {
		if (key === "quit" || key === "cancel") {
			if (this.screen === "detail") return this.back();
			return "closed";
		}
		if (this.screen === "list") {
			if (this.jobs.length === 0) return undefined;
			if (key === "up") this.index = (this.index - 1 + this.jobs.length) % this.jobs.length;
			else if (key === "down") this.index = (this.index + 1) % this.jobs.length;
			else return undefined;
			return "changed";
		}
		const rows = this.contentRows;
		if (key === "backspace") return this.back();
		if (key === "pageUp" || key === "pageDown") {
			const step = Math.max(1, rows);
			this.top = key === "pageUp" ? this.top - step : this.top + step;
			return "changed";
		}
		if (key === "up" || key === "down") {
			this.top += key === "up" ? -1 : 1;
			return "changed";
		}
		return undefined;
	}

	/** The detail screen's content for `id`, read now (no live follow: `open` again refreshes it, keeping the scroll with `keepTop`). */
	open(id: string, detail: ExplorerDetail, keepTop = false): void {
		const job = this.jobs.find((entry) => entry.id === id);
		if (!job) return;
		this.detail = { job, content: detailContent(job, detail, this.now) };
		this.screen = "detail";
		if (!keepTop) this.top = 0;
	}

	/** The job the detail screen shows, undefined on the list. */
	get detailId(): string | undefined {
		return this.screen === "detail" ? this.detail?.job.id : undefined;
	}

	/** The job under the cursor (what the glue opens the detail of). */
	get selected(): ExplorerJob | undefined {
		return this.jobs[this.index];
	}

	private back(): KeyEffect {
		this.screen = "list";
		this.top = 0;
		return "back";
	}

	private get contentRows(): number {
		return Math.max(1, this.lastRows - 1);
	}

	private lastRows = 20;

	/** The job lines with the cursor prefix, scrolled so the cursor is in the window (the window never leaves the footer out). */
	private listLines(width: number, rows?: number): string[] {
		if (this.jobs.length === 0) return ["No monitors.", LIST_FOOTER];
		const lines = this.jobs.map((job, i) => `${i === this.index ? "> " : "  "}${explorerLine(job, this.now, width - 2)}`);
		if (rows === undefined) return [...lines, LIST_FOOTER];
		const window = rows - 1;
		if (this.index < this.listTop) this.listTop = this.index;
		if (this.index >= this.listTop + window) this.listTop = this.index - window + 1;
		return [...viewport(lines, this.listTop, window), LIST_FOOTER];
	}

	private detailLines(width: number, rows: number): string[] {
		this.lastRows = rows;
		const lines = viewport(this.detail?.content ?? [], this.top, this.contentRows);
		this.top = Math.max(0, Math.min(this.top, Math.max(0, (this.detail?.content.length ?? 0) - this.contentRows)));
		return [...lines, DETAIL_FOOTER];
	}
}
