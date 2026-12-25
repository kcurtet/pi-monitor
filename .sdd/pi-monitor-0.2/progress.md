# Ledger — spec: #1

Ticket: #2 — prefactor: pure modules + glue, node --test harness, typecheck (no behavior change). Branch `hd/pi-monitor-t2`, worktree `/home/kx/dev/.hd-worktrees/pi-monitor-t2`. Node v24.24.0, pi 1.12.0.

## Acceptance criteria → evidence

- [x] AC1 Pure modules extracted; tests cover id assignment, the event buffer (15-line / 500-char per-notice caps, drop-oldest with dropped count) and the notification text for events, clean exit and timeout — all green. Evidence: `node --test` → `tests 13, pass 13, fail 0`, exit 0. Files: `test/task-id.test.ts`, `test/event-buffer.test.ts`, `test/notice.test.ts`, `test/policy.test.ts` against `src/task-id.ts`, `src/event-buffer.ts`, `src/notice.ts`, `src/policy.ts`.
- [x] AC2 Typecheck config exits 0 against the installed pi's types. Evidence: `npx -y -p typescript tsc -p tsconfig.check.json` → exit 0 (TypeScript 7.1.2 from the npx cache); cross-checked with classic `npx -y -p typescript@5 tsc -p tsconfig.check.json` → exit 0 (5.9.3). Config committed; `types`/`typeRoots`/`paths` point at `~/.pi/agent/install/releases/1.12.0/node_modules`.
- [x] AC3 No `node_modules`, no dependency additions; `node --test` passes from the repo root. Evidence: `ls -a` in the worktree shows no `node_modules` and no lockfile; `git diff aa1d9eb -- package.json` is empty (package.json untouched); `.gitignore` added for `node_modules/` and lockfiles.
- [ ] AC4 Symlinked into pi's extensions dir, `/reload`, tools behave as in v0.1 (start, notice, stop, list) — NOT verified: the task's hard rules forbid symlinking into `~/.pi/agent/extensions/` and the user's live pi already loads this extension as a package. Substitute evidence (headless, `-e` flag, no symlink): `pi -ne -ns -nc --no-session -e <worktree>/index.ts -p 'reply with exactly: ok'` → stdout `ok`, stderr 0 bytes, exit 0 (extension loaded, factory ran). Deeper: `… -p "Use the monitor tool with command 'echo smoke-ok' and description 'smoke', then when the notification arrives reply with the text it carried"` → stdout `smoke-ok`, stderr 0 bytes, exit 0 in 9 s: the tool ran, the clean-exit notice triggered a turn and print mode processed it. `monitor_stop`, `monitor_list`, `/monitors` and `/reload` were not exercised in a live TUI — left for the orchestrator/Kevin (same-behavior argument below covers their wording).
- [x] AC5 README has the Development section (layout, tests, typecheck, dev loop with symlink + `/reload`, headless smoke).

## Same-behavior evidence

- String proof (TypeScript 5.9 API script, run from /tmp against `git show aa1d9eb:index.ts` vs new `index.ts` + `src/*.ts`): all 107 distinct string literals / template chunks of v0.1 are present with identical text; the only count deltas are the header chunks `[Monitor `, ` — `, `]` (1→2 / 3→4) because the header template now lives in both notice formatters instead of one shared `notify`. Property-name deltas are only the `pending`/`eventCount`/`dropped` watch fields folded into `events` (EventBuffer). Tool names, parameter names, `customType`, `details` keys, `/monitors` text and every notice string are byte-identical.
- Logic kept verbatim in glue: spawn options, line splitting, timers (`unref`), kill path, `finalize` conditions, `session_shutdown`. Ids keep being a per-runtime counter that `session_shutdown` does not reset (as in v0.1).

