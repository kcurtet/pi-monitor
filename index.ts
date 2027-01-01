/**
 * pi-monitor — Monitor tool for pi, modeled on Claude Code's Monitor tool.
 *
 * The agent starts a **job** with a shell command (each new stdout line is an
 * event) or a **WebSocket** watch (each text frame is an event). The tool
 * returns immediately with a taskId; events are delivered later as custom
 * messages that trigger a turn when the agent is idle.
 *
 * A job is a process; a watch is a subscription to its output. The watch's
 * deadline (`timeout_ms`) ends the watch only — the job keeps running and
 * writing to its logs, and `monitor_attach` watches it again. Only
 * `monitor_stop` and the job's TTL (`ttl_ms`, default 24 h) kill a job (its
 * whole process group).
 *
 * Jobs are durable: every record lives in `jobs.json` beside the logs, the
 * session's shutdown only detaches the watches (the processes outlive pi),
 * and every `session_start` reconciles the registry — dead jobs recorded,
 * expired TTLs killed, old records pruned — then appends one informational
 * `detached-jobs` message about **this session's own jobs** (every job records
 * the pi session that started it; another session's are never announced here)
 * without starting a turn (idle: at once, before the next prompt; busy: at the
 * end of the running turn).
 *
 * While there is something to show, one status line in pi's footer (key
 * `pi-monitor`) summarises the jobs — running count, per-job state, blocked
 * and stalled first; `/monitors` is a two-screen explorer of every job — a
 * list, and a detail with the last log lines (`./src/monitors-screen.ts`) —
 * in the TUI, and one text notification without it. A widget above the editor (`ctx.ui.setWidget`,
 * `./src/widget.ts`) shows one line per job: description, state, age and
 * the last line.
 *
 * Layout: this file is the pi-facing glue (tool registration, the `/monitors`
 * command, the footer status line, the session hooks, notice delivery). Everything else lives in ./src
 * as Node-only modules covered by `node --test` with real processes; the
 * operations behind the tools are in ./src/runtime.ts.
 *
 * One runtime per AgentSession: pi evaluates this module once per process
 * (again on `/reload`) and calls the factory below once per `AgentSession`.
 * `/new`, `/resume` and `/fork` shut the current session down
 * (`session_shutdown`) and start a new one (`session_start`) without
 * re-evaluating the module, so everything session-scoped — the runtime, the
 * footer controller, the `pi` every notice goes to — is created inside the
 * factory, per call, and shut down with its session (issue #13).
 */

