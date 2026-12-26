/**
 * The text of the tool results (pure): what `monitor`, `monitor_attach` and
 * `monitor_stop` answer. The runtime fills in the values; these functions
 * only build the strings.
 */

import type { WatchPolicy } from "./policy.ts";
import type { LogPaths } from "./paths.ts";

const seconds = (ms: number) => Math.max(0, Math.round(ms / 1000));

/** `…watch ends in 60s unless the job exits first — the job itself keeps running` / `…persistent — …`. */
export function formatWatchExpiry(policy: WatchPolicy, noun: "job" | "source" = "job"): string {
	if (policy.persistent) return `persistent — runs until monitor_stop or session end`;
	return `watch ends in ${seconds(policy.timeoutMs)}s unless the ${noun} exits first — the job itself keeps running`;
}

export function formatStarted(view: { id: string; description: string; kind: "command" | "websocket"; policy: WatchPolicy; logs: LogPaths | undefined }): string {
	const expiry = view.policy.persistent ? formatWatchExpiry(view.policy) : formatWatchExpiry(view.policy, view.kind === "command" ? "job" : "source");
	const logs = view.logs ? ` Logs: ${view.logs.stdout} (stderr: ${view.logs.stderr}).` : "";
	return (
		`Monitor started (task ${view.id}, ${view.kind}, ${expiry}).${logs} ` +
		"You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply."
	);
}

function cap(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

export function formatAttachResult(view: { id: string; description: string; policy: WatchPolicy; runningMs: number }): string {
	return (
		`Attached to job ${view.id} (${view.description}, running ${seconds(view.runningMs)}s): its new output from now on is delivered as events (nothing is replayed — read the log files for earlier output), then one notice when it exits. ` +
		`${cap(formatWatchExpiry(view.policy))}. Keep working — do not poll or sleep.`
	);
}

export function formatStopped(view: { id: string; description: string; kind: "job" | "ws" }): string {
	if (view.kind === "ws") return `Stopped ${view.id} (${view.description}): the WebSocket watch ended without a notice.`;
	return `Stopped ${view.id} (${view.description}): its process group was signalled (SIGTERM, SIGKILL after 5 s) and its watch ended without a notice.`;
}