Ruling: module layout — pure modules in `src/` (`policy.ts`, `task-id.ts`, `event-buffer.ts`, `notice.ts`); all pi-facing glue stays in the root `index.ts` so the package entry (`./index.ts`) is unchanged. Future glue (spawn/kill/tail) can join `src/` without moving the entry.
Ruling: `exitReason(code, signal)` (the `exited cleanly` / `exited (code N|SIGNAL)` wording) moved into the pure notice module — it only produces notice text; the glue passes the close-event args through.
Ruling: `formatFinalNotice` keeps v0.1's `?? "source ended"` fallback although every caller passes a reason (unreachable today) — removing it would be a behavior decision, not a prefactor.
Ruling: module-scope state (`pi`, `watches`, id counter) is retained in the glue; durability/reload semantics are ticket #3+ scope (spec problem 2), not this prefactor.
Ruling: `tsconfig.check.json` uses absolute paths to the pi 1.12.0 install (tsconfig has no env/home expansion; a relative path would break across checkouts). Bump the release path on pi upgrade (documented in README). Checked green with both TS 7.1.2 and TS 5.9.3.
Ruling: tests live in `test/*.test.ts`; Node 24's default `node --test` discovery picks up `.ts` files, so plain `node --test` from the root is the test command (no script, no glob).
Ruling: the ticket's "drop-oldest with a dropped count" is the 200-line pending buffer; the 15-line per-notice cap keeps the *first* 15 lines and reports `+N more`. Both are characterized exactly as v0.1 does it.
Ruling: smoke commands add `--no-session` (not in the prescribed command) so the runs leave no session file behind.
Ruling: a `.gitignore` (`node_modules/`, npm/pnpm/yarn lockfiles) was added to enforce the no-dependency rule; no dependency was added.

## Review (fresh-context, branch `hd/pi-monitor-t2` vs `aa1d9eb`)

VERDICT: MERGE — 0 critical, 0 important, 5 minor. Evidence beyond the implementer's: differential run of v0.1 vs new glue under an identical fake `ExtensionAPI` → identical tool results / notifies / `sendMessage` payloads (14 / 1 / 5); tsconfig error injection (5 injected errors caught, exit 2, so `skipLibCheck`/`paths` hide nothing); every README smoke flag verified against pi 1.12.0 `cli.md`; AST string compare 107/107 v0.1 literals present.

minor (deferred): M1 `tsconfig.check.json` hardcodes `/home/kx/...` paths while `README.md:33` describes them as `~/...` — add a README sentence ("edit the absolute paths for your machine") or a resolution strategy.
minor (deferred): M2 `package.json` has no `"type": "module"`, so `node --test` prints 4 `MODULE_TYPELESS_PACKAGE_JSON` warnings (green but noisy) — document or silence it without touching the manifest pi loads.
minor (deferred): M3 `test/policy.test.ts` pins the six constants (change detector, not behaviour) — stronger: assert the rendered tool-description / notice strings.
minor (deferred): M4 `EventBuffer.pending` is a public mutable field read by the glue (`index.ts`) — a `size`/`isEmpty` getter; `src/notice.ts` keeps the unreachable `?? "source ended"` fallback (v0.1 parity).
minor (deferred): M5 this ledger is tracked in the repo — intended (AGENTS.md: ledger in `.sdd/<feature>/progress.md`); confirmed, no action.

Ruling: AC4 (`/reload` + `/monitors` in a live TUI) is deferred to the feature's final verification with Kevin — his live pi loads the package from `git:…/pi-monitor` (origin), so TUI parity can only be checked after a push. Headless evidence instead: implementer ran load + start→notice; orchestrator ran start→stop→list with a session trace (`monitor {"command":"sleep 300"}` → `monitor_stop {"taskId":"mon-1"}` → `monitor_list {}` → `No running monitors.`, exit 0, stderr empty).
Ruling: M1–M4 are not fixed on this branch — each is a one-line README/encapsulation change, deferred to closeout (`creating-issues`) so the merged branch is exactly what was reviewed.

Ticket #2: complete (commits 93b8989..556fe49, merge ef4d9aa on main; tests: `node --test` → 13/13 on main, `npx -y -p typescript tsc -p tsconfig.check.json` → exit 0, headless load smoke on main → `ok`).
