/**
 * pi-monitor — Monitor tool for pi, modeled on Claude Code's Monitor tool.
 *
 * The agent starts a watch on a shell command (each stdout line is an event,
 * exit ends the watch) or a WebSocket (each text frame is an event, close ends
 * the watch). The tool returns immediately with a taskId; events are delivered
 * later as custom messages that trigger a turn when the agent is idle.
 *
 * A command runs as the leader of its own process group with its output appended
 * to two log files under pi's agent dir; notices are produced by tailing those
 * files and name them. Expiry / process exit send one final notification.
 * `monitor_stop` kills the whole group, `monitor_list` lists running watches.
 *
 * Layout: this file is the pi-facing glue (tool registration, the `/monitors`
 * command, the session hook, notice delivery). Everything else lives in ./src
 * as Node-only modules covered by `node --test` with real processes.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { createBashWatch, type BashWatch } from "./src/bash-watch.ts";
import { renderNotice } from "./src/notice.ts";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from "./src/policy.ts";
import { WatchRegistry, formatMonitorList, formatMonitorsLine, monitorListDetails } from "./src/registry.ts";
import { createTaskIdAssigner } from "./src/task-id.ts";
import { WatchCore, type Notice } from "./src/watch-core.ts";

interface Watch {
	core: WatchCore;
	bash?: BashWatch;
	ws?: WebSocket;
}

let pi: ExtensionAPI;
const registry = new WatchRegistry<Watch>();
const taskId = createTaskIdAssigner();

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

function forget(core: WatchCore): void {
	registry.remove(core.id);
}

function startBashWatch(id: string, command: string, description: string, timeoutMs: number): Watch {
	const bash = createBashWatch({ id, description, command, timeoutMs, deliver: notify, onEnded: forget });
	return { core: bash.core, bash };
}

function startWsWatch(id: string, url: string, description: string, timeoutMs: number): Watch {
	const core = new WatchCore({ id, description, kind: "ws", deliver: notify, onEnded: forget });
	const ws = new WebSocket(url);
	ws.addEventListener("message", (ev) => {
		const text = typeof ev.data === "string" ? ev.data : "[binary frame]";
		for (const line of text.split("\n")) {
			if (line.trim()) core.push(line);
		}
	});
	ws.addEventListener("close", () => core.finalize("socket closed"));
	ws.addEventListener("error", () => core.push("[socket error]"));
	core.armDeadline(timeoutMs, () => {
		closeSocket(ws);
		core.finalize("timeout");
	});
	return { core, ws };
}

function closeSocket(ws: WebSocket | undefined): void {
	try {
		ws?.close();
	} catch {
		// already closed
	}
}

const MonitorParams = Type.Object(
	{
		command: Type.Optional(
			Type.String({ description: "Shell command or script. Each stdout line is an event; exit ends the watch. Cannot be combined with ws." }),
		),
		ws: Type.Optional(
			Type.String({ description: "WebSocket URL (ws:// or wss://). Each text frame is an event; socket close ends the watch. Cannot be combined with command." }),
		),
		description: Type.String({ description: "Short human-readable description of what is being monitored (shown in notifications)." }),
		timeout_ms: Type.Optional(
			Type.Number({
				minimum: 1000,
				description: `Kill the monitor after this deadline in ms. Default ${DEFAULT_TIMEOUT_MS}ms, max ${MAX_TIMEOUT_MS}ms. Ignored when persistent is true. You are notified at expiry and can re-arm.`,
			}),
		),
		persistent: Type.Optional(Type.Boolean({ description: "Run for the lifetime of the session (no timeout). Stop it with monitor_stop." })),
	},
	{ $id: "MonitorParams" },
);

const MonitorStopParams = Type.Object(
	{
		taskId: Type.String({ description: "ID of the monitor task to stop." }),
	},
	{ $id: "MonitorStopParams" },
);

export default function monitorExtension(api: ExtensionAPI) {
	pi = api;

	pi.registerTool({
		name: "monitor",
		label: "Monitor",
		description:
			"Stream events from a background process as live notifications. Provide a shell `command` (each stdout line is an event; exit ends the watch) or a `ws` WebSocket URL (each text frame is an event; close ends the watch) — exactly one of the two. " +
			"Use for: log tails (`tail -f`), watching a build/test run, polling until a condition (`until <check>; do sleep 2; done`), waiting for CI (`gh run watch`). " +
			"Returns immediately with a taskId; do NOT sleep or poll afterwards — you will be notified with the events, and they may arrive while you are waiting for the user. " +
			`Default deadline is ${DEFAULT_TIMEOUT_MS / 60000} minutes (extend with timeout_ms, max ${MAX_TIMEOUT_MS / 60000} minutes) or use persistent for session-length watches.`,
		promptSnippet: "watch a background command or WebSocket and get notified on each event",
		promptGuidelines: [
			"Do not sleep between commands that can run immediately — just run them.",
			"To wait for a condition, use monitor with an until-loop (e.g. `until <check>; do sleep 2; done`) instead of sleeping: you get a notification when the loop exits.",
			"For one-shot 'wait until done', prefer starting the command with monitor anyway and reacting to its exit notification.",
			"Do not re-check a monitor: notifications arrive by themselves.",
		],
		parameters: MonitorParams,
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		execute: async (_id, params) => {
			const hasCmd = params.command !== undefined;
			const hasWs = params.ws !== undefined;
			if (hasCmd === hasWs) {
				throw new Error("Provide exactly one of `command` or `ws`.");
			}
			if (params.ws !== undefined && !/^wss?:\/\//i.test(params.ws)) {
				throw new Error("`ws` must be a ws:// or wss:// URL.");
			}
			const persistent = params.persistent === true;
			const timeoutMs = persistent ? 0 : Math.min(params.timeout_ms ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
			const id = taskId();
			const watch = params.command !== undefined
				? startBashWatch(id, params.command, params.description, timeoutMs)
				: startWsWatch(id, params.ws!, params.description, timeoutMs);
			registry.add(watch);
			const expiry = persistent ? "persistent — runs until monitor_stop or session end" : `expires in ${Math.round(timeoutMs / 1000)}s unless the source ends first`;
			return {
				content: [{ type: "text", text:
					`Monitor started (task ${watch.core.id}, ${params.command !== undefined ? "command" : "websocket"}, ${expiry}). ` +
					"You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply." }],
				details: { taskId: watch.core.id, kind: watch.core.kind, timeoutMs, persistent, description: watch.core.description },
			};
		},
	});

	pi.registerTool({
		name: "monitor_stop",
		label: "Stop Monitor",
		description: "Stop a running monitor started with the monitor tool.",
		parameters: MonitorStopParams,
		annotations: { destructiveHint: false },
		execute: async (_id, params) => {
			const watch = registry.get(params.taskId);
			if (!watch) {
				return { content: [{ type: "text", text: `No running monitor with taskId ${params.taskId}. Use monitor_list to see running watches.` }], details: undefined };
			}
			watch.bash?.stop();
			closeSocket(watch.ws);
			watch.core.finalize("stopped");
			return { content: [{ type: "text", text: `Monitor ${params.taskId} (${watch.core.description}) stopped. ${watch.core.events.eventCount} events total.` }], details: { stopped: params.taskId } };
		},
	});

	pi.registerTool({
		name: "monitor_list",
		label: "List Monitors",
		description: "List currently running monitors.",
		parameters: Type.Object({}, { $id: "MonitorListParams" }),
		annotations: { readOnlyHint: true },
		execute: async () => {
			const list = registry.list().map((w) => w.core);
			return { content: [{ type: "text", text: formatMonitorList(list) }], details: { watches: monitorListDetails(list) } };
		},
	});

	pi.registerCommand("monitors", {
		description: "List running monitors",
		handler: async (_args, ctx) => {
			const list = registry.list();
			if (list.length === 0) {
				ctx.ui.notify("No running monitors", "info");
				return;
			}
			for (const w of list) ctx.ui.notify(formatMonitorsLine(w.core), "info");
		},
	});

	pi.on("session_shutdown", async () => {
		for (const watch of registry.list()) {
			watch.core.dispose(); // suppress final notification on shutdown
			if (watch.bash) watch.bash.dispose();
			else closeSocket(watch.ws);
		}
		registry.clear();
	});
}
