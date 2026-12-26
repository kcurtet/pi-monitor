/**
 * The running watches (by id) and the text `/monitors` and `monitor_list` show.
 * Pure: the map plus formatting; the glue owns one instance.
 */

import type { WatchCore } from "./watch-core.ts";

export const NO_MONITORS_TEXT = "No running monitors.";

/** A record with a `core` (the glue adds its bash/ws handles next to it). */
export interface WatchLike {
	core: WatchCore;
}

export class WatchRegistry<W extends WatchLike> {
	private readonly watches = new Map<string, W>();

	add(watch: W): void {
		this.watches.set(watch.core.id, watch);
	}

	get(id: string): W | undefined {
		return this.watches.get(id);
	}

	remove(id: string): void {
		this.watches.delete(id);
	}

	list(): W[] {
		return [...this.watches.values()];
	}

	get size(): number {
		return this.watches.size;
	}

	clear(): void {
		this.watches.clear();
	}
}

/** One line per watch for `/monitors` (shown via `ctx.ui.notify`). */
export function formatMonitorsLine(watch: WatchCore, now = Date.now()): string {
	return `${watch.id} [${watch.kind}] ${watch.description} — ${watch.events.eventCount} events, ${Math.round((now - watch.startedAt) / 1000)}s`;
}

/** The `monitor_list` text: the bullet list, or the no-monitors message. */
export function formatMonitorList(watches: WatchCore[], now = Date.now()): string {
	if (watches.length === 0) return NO_MONITORS_TEXT;
	return watches.map((w) => `- ${w.id} [${w.kind}] ${w.description} — ${w.events.eventCount} events, running ${Math.round((now - w.startedAt) / 1000)}s`).join("\n");
}

/** The `details.watches` payload of `monitor_list`. */
export function monitorListDetails(watches: WatchCore[], now = Date.now()) {
	return watches.map((w) => ({
		taskId: w.id,
		description: w.description,
		kind: w.kind,
		secondsRunning: Math.round((now - w.startedAt) / 1000),
		events: w.events.eventCount,
	}));
}
