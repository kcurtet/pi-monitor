import { MAX_PENDING } from "./policy.ts";

/**
 * Lines waiting to be delivered in the next notification, plus the watch's
 * running totals. Pure bookkeeping: no timers, no delivery.
 */
export class EventBuffer {
	pending: string[] = [];
	/** Every line ever pushed, including dropped ones. */
	eventCount = 0;
	/** Lines evicted from `pending` by the drop-oldest cap. */
	dropped = 0;
	/** Per pending line: exempt from the cap (a `::monitor-blocked::` marker is never dropped). */
	private readonly kept: boolean[] = [];

	/**
	 * Appends a line. Over the cap the oldest line is dropped — the oldest
	 * *ordinary* one when the new line (or an older one) is `keep`ped: a kept
	 * line only goes when every pending line is kept, so the cap always holds.
	 */
	push(line: string, keep = false): void {
		this.eventCount++;
		if (this.pending.length >= MAX_PENDING) {
			const victim = this.kept.indexOf(false);
			this.remove(victim < 0 ? 0 : victim);
		}
		this.pending.push(line);
		this.kept.push(keep);
	}

	/** Take every pending line, leaving the buffer empty. Totals are kept. */
	drain(): string[] {
		const lines = this.pending;
		this.pending = [];
		this.kept.length = 0;
		return lines;
	}

	private remove(index: number): void {
		this.pending.splice(index, 1);
		this.kept.splice(index, 1);
		this.dropped++;
	}
}
