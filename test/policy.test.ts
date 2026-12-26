import assert from "node:assert/strict";
import test from "node:test";

import {
	DEFAULT_TIMEOUT_MS,
	FLUSH_INTERVAL_MS,
	MAX_EVENTS_PER_NOTICE,
	MAX_LINE_LENGTH,
	MAX_PENDING,
	MAX_TIMEOUT_MS,
	resolveWatchPolicy,
} from "../src/policy.ts";

test("policy constants: v0.1 values (they are baked into the tool description and notices) except the maximum deadline, 24 h since ticket #4", () => {
	assert.equal(DEFAULT_TIMEOUT_MS, 600_000);
	assert.equal(MAX_TIMEOUT_MS, 86_400_000);
	assert.equal(FLUSH_INTERVAL_MS, 2_000);
	assert.equal(MAX_EVENTS_PER_NOTICE, 15);
	assert.equal(MAX_LINE_LENGTH, 500);
	assert.equal(MAX_PENDING, 200);
});

test("policy: a deadline of 0 or less is not a deadline — it falls back to the default (only reachable from the Node runtime; pi's schema enforces minimum 1000)", () => {
	for (const timeout_ms of [0, -5]) {
		assert.deepEqual(resolveWatchPolicy({ timeout_ms }), { timeoutMs: DEFAULT_TIMEOUT_MS, persistent: false }, `timeout_ms ${timeout_ms}: the default, never a resolved deadline of ${timeout_ms}`);
		assert.equal(resolveWatchPolicy({ timeout_ms }, { defaultMs: 500 }).timeoutMs, 500, `timeout_ms ${timeout_ms}: the injected default`);
	}
	assert.deepEqual(resolveWatchPolicy({ timeout_ms: 0, persistent: true }), { timeoutMs: 0, persistent: true }, "persistent still wins, and is the only resolved policy with no deadline");
});
