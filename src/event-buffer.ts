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

	push(line: string): void {
		this.eventCount++;
		if (this.pending.length >= MAX_PENDING) {
			this.pending.shift();
			this.dropped++;
		}
		this.pending.push(line);
	}

	/** Take every pending line, leaving the buffer empty. Totals are kept. */
	drain(): string[] {
		const lines = this.pending;
		this.pending = [];
		return lines;
	}
}
