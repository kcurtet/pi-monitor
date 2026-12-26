/**
 * The stalled flag, pure (no pi, no Node I/O, no timers): the **job** flag a
 * watch with `stallMs` raises when the job has been silent that long (spec
 * R6, opt-in / D3). Like the blocked flag (`./blocked.ts`) it lives on the
 * job record, so the footer and `monitor_list` read it whether or not a
 * watch is attached; unlike it, only a watch can *raise* it — the silence is
 * measured by the watch's timer (`./stall-timer.ts`) and the runtime decides.
 *
 * Once per silent period: the raise happens once per silence, any output
 * line clears the flag (the runtime's, watch or not), and the job's end
 * clears it too. A stall never kills the job.
 */

/** What carries the flag: the job record (or anything with a `stalled` field). */
export interface StallFlag {
	stalled: boolean;
}

/** Raises the flag; true when this call raised it (a new silent period), false when it was already up. */
export function raiseStall(flag: StallFlag): boolean {
	if (flag.stalled) return false;
	flag.stalled = true;
	return true;
}

/** Clears the flag (output resumed, or the job ended). */
export function clearStall(flag: StallFlag): void {
	flag.stalled = false;
}
