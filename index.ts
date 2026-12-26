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
 * `monitor_stop` kills a job (its whole process group), silently.
 *
 * Layout: this file is the pi-facing glue (tool registration, the `/monitors`
 * command, the session hook, notice delivery). Everything else lives in ./src
 * as Node-only modules covered by `node --test` with real processes; the
 * operations behind the tools are in ./src/runtime.ts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { renderNotice } from "./src/notice.ts";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from "./src/policy.ts";
import { NO_MONITORS_TEXT } from "./src/registry.ts";
import { MonitorRuntime } from "./src/runtime.ts";
import type { OpResult } from "./src/runtime.ts";
import type { Notice } from "./src/watch-core.ts";

let pi: ExtensionAPI;
const runtime = new MonitorRuntime({ deliver: notify });

/** Format and deliver a notification to the agent (triggers a turn when idle). */
function notify(notice: Notice): void {
	const { watch, lines, isFinal, reason } = notice;
	const content = renderNotice(watch, lines, isFinal, reason);
	pi.sendMessage(
		{
			customType: "monitor-event",
			content,
			display: true,
			details: { taskId: watch.id, description: watch.description, isFinal, reason: reason ?? null },
		},
		{ triggerTurn: true },
	);
}

/** The tool result shape pi expects from an operation's text + details. */
function toResult(result: OpResult) {
	return { content: [{ type: "text" as const, text: result.text }], details: result.details };
}

const MINUTES = DEFAULT_TIMEOUT_MS / 60000;
const HOURS = MAX_TIMEOUT_MS / 3_600_000;
const DEADLINE_TEXT = `The deadline ends the watch only — the job keeps running and you are told how to re-attach (monitor_attach). Default ${MINUTES} minutes, max ${HOURS} h. Ignored when persistent is true.`;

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
		persistent: Type.Optional(Type.Boolean({ description: "No watch deadline (the watch runs until the job exits, monitor_stop or session end)." })),
	},
	{ $id: "MonitorParams" },
);

const MonitorAttachParams = Type.Object(
	{
		taskId: Type.String({ description: "ID of the job to watch (its monitor taskId, e.g. mon-1)." }),
		timeout_ms: Type.Optional(Type.Number({ minimum: 1000, description: `Watch deadline in ms for this watch. ${DEADLINE_TEXT} Omit both policy parameters to restore the job's last watch policy.` })),
		persistent: Type.Optional(Type.Boolean({ description: "No watch deadline for this watch. Omit both policy parameters to restore the job's last watch policy." })),
	},
	{ $id: "MonitorAttachParams" },
);

const MonitorStopParams = Type.Object(
	{
		taskId: Type.String({ description: 'ID of the monitor to stop, or "all" to stop every running one.' }),
	},
	{ $id: "MonitorStopParams" },
);

export default function monitorExtension(api: ExtensionAPI) {
	pi = api;

	pi.registerTool({
		name: "monitor",
		label: "Monitor",
		description:
			"Start a background job and watch its output as live notifications. Provide a shell `command` (each stdout line is an event; the job's exit ends the watch) or a `ws` WebSocket (each text frame is an event; close ends the watch) — exactly one of the two. " +
			"Use for: log tails (`tail -f`), watching a build/test run, polling until a condition (`until <check>; do sleep 2; done`), waiting for CI (`gh run watch`). " +
			"Returns immediately with a taskId and the log paths; do NOT sleep or poll afterwards — you will be notified with the events, and they may arrive while you are waiting for the user. " +
			`The watch ends after ${MINUTES} minutes (timeout_ms, max ${HOURS} h) or at the job's exit; the job itself keeps running — monitor_attach watches it again, monitor_stop kills it. Use persistent for a watch without a deadline.`,
		promptSnippet: "start a background command (or WebSocket) and get notified on each event; the job outlives the watch",
		promptGuidelines: [
			"Do not sleep between commands that can run immediately — just run them.",
			"To wait for a condition, use monitor with an until-loop (e.g. `until <check>; do sleep 2; done`) instead of sleeping: you get a notification when the loop exits.",
			"For one-shot 'wait until done', prefer starting the command with monitor anyway and reacting to its exit notification.",
			"Do not re-check a monitor: notifications arrive by themselves.",
			"When a watch ends at its deadline the job is still running: use monitor_attach to keep receiving its output, or monitor_stop it once it is no longer needed — never start the command again for that.",
		],
		parameters: MonitorParams,
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		execute: async (_id, params) => toResult(runtime.start(params)),
	});

	pi.registerTool({
		name: "monitor_attach",
		label: "Attach Monitor",
		description:
			"Watch again a job started with monitor in this session (same taskId): its new output from now on is delivered as events (nothing is replayed — the log files hold the earlier output), one notice when it exits, and the watch ends at its deadline like a fresh one. " +
			"With neither timeout_ms nor persistent it restores the job's last watch policy. " +
			"A job that already ended is answered with its exit info and the last lines of its logs, and no watch is created; a job with an active watch cannot get a second one.",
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
		description: "List the jobs of this session — running first, each with its watch status (attached, or ended and why) and the exit of the ended ones — plus the WebSocket watches.",
		parameters: Type.Object({}, { $id: "MonitorListParams" }),
		annotations: { readOnlyHint: true },
		execute: async () => toResult(runtime.list()),
	});

	pi.registerCommand("monitors", {
		description: "List jobs and watches",
		handler: async (_args, ctx) => {
			const lines = runtime.lines();
			if (lines.length === 0) {
				ctx.ui.notify("No running monitors", "info");
				return;
			}
			for (const line of lines) ctx.ui.notify(line, "info");
		},
	});

	pi.on("session_shutdown", async () => {
		runtime.shutdown();
	});
}

export { NO_MONITORS_TEXT };