import type { ExtensionCommandContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { formatFooter, paintFooter } from "./src/footer.ts";
import { FooterController } from "./src/footer-controller.ts";
import { MonitorsScreen, type ScreenKey } from "./src/monitors-screen.ts";
import { renderNotice } from "./src/notice.ts";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from "./src/policy.ts";
import { NO_MONITORS_TEXT } from "./src/registry.ts";
import { MONITOR_ATTACH_DESCRIPTION, MONITOR_DESCRIPTION, MONITOR_GUIDELINES, NOTIFY_ON_TEXT } from "./src/results.ts";
import { MonitorRuntime } from "./src/runtime.ts";
import type { OpResult } from "./src/runtime.ts";
import type { Notice } from "./src/watch-core.ts";
import { widgetLine, widgetWidth, WIDGET_KEY, type WidgetLine } from "./src/widget.ts";

/** The one key the footer status line is set under (every extension shares the footer's status line). */
const STATUS_KEY = "pi-monitor";

/**
 * Rows the explorer's content gets in a terminal of `rows`: the inline
 * component sits in the editor container under the widget's dock, and the two
 * stack — the dock clips the child's bottom lines — so pi's own chrome
 * (header, footer, editor; 8 rows) and the widget's lines come off first.
 */
function explorerRows(rows: number, widgetLines: number): number {
	return Math.max(3, rows - 8 - widgetLines);
}

/** What a raw key is to the explorer: pi's keybindings for the arrows, enter, escape and the pages; `matchesKey` for the two without an action (backspace, `q`). */
function explorerKey(data: string, keybindings: { matches(data: string, action: string): boolean }): ScreenKey | undefined {
	if (keybindings.matches(data, "tui.select.up")) return "up";
	if (keybindings.matches(data, "tui.select.down")) return "down";
	if (keybindings.matches(data, "tui.select.pageUp")) return "pageUp";
	if (keybindings.matches(data, "tui.select.pageDown")) return "pageDown";
	if (keybindings.matches(data, "tui.select.confirm")) return "confirm";
	if (keybindings.matches(data, "tui.select.cancel")) return "cancel";
	if (matchesKey(data, "backspace")) return "backspace";
	if (matchesKey(data, "q")) return "quit";
	return undefined;
}

/** The footer line of either screen, painted dim. */
const isFooterLine = (line: string) => / · esc (close|back)$/.test(line);

/**
 * The `/monitors` explorer (NUT-240, `./src/monitors-screen.ts`): one custom
 * component with a list and a detail screen, created per call, reported
 * blocked while open, finished through `done()` only (docs/tui.md). It takes
 * the editor area, so its lines are cut to the width and its rows to what the
 * terminal leaves (`explorerRows`). The tails are read when the detail opens.
 */
async function showExplorer(ctx: ExtensionCommandContext, screen: MonitorsScreen, detailOf: (taskId: string) => Parameters<MonitorsScreen["open"]>[1] | undefined, widgetLines: () => number): Promise<void> {
	await ctx.ui.custom<undefined>(
		(tui, theme, keybindings, done) => {
			let cached: { width: number; rows: number; lines: string[] } | undefined;
			const invalidate = () => {
				cached = undefined;
			};
			return {
				render(width: number) {
					const rows = explorerRows(tui.terminal.rows, widgetLines());
					if (cached && cached.width === width && cached.rows === rows) return cached.lines;
					const paint = (line: string) => truncateToWidth(isFooterLine(line) ? theme.fg("dim", line) : line, width);
					cached = { width, rows, lines: screen.render(width, rows).lines.map(paint) };
					return cached.lines;
				},
				handleInput(data: string) {
					const key = explorerKey(data, keybindings);
					if (key === undefined) return;
					if (key === "confirm") {
						// Enter opens the job under the cursor, or re-reads the tails of the detail shown (no live follow).
						const id = screen.screen === "list" ? screen.selected?.id : screen.detailId;
						const detail = id ? detailOf(id) : undefined;
						if (id === undefined || !detail) return;
						screen.open(id, detail, screen.screen === "detail");
					} else if (screen.press(key) === "closed") {
						done(undefined);
						return;
					}
					invalidate();
					tui.requestRender();
				},
				invalidate,
			};
		},
		{ blocked: { kind: "question", message: "monitors" } },
	);
}

/** Format and deliver a notification to the agent of `pi` (triggers a turn when idle). */
function notify(pi: ExtensionAPI, notice: Notice): void {
	const { watch, lines, isFinal, reason, question, silentMs } = notice;
	const content = renderNotice(watch, lines, isFinal, reason, { question, silentMs });
	pi.sendMessage(
		{
			customType: "monitor-event",
			content,
			display: true,
			details: { taskId: watch.id, description: watch.description, isFinal, reason: reason ?? null, ...(question !== undefined ? { question } : {}), ...(silentMs !== undefined ? { silentMs } : {}) },
		},
		{ triggerTurn: true },
	);
}

/** The tool result shape pi expects from an operation's text + details; `isError` passes through (a refused parameter is an error result that keeps its details). */
function toResult(result: OpResult<unknown>) {
	return { content: [{ type: "text" as const, text: result.text }], details: result.details, ...(result.isError ? { isError: true } : {}) };
}

const MINUTES = DEFAULT_TIMEOUT_MS / 60000;
const HOURS = MAX_TIMEOUT_MS / 3_600_000;
const DEADLINE_TEXT = `The deadline ends the watch only — the job keeps running and you are told how to re-attach (monitor_attach). Default ${MINUTES} minutes, max ${HOURS} h and never beyond the job's TTL. Ignored when persistent is true.`;
const TTL_TEXT = "The job's time to live from its start: at expiry the job is killed (its whole process group) and recorded killed(ttl). Default 24 h, range 1 min – 7 days. timeout_ms never outlives it; persistent means no watch deadline, not an immortal job.";
const UNTIL_EXIT_TEXT = "No events notices at all: only the exit notice (plus deadline, blocked and stalled). For chatty jobs when you only need to know how they end.";
const STALL_MS_TEXT = "Opt-in stall detection: one stalled notice if the job prints nothing for this many ms (the job is never killed for it; the footer shows ⚠ until it prints again). Leave it off for jobs that are legitimately silent (until-loops with sleep).";
const QUIET_PARAMS = {
	notifyOn: Type.Optional(Type.String({ description: NOTIFY_ON_TEXT })),
	untilExit: Type.Optional(Type.Boolean({ description: UNTIL_EXIT_TEXT })),
	stallMs: Type.Optional(Type.Number({ minimum: 1000, description: STALL_MS_TEXT })),
};

const MonitorParams = Type.Object(
	{
		command: Type.Optional(
			Type.String({ description: "Shell command or script. Each new stdout line is an event; the job's exit ends the watch. Cannot be combined with ws." }),
		),
		ws: Type.Optional(
			Type.String({ description: "WebSocket URL (ws:// or wss://). Each text frame is an event; socket close ends the watch. Cannot be combined with command." }),
		),
		description: Type.String({ description: "Short human-readable description of what is being monitored (shown in notifications and monitor_list)." }),
		timeout_ms: Type.Optional(Type.Number({ minimum: 1000, description: `Watch deadline in ms. ${DEADLINE_TEXT}` })),
		persistent: Type.Optional(Type.Boolean({ description: "No watch deadline (the watch runs until the job exits, monitor_stop or the job's TTL)." })),
		ttl_ms: Type.Optional(Type.Number({ minimum: 60_000, maximum: 604_800_000, description: TTL_TEXT })),
		...QUIET_PARAMS,
	},
	{ $id: "MonitorParams" },
);

const MonitorAttachParams = Type.Object(
	{
		taskId: Type.String({ description: "ID of the job to watch (its monitor taskId, e.g. mon-1)." }),
		timeout_ms: Type.Optional(Type.Number({ minimum: 1000, description: `Watch deadline in ms for this watch. ${DEADLINE_TEXT} Omit every policy parameter to restore the job's last watch policy.` })),
		persistent: Type.Optional(Type.Boolean({ description: "No watch deadline for this watch. Omit every policy parameter to restore the job's last watch policy." })),
		...QUIET_PARAMS,
	},
	{ $id: "MonitorAttachParams" },
);

const MonitorStopParams = Type.Object(
	{
		taskId: Type.String({ description: 'ID of the monitor to stop, or "all" to stop every running one.' }),
	},
	{ $id: "MonitorStopParams" },
);

/**
 * The extension factory: pi calls it once per `AgentSession`, with that
 * session's `ExtensionAPI`. Everything here belongs to that one session: the
 * runtime (the jobs and watches started in it, the registry saves it makes),
 * the footer controller and the `pi` every notice goes to. The previous
 * session — `/new`, `/resume`, `/fork`, `/reload` — ran its own factory call
 * and its `session_shutdown` shut its own runtime down, so nothing of it
 * survives into this one: a shut-down runtime records and saves nothing, and
 * its watches are all ended (`runtime.shutdown()`), so it delivers nothing
 * either — and its `deliver` closes over *its* session's `pi`, never this one
 * (issue #13: a runtime kept at module scope stayed shut down for every
 * session after the first switch, and jobs started in them never reached the
 * registry).
 */
export default function monitorExtension(pi: ExtensionAPI) {
	let footer: FooterController | undefined;
	/** The monitors widget (NUT-215): one line per job above the editor, on the footer controller's tick. */
	let widget: FooterController<WidgetLine> | undefined;
	/** The pi session this AgentSession is (`ctx.sessionManager.getSessionId()`, read at every `session_start`): the owner of every job started here. Undefined until then. */
	let sessionId: string | undefined;
	/** Lines the widget shows right now (0 when none): the explorer's rows are the terminal's less these (they stack). */
	let widgetRows = 0;
	// Who starts a job here (NUT-186): the session — the key, the one whose next start is told about the job — and, as a label for
	// the listings, the herdr pane it runs in (herdr's own variable; a pane id is reused after a herdr restart, so never a key).
	const runtime = new MonitorRuntime({
		deliver: (notice) => notify(pi, notice),
		sessionCwd: () => process.cwd(),
		owner: () => (sessionId === undefined ? undefined : { sessionId, ...(process.env.HERDR_PANE_ID ? { paneId: process.env.HERDR_PANE_ID } : {}) }),
		// Both, not the footer only: the widget's timer runs while it is shown, so a job that never prints a line would never enter it.
		onJobsChanged: () => {
			footer?.refresh();
			widget?.refresh();
		},
		onEvent: () => widget?.refresh(),
	});

	pi.registerTool({
		name: "monitor",
		label: "Monitor",
		description: MONITOR_DESCRIPTION,
		promptSnippet: "start a background command (or WebSocket) and get notified on each event; the job outlives the watch",
		promptGuidelines: MONITOR_GUIDELINES,
		parameters: MonitorParams,
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		execute: async (_id, params) => toResult(runtime.start(params)),
	});

	pi.registerTool({
		name: "monitor_attach",
		label: "Attach Monitor",
		description: MONITOR_ATTACH_DESCRIPTION,
		promptSnippet: "resume notifications from a job whose watch ended (deadline) or that you are not watching",
		parameters: MonitorAttachParams,
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		execute: async (_id, params) => toResult(runtime.attach(params)),
	});

	pi.registerTool({
		name: "monitor_stop",
		label: "Stop Monitor",
		description:
			"Stop a monitor for good: a job's whole process group is killed (SIGTERM, SIGKILL after 5 s) and its watch ends without a notice; a WebSocket watch is closed. taskId \"all\" stops every running one.",
		parameters: MonitorStopParams,
		annotations: { destructiveHint: true },
		execute: async (_id, params) => toResult(runtime.stop(params)),
	});

	pi.registerTool({
		name: "monitor_list",
		label: "List Monitors",
		description: "List the jobs of the registry — from every pi session sharing it, running first, each with its watch status (attached, or ended and why) and the exit of the ended ones — plus this session's WebSocket watches.",
		parameters: Type.Object({}, { $id: "MonitorListParams" }),
		annotations: { readOnlyHint: true },
		execute: async () => toResult(runtime.list()),
	});

	pi.registerCommand("monitors", {
		description: "Explore the jobs: a list (↑↓ move, enter opens a job's last 30 log lines, esc closes); /monitors <id> opens one directly",
		handler: async (args, ctx) => {
			const id = args.trim();
			// Print / JSON mode, or a session without the interactive TUI: today's text, unchanged. One message,
			// whatever the number of lines: back-to-back notifies replace each other in the TUI, so only the last
			// line would be seen. A message is rendered as multi-line text.
			if (!ctx.hasUI || ctx.mode !== "tui") {
				const lines = runtime.lines();
				ctx.ui.notify(id ? runtime.detail(id).text : lines.length > 0 ? lines.join("\n") : NO_MONITORS_TEXT, "info");
				return;
			}
			const detailOf = (taskId: string) => runtime.detailLines(taskId);
			const jobs = runtime.explorerJobs();
			if (id) {
				// `/monitors <id>`: a known job opens its detail directly; an unknown id is one notification.
				if (!jobs.some((job) => job.id === id)) {
					ctx.ui.notify(runtime.detail(id).text, "info");
					return;
				}
				const screen = new MonitorsScreen(jobs, Date.now());
				const detail = detailOf(id);
				if (detail) screen.open(id, detail);
				await showExplorer(ctx, screen, detailOf, () => widgetRows);
				return;
			}
			if (jobs.length === 0) {
				ctx.ui.notify("No monitors.", "info");
				return;
			}
			await showExplorer(ctx, new MonitorsScreen(jobs, Date.now()), detailOf, () => widgetRows);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		footer?.stop();
		footer = undefined;
		widget?.stop();
		widget = undefined;
		sessionId = ctx.sessionManager.getSessionId(); // every reason alike: /reload fires it again on the same session, /new on a new one
		// Durable jobs (spec R3): reconcile the registry file, then — only when there is something to list — one
		// informational message about this session's own jobs (NUT-186): the ones still running and the ones that ended since its last shutdown.
		// `triggerTurn: false`: while the session is idle pi appends the message at once, without starting a turn
		// (extensions.md, "pi.sendMessage": "Without it, an idle session stores the message without starting a
		// turn"; agent-session.js sendCustomMessage → _appendCustomMessage); should the session be busy, it is
		// appended after the current turn ends, not steered into it ("`triggerTurn: false` while streaming - The
		// message is not steered or queued as a follow-up; it is appended after the current turn ends"). It sits
		// in the context *before* the user's next prompt, which stays the last thing said (pi 1.12.0 has no
		// "silent" delivery mode; `nextTurn` would inject the message after the prompt, and the model then read
		// it as the turn's only content — seen in the ticket #8 smoke). Reconcile runs in print / JSON mode too:
		// the registry must be true whatever the mode, on every `session_start` reason (startup, reload, new,
		// resume, fork — pi only reloads an idle session, so no reason is special-cased here).
		const detached = runtime.reconcile();
		if (detached !== undefined) {
			pi.sendMessage({ customType: "monitor-detached", content: detached.text, display: true, details: { reason: detached.details.reason, running: detached.details.running, ended: detached.details.ended } }, { triggerTurn: false });
		}
		if (!ctx.hasUI) return; // print / JSON mode: no footer (setStatus would be a no-op, the timer useless)
		// The status API takes a plain string: each segment of the line carries its own tone through the theme
		// (error = blocked, warning = stalled, dim otherwise). `ctx.ui.theme` is a getter, so a theme change applies.
		footer = new FooterController({
			render: () => {
				// Scoped to this session's directory plus what this session touched; every other running job is one collapsed count.
				const { jobs, elsewhere } = runtime.footerJobs();
				return formatFooter(jobs, Date.now(), { elsewhere });
			},
			sink: {
				set: (line) => ctx.ui.setStatus(STATUS_KEY, paintFooter(line, (tone, text) => ctx.ui.theme.fg(tone, text))),
				clear: () => ctx.ui.setStatus(STATUS_KEY, undefined),
			},
		});
		footer.start(); // no jobs → nothing set, no timer (AC a)
		// The widget (NUT-215): every job of the footer's set as its own line, cut to the terminal's width less pi's own padding (widgetWidth: 80 − 2 when unknown) so nothing wraps;
		// it ticks while shown, so an ended job is seen `ended` and leaves after its linger without a job running.
		widget = new FooterController<WidgetLine>({
			render: () => widgetLine(runtime.widgetJobs(), Date.now(), widgetWidth(process.stdout.columns)),
			needsTimer: () => true,
			sink: {
				set: (line) => {
					widgetRows = line.lines.length;
					ctx.ui.setWidget(WIDGET_KEY, line.lines);
				},
				clear: () => {
					widgetRows = 0;
					ctx.ui.setWidget(WIDGET_KEY, undefined);
				},
			},
		});
		widget.start();
	});

	// This session's runtime goes with it: watches detached, TTL timers cancelled, nothing killed; the next
	// session's factory call builds a fresh one, which reconciles at its own session_start.
	pi.on("session_shutdown", async () => {
		footer?.stop();
		footer = undefined;
		widget?.stop();
		widget = undefined;
		runtime.shutdown();
	});
}

export { NO_MONITORS_TEXT };
