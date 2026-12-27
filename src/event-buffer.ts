import { MAX_EVENTS_PER_NOTICE, MAX_PENDING } from "./policy.ts";

/**
 * Lines waiting to be delivered in the next notification, the watch's
 * running totals, and the tail: the last `MAX_EVENTS_PER_NOTICE` lines pushed,
 * delivered or not — what the final notice carries. A quiet watch
 * (`untilExit`, `./watch-core.ts`) records its lines instead of pushing them:
 * counted and tailed, never buffered, never dropped. Pure bookkeeping: no
 * timers, no delivery.
 */
export class EventBuffer {
	pending: string[] = [];
	/** Every line ever pushed, including dropped ones. */
	eventCount = 0;
	/** Lines evicted from `pending` by the drop-oldest cap. */
	dropped = 0;
	/** Per pending line: exempt from the cap (a `::monitor-blocked::` marker is never dropped). */
	private readonly kept: boolean[] = [];
	/** The tail ring, oldest first: every pushed line, capped at `MAX_EVENTS_PER_NOTICE`; draining leaves it alone. */
	private readonly tail: string[] = [];

	/**
	 * Appends a line. Over the cap the oldest line is dropped — the oldest
	 * *ordinary* one when the new line (or an older one) is `keep`ped: a kept
	 * line only goes when every pending line is kept, so the cap always holds.
	 */
	push(line: string, keep = false): void {
		this.record(line);
		if (this.pending.length >= MAX_PENDING) {
			const victim = this.kept.indexOf(false);
			this.remove(victim < 0 ? 0 : victim);
		}
		this.pending.push(line);
		this.kept.push(keep);
	}

	/**
	 * A line that only counts and joins the tail — never `pending`, so never
	 * dropped: a quiet watch's final notice is the tail alone, however long the
	 * output. The one place the count and the tail are written (`push` goes
	 * through it).
	 */
	record(line: string): void {
		this.eventCount++;
		if (this.tail.length >= MAX_EVENTS_PER_NOTICE) this.tail.shift();
		this.tail.push(line);
	}

	/** Take every pending line, leaving the buffer empty. Totals and tail are kept. */
	drain(): string[] {
		const lines = this.pending;
		this.pending = [];
		this.kept.length = 0;
		return lines;
	}

	/** A copy of the tail, oldest first: the final notice's lines. */
	tailLines(): string[] {
		return [...this.tail];
	}

	private remove(index: number): void {
		this.pending.splice(index, 1);
		this.kept.splice(index, 1);
		this.dropped++;
	}
}
