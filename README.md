# pi-monitor

Monitor tool for [pi](https://github.com/earendil-works/pi), modeled on Claude Code's Monitor tool.

The agent starts a **job** with a shell command (each new stdout line is an event; the job's exit ends the watch) or a **WebSocket** watch (each text frame is an event; close ends the watch). The tool returns immediately with a `taskId`; events are delivered later as messages that trigger a turn when the agent is idle — no polling, no sleeping.

## Jobs and watches

A **job** is the process `monitor` started (its own process group, output in two log files); a **watch** is a subscription to that output. They are separate things with the same id (`mon-N`), and the watch is the ephemeral one:

- **The deadline ends the watch, never the job.** `timeout_ms` (default 10 min, max 24 h, never beyond the job's TTL) ends the watch only: the `deadline` notice says the job is still running and how to re-attach. The job keeps running and writing to its logs. `persistent: true` = no watch deadline — **not** an immortal job: it is still killed at its TTL. A WebSocket watch has no job, so its deadline just ends it (re-arm with a new `monitor`).
- **Re-attach after a deadline:** `monitor_attach({ "taskId": "mon-N" })` adds a new watch on the running job. It delivers the job's *new* output (nothing is replayed — the log files hold the earlier output; a line the job was still writing at the deadline is not flushed into the deadline notice, and since the new watch starts at the end of the files its remainder may arrive as a fragment — the log files are the source of truth), one notice when the job exits, and ends at its own deadline like a fresh watch. With neither `timeout_ms` nor `persistent` it restores the job's last watch policy. Only one watch per job: attaching to a job that already has one is refused.
- **Attaching to an ended job** returns its exit (`exit 0`, `signal SIGTERM`, …) and its last lines instead, and creates no watch: the last 15 lines of each log file (the per-notice cap), each cut to 500 characters, stderr tagged `[stderr]`. Jobs stay listed for the rest of the session after they end.
- **`monitor_stop` is the only way to kill a job on request.** It signals the whole process group (SIGTERM, SIGKILL after 5 s) and ends the watch *silently* — there is no "stopped" notice, and events still pending at that moment are dropped on purpose (an explicit stop asks for no notice; the log files are the source of truth). `taskId: "all"` stops every running job and WebSocket watch; with nothing running it says so. A job that already ended has nothing to stop: its watch ended with it, and a background child it left behind is not killed on request (see `&` below). The other way a job ends is its **TTL** (`ttl_ms`, default 24 h): at expiry it is killed like `monitor_stop` does and recorded `killed(ttl)`. Leaving the session ends nothing — jobs outlive pi (see "What happens across restarts").

## Quiet watches: `notifyOn`, `untilExit`, `stallMs`

Every `events` notice triggers a turn when the agent is idle, so a chatty job costs one turn per notice. Three optional policy parameters — on `monitor` and on `monitor_attach` alike — keep a watch quiet:

- **`notifyOn`** — a JavaScript regular expression, written as `tick`, `/tick/` or `/tick/i`: `tick` and `/tick/` are the same pattern, and `/tick/i` the same source with flag `i` (`/tick/` is not a regex matching slashes — a leading `/` opens the literal spelling, closed by the next unescaped `/`, and what follows is its flags: `i`, `m`, `s`, nothing else; a pattern that itself starts with a slash escapes it, `\/api\/`). Case-sensitive unless `i`; an empty source (`//`) is no filter, like `""`. It is matched against each line of **stdout or stderr** (the raw line, before the `[stderr]` tag). Only matching lines become events; **everything still goes to the log files**, and every notice names them; the tool result shows the effective regex (`Only lines matching /tick/i become events`). The pattern runs on every raw line in pi's own thread, so keep it simple — avoid catastrophic backtracking (`(a+)+$` against a long line would freeze the session); limiting it by code is out of scope. Use it on a busy `tail -f` (`"ERROR|FATAL"`), a verbose build, a test run you only want failures from. An invalid pattern — or a flag outside `i`, `m`, `s` — is a tool error before anything is started: one line quoting the pattern and the regex error, with the format restated.
- **`untilExit: true`** — no `events` notices at all. The exit notice (and the deadline, blocked and stalled ones — those are **always delivered**, whatever the policy) carries the job's last lines as its "last events", so a build that ends badly still shows its tail. Use it when you only need to know how a chatty job ends. Combine it with `notifyOn` to carry only the matching lines into the exit notice.
- **`stallMs`** (opt-in, default off) — if the running job prints nothing for that long, **one `stalled` notice** is sent and the job shows `⚠` in the footer and `stalled` in `monitor_list` / `/monitors`. The flag clears when the job prints again, and a later silence raises it again with a new notice (once per silent period). The flag is the **watch's** — it is a policy, not a fact of the job like `blocked` — so it goes with the watch when that ends (deadline, exit, `monitor_stop`): after a deadline the `⚠` is gone until a watch with `stallMs` is attached again. **The job is never killed for a stall** — read its log, and if it is waiting for something it cannot ask for (its stdin is closed) `monitor_stop` it and run the step non-interactively. **Leave it off for jobs that are legitimately silent**: the recommended `until <check>; do sleep 2; done` pattern prints nothing until it succeeds, and so does a polling `gh run watch`. A blank line is not output (it neither ends a silence nor clears `blocked`).

**Batching is a debounce with a max-wait** (a change for every watch, policy or not): an `events` notice goes out **2 s after the last new line** — so a burst of 50 lines is one notice, however long it took to arrive — or **at most 30 s after the first pending line**, so a continuous stream (a line every second) is still one notice per 30 s rather than silence. The per-notice caps are unchanged (15 lines shown, 500 chars per line, drop-oldest overflow with the count; a blocked marker is never dropped). A stalled or blocked notice is never batched: it goes out at once.

How the parameters combine:

| you want | use |
|---|---|
| only the errors of a busy log | `notifyOn: "ERROR"` |
| to know how a long, verbose build ended, nothing else | `untilExit: true` |
| the failures of a test run, at its exit | `untilExit: true, notifyOn: "FAIL|✗"` |
| to be told that a job stopped printing (a hung installer, a prompt nobody can answer) | `stallMs: 60000` |
| to wait for a condition (`until …; do sleep 2; done`) | nothing — that silence is normal |

With **no policy parameter at all** `monitor_attach` restores the job's last policy (the quiet parameters included); with **any** of them the whole policy comes from the call and the others take their defaults — `stallMs` off included, so say `stallMs` again if you want it on the re-attached watch. `monitor_attach` starts a **fresh stall window**: the job is never stalled at the attach (nothing is inherited from an earlier watch), and if it stays silent the `stalled` notice comes `stallMs` after the attach — its "no output for Ns" is measured from the attach, or from the job's last line if it printed since.

WebSocket watches take `notifyOn`, `untilExit` and the debounce too; they have no job, so there is nothing to stall, attach or show in the footer (`stallMs` is ignored) and their deadline is capped at 24 h.

## Footer status line

While there is something to show, pi's footer carries **one `pi-monitor` status line** (it shares the footer's status line with the other extensions and is cut to the terminal width, so it stays compact):

```
monitor 5 running · ⛔ mon-3 deploy 5s · ⚠ mon-4 test 1m 05s · mon-1 build 12s · +2 more
```

- A **running count**, then per job `id short-description` (cut to 20 characters) and its outcome: the elapsed time (`12s`, `1m 05s`, `2h 13m`) while it runs, `exit N` (or `signal X`) once it exited, `killed` once `monitor_stop` got it. Blocked jobs come first with `⛔`, then stalled ones with `⚠` (the flag of the job's watch with `stallMs`: up when that watch sees the job silent for `stallMs`, down with its next line, gone when that watch ends), then the rest by start time. At most 3 jobs are listed, then `+N more` — `/monitors` has them all.
- It shows the jobs running now — from every pi session sharing the registry, as far as this session has reloaded it (see "What happens across restarts") — **plus the jobs that ended since this session started**, so their outcome stays visible; jobs that ended in an earlier pi runtime are in `monitor_list` / `/monitors` but not in the footer. With no job to show the status is cleared and the footer is back to its two built-in lines.
- It updates every second while a job runs. Colours come from the pi theme, per job: `error` for a blocked job, `warning` for a stalled one, `dim` otherwise. No status is set in print/JSON mode (there is no footer).

## Blocked: asking the user for a decision

A job's stdin is closed, so a command that needs a human decision cannot ask. A wrapper that must wait for a person prints the marker and **keeps running** (it never exits on it):

```
::monitor-blocked:: Deploy to prod? [y/n]
```

- A line matching `^::monitor-blocked::\s*(.*)$` on **stdout or stderr** marks the **job** blocked with the captured question. Detection is job-level: it happens whether or not a watch is attached (the job's logs are read for the job's whole life), so `monitor_list` / `/monitors` always show it (`running 12s, blocked: Deploy to prod? [y/n], watch attached`).
- The **`blocked` notice** is sent only while a watch is attached, at once: the question, the instruction below, the log paths, and the marker line itself (tagged `[stderr] ` when it came from stderr). It is not a final notice — the watch stays attached and still reports the exit or the deadline.
- The flag clears when the job prints anything after the marker (a blank line is not output: it does not clear it); a later marker raises it again with a new notice (once per silent period). Blocked lines are never dropped by the overflow cap.
- The job is **never** killed or paused by the protocol: `monitor_stop` it only once the answer arrived. `monitor_attach` on a blocked job reports it as blocked with its question (and attaches a normal watch).

What the agent does with a `Blocked:` notice (the notice carries this instruction verbatim): *ask the user in chat; do not kill or re-run the job before the answer; once the answer arrives, either `monitor_stop` the job and re-run it with the answer, or have the user run the step. The job is left running meanwhile.* There is no answer file: v1 asks in chat and re-runs.

Rules that go with it: the job's stdin is closed (`stdio: "ignore"`), so prefer non-interactive flags (`--yes`, `--force`, `DEBIAN_FRONTEND=noninteractive`) or ask the user to run the step themselves; secrets never travel through chat — never put a password or token in a command, a reply or an answer to a blocked job.

## Tools

| Tool | Purpose |
|---|---|
| `monitor` | Start a job and its watch (`command` XOR `ws`), with `description`, `timeout_ms` (default 10 min, max 24 h, clamped to the job's TTL; ends the watch only, the job keeps running) or `persistent` (no watch deadline), `ttl_ms` (the job's TTL: default 24 h, 1 min – 7 days; at expiry the job is killed and recorded `killed(ttl)`), and the quiet policy `notifyOn` / `untilExit` / `stallMs` (see above). A job that prints `::monitor-blocked:: <question>` is reported blocked (see above) |
| `monitor_attach` | Watch a running job of the registry again (`taskId`, optional `timeout_ms` / `persistent` / `notifyOn` / `untilExit` / `stallMs`; with none the job's last policy) — one this session started, or one still running from an earlier pi session or another pi; a blocked job is reported as such; an ended job answers with its exit and last lines |
| `monitor_stop` | Kill a job by `taskId` — its whole process group (SIGTERM, SIGKILL after 5 s), no notice; works on any job of the registry, whichever session started it — or `"all"` for every running job |
| `monitor_list` | List the jobs of the registry (every session sharing it; the file is reloaded first), running first, each with its watch status (`attached` / `ended(deadline)` / `ended(detached)` / …), `blocked: <question>` while a job is blocked, `stalled` while its watch with `stallMs` sees it silent, and the exit of the ended ones (`exit N`, `exit unknown`, `killed(stopped)`, `killed(ttl)`); then this session's WebSocket watches |

`/monitors` lists every job of the registry from the UI (the file is reloaded first, like `monitor_list`) — one line each: state, blocked question, watch status, `N events` (its watches' event count) and both log paths — then the WebSocket watches. `/monitors <id>` shows where the job runs (`cwd: <dir>`, `~` for your home directory) and its last **30 log lines**: stdout first, then stderr below, tagged `[stderr]`, only when it has output (the two logs are separate files, so they cannot be interleaved). Both are one multi-line message (back-to-back notifications replace each other in the TUI), and an unknown id says so. Events are debounced (a notice 2 s after the last new line, at most 30 s after the first pending one) and capped per notification; overflow drops oldest lines and reports the drop count.

## Job output and logs

A watched command runs as the leader of its own process group with stdin closed, and its **stdout and stderr are appended to two log files**: `${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-monitor/<taskId>.stdout.log` and `<taskId>.stderr.log` (default `~/.pi/agent/pi-monitor/`). The extension never deletes them. **The full output is in the log files** — except when a log file is deleted or replaced while the job runs: the job keeps writing to the unlinked inode, so that output is lost (on Linux it can still be read through `/proc/<pid>/fd/<n>` while the job lives), the extension never recreates the path, and tailing resumes from byte 0 of a new file at the same path. A notification shows at most 15 lines, and every notification ends with the log paths (`Full output: … (stderr: …)`) so the agent can read the rest. Stderr lines are tagged `[stderr]` in notifications. Stopping a job (`monitor_stop`, or its TTL) signals the whole process group, so its background children die with it; a watch ending at its deadline, or the session ending, signals nothing. A command that backgrounds work with `&` and then exits ends its watch at once (the watch follows the group leader), and the background child keeps running unwatched. `monitor_stop` cannot stop it: the job is already recorded as exited, so there is nothing to signal on request. **The orphan outlives the session too** — `session_shutdown` kills nothing (see below) — until its own end or the job's TTL, which is measured from the job's start and still applies to the group while the registry lists the job as running. To stop it earlier, use `wait`, or give the background work its own monitored command.

Watch ids come from the registry's persisted counter (`nextId` in `jobs.json`): a session never reuses an id the registry knows, so two pi sessions running jobs at the same time get different ids and different log files. (Two sessions starting a job in the same millisecond, before either has saved, can still collide — the record of the second overwrites the first and both jobs append to the same `mon-N.*.log` files, so their output is interleaved; the processes themselves are unaffected and each session's `monitor_stop` still signals its own process group.)

## What happens across restarts

Jobs are **durable**: they live in their own session and process group, write to their log files through their own file descriptors, and are recorded in a registry file — so `/reload`, `/new`, `/resume`, switching sessions, exiting pi or pi crashing kills nothing. The registry is `jobs.json` in the log directory (`${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-monitor/`), written atomically (a temp file in the same directory, then renamed) on every change: `{ version: 1, lastShutdownAt, nextId, jobs: [...] }` — one record per job with its pid, process group, start time, TTL, state, exit, log paths and last watch policy.

- **`session_shutdown`** (exit, `/reload`, `/new`, `/resume`, `/fork`) ends every watch as `detached`, without a notice, kills **no** job, and records the shutdown time. The TTL timers go with the runtime: a job whose TTL passes while pi is down is killed at the next start.
- **`session_start`** (startup, reload, new, resume, fork) **reconciles** the registry: it reloads `jobs.json` and merges it with what it knows (records are merged by id, the last change of a record wins, so a job another pi session added is never lost); a `running` job whose process group is gone becomes `exited` with `exit unknown` (its exit code cannot be had — its logs are kept); a running job's last 200 log lines are replayed for a pending `::monitor-blocked::` marker, so the footer's `⛔` is right from the start; a running job past its TTL is killed and recorded `killed(ttl)`; jobs that ended more than 24 h ago are removed with their log files. A corrupt or missing `jobs.json` means an empty registry (a corrupt file is kept aside as `jobs.json.corrupt`) — never a crash.
- **`/new`, `/resume` and `/fork` switch sessions — the jobs stay, and the extension starts afresh.** These commands end the current session (its `session_shutdown`, as above: watches `detached`, nothing killed) and start a new one in the same pi process. The new session gets a new runtime of the extension, exactly as a restart would: its `session_start` reconciles the registry and appends the `detached-jobs` message, and from there everything works as on startup — a job you start after the switch is recorded in `jobs.json` like any other (running, then `exited` or `killed(ttl)`; its TTL timer is armed), shows in the footer, and is listed by the next session or the next pi. The jobs and watches of the session you left do not follow you: its watches ended `detached`, nothing of it is delivered to the new session, and the jobs that ended there stay in `monitor_list` / `/monitors` but not in the new session's footer. `monitor_attach` what you still want to watch.
- **Nothing is watched again.** When a job still running or a job that ended since the last recorded shutdown is found, one informational **`detached-jobs`** message is appended to the session without starting a turn (`sendMessage` with `triggerTurn: false`: a session that is idle — the usual case at startup, reload, new, resume — appends it at once, so it is in the context *before* your next prompt, which stays the last thing said; should the session be busy, pi appends it after the running turn ends instead of steering it into that turn — `deliverAs: "nextTurn"` was tried first and put the message *after* the prompt, where the model read it as the turn's only content): the jobs still running with their elapsed time, time to expiry and a `monitor_attach({"taskId": "mon-N"})` hint, and the jobs that ended with their exit and log paths. It is only sent when there is something to list.
- **Two pi sessions share the registry.** `monitor_list`, `monitor_stop` and `monitor_attach` reload `jobs.json` and merge it before acting, so a session sees the other's jobs and `monitor_stop` works from either (the pid and group live in the record); `monitor_attach` on a job another session started watches its logs from that point (its exit is reported as `exit unknown`, since the process is not a child of this pi). There is **no live synchronisation** between running sessions: a job the other session starts appears here at the next `monitor_list` / `monitor_stop` / `monitor_attach` / `/monitors` / session start (each of them reloads `jobs.json` first), not in the footer in between. The watch status on a record is the one of the session that last wrote it: `watch attached` may mean attached elsewhere, and each session can have its own watch on a job. A job of another directory is named with it: its `monitor_list` and `/monitors` lines and its lines in the `detached-jobs` notice end with ` · [dir]` (`~` standing for your home directory), and the `monitor_stop` / `monitor_attach` answers that name it carry `[dir]` on its id (`Stopped 2 monitors: mon-1, mon-2 [~/dev/b]`), while the session's own jobs read as before; the directories are compared as recorded (a symlinked one counts as another). `/monitors <id>` always says `cwd: <dir>`, so the detail of a job tells you where it runs.
- **Job TTL.** `ttl_ms` on `monitor` (default 24 h, 1 min – 7 days; out of range is a tool error like an out-of-range `timeout_ms`) fixes the job's time to live at its start. At expiry the job is killed through the group-kill path (SIGTERM, SIGKILL after 5 s) and recorded `killed(ttl)`; a watch on it gets one final notice saying so. `timeout_ms` is clamped to the TTL, and `persistent` only removes the watch deadline. The timer lives in the runtime that started the job; after a restart the reconcile applies it.

## Development

Requires Node ≥ 24 (tests and typecheck run directly on the TypeScript sources — no build step, no dependencies, no `node_modules`).

```
index.ts            glue: tools, /monitors, the footer status line (setStatus under one key), session hooks, notice delivery (sendMessage); one runtime per AgentSession, built in the factory
src/policy.ts        pure: constants (deadlines, debounce + max-wait, caps) + watch policy resolution (the quiet part: notifyOn → RegExp in its three spellings `tick` / `/tick/` / `/tick/i` and back to text, untilExit, stallMs)
src/jobs.ts          pure: the job registry — one record per job (state, exit, last watch policy, watch status, TTL, updatedAt)
src/task-id.ts       pure: `mon-N` id assignment
src/event-buffer.ts  pure: pending lines, drop-oldest cap, dropped count
src/notice.ts        pure: notification text (events, blocked, exit, deadline) + the log-path line, last lines
src/results.ts       pure: the text of the tool results (monitor, monitor_attach, monitor_stop) and the tool descriptions / prompt guidelines
src/paths.ts         pure: log directory and per-job log file paths
src/registry-file.ts pure: the registry file as data — serialise/parse (notifyOn as its text: the bare source, or `/source/flags`), merge by updatedAt, TTL and prune rules, the blocked replay
src/registry-store.ts Node: jobs.json on disk — read (a corrupt file kept aside), atomic write (temp + rename), a pruned job's logs deleted
src/blocked.ts       pure: the blocked protocol — the `::monitor-blocked::` marker and the job flag it raises (once per silent period)
src/stall-timer.ts    pure (timers only, like watch-core): the watch's stall detector and its `stalled` flag — one timer, re-armed by every output line, fires after stallMs of silence
src/watch-core.ts    pure: watch lifecycle shared by command and ws watches (events debounce with max-wait, untilExit, deadline, blocked / stalled notices, final notice)
src/registry.ts      pure: attached watches map + the monitor_list and /monitors text (list line, per-job tail)
src/footer.ts        pure: the footer status line — running count, per-job outcome, blocked/stalled first, +N more (segments with a tone)
src/footer-controller.ts  Node: shows the line through an injected sink, refreshes it every second only while a job runs
src/job.ts           Node: detached spawn with log file descriptors, process-group kill
src/bash-job.ts      Node: a started job observed for its whole life — it reads its own two logs (onLine, watch or not), exit listeners, kill, release at shutdown; observeJob: the same for a job another session started
src/bash-watch.ts    Node: a watch on a bash job = a subscription to the job's lines + watch core (start a job, or attach to a running one)
src/runtime.ts       Node: the session's jobs + watches; the operations behind the tools (deliver injected); the registry saved on every change, shutdown (detaches), reconcile at session start, the TTL timer
src/tail.ts          Node: file tailer (polling; restarts from 0 if the file is deleted or replaced), last-lines read
test/helpers.ts      the quiet-watch and durable-jobs tests' harness (real processes on the runtime, teardown by pgid) — shared by the test files that start real runtimes, which run in parallel
test/*.test.ts       node --test on the pure modules, plus real-process tests (≈18 s wall; the quiet-watch tests wait in real time, split over three files; test/durable.test.ts runs two runtimes over one registry directory)
test/new-session.test.ts  the glue itself: the factory called twice on one module, as /new does (session_shutdown, then a second AgentSession) — real processes, a temp agent dir
test/pi-packages.ts  test-only resolve hook (module.register) that lets a plain node import index.ts: its bare typebox import is answered from pi's install, where tsconfig.check.json says it is
```

Pure modules import nothing beyond Node built-ins (never the pi packages); everything that touches `ExtensionAPI` stays in `index.ts`. "Pure" means no pi and no Node I/O — timers included: `watch-core.ts` (the debounce) and `stall-timer.ts` (the stall detector) use `setTimeout` as their only host API, the same rule for both. The real-process tests record every process group they create and kill exactly those by pgid — never by name.

- **Tests:** `node --test` from the repo root (≈18 s wall; it spawns and kills real processes, and the quiet-watch tests wait in real time — split over three files so they run in parallel; the debounce, the max-wait and `stallMs` are injected at a fraction of their 2 s / 30 s / real values so the timings are scaled, not the mechanism; the job TTL timer is captured through the runtime's `setTimer` seam and the clock through `now`, so no test waits a real minute; the glue has no such seam, so its test fires the runtime's real timer through the test runner's mock timers instead). Tests never touch `~/.pi/agent/pi-monitor/`: they inject `logDirectory` — the glue test, which drives the factory itself, sets `PI_CODING_AGENT_DIR` to a temp dir instead — and the registry file lives beside those logs. The glue test imports `index.ts` under a plain `node`, so a test-only resolve hook (`test/pi-packages.ts`) points its bare `typebox` import at pi's install, the location `tsconfig.check.json` already records; nothing is installed.
- **Typecheck:** `npx -y -p typescript tsc -p tsconfig.check.json`. The config resolves pi's type definitions from the installed pi (`~/.pi/agent/install/releases/<version>/node_modules`) and emits nothing; TypeScript itself comes from the npx cache, not the repo. When pi is upgraded, bump the release path in `tsconfig.check.json`.
- **Dev loop:** symlink the checkout into pi's extensions directory and reload in a session — `ln -s /path/to/pi-monitor ~/.pi/agent/extensions/pi-monitor`, then `/reload`. If the extension is also installed as a package (settings `packages`), disable that entry while developing so two copies do not register the same tools.
- **Headless smoke test:** `pi -ne -ns -nc --no-session -e ./index.ts -p 'reply with exactly: ok'` must print `ok` with nothing on stderr. (Print mode has no footer: the status line and `/monitors` can only be checked in a live session.) To exercise a watch end to end: `pi -ne -ns -nc --no-session -e ./index.ts -p "Use the monitor tool with command 'echo smoke-ok' and description 'smoke', then keep calling monitor_list until the notification arrives and reply with the text it carried"` → prints `smoke-ok`. To exercise deadline → attach → stop: monitor `sleep 600` with `timeout_ms: 5000`, keep calling `monitor_list` until the deadline notice, `monitor_attach` it, `monitor_stop` with `taskId: "all"`, then `monitor_list` → the job is listed as `killed … watch ended(stopped)`. Check the kill by process group, never by command name (`grep 'sleep 600'` would also match the same job run from another session): take the job's `pgid` from the `details` of a `monitor_list` made while it ran — the same number as the `pid` its deadline notice names, since a job leads its own process group — and run `kill -0 -- -<pgid>` (fails with "No such process" once the group is gone) or `ps -o pid,pgid,args -g <pgid>` (lists nothing; `-g` matches these jobs because their session id equals their pgid). The `mon-N.*.log` files and `jobs.json` it leaves in `~/.pi/agent/pi-monitor/` can be removed by hand. To see the restart path: start `until false; do sleep 2; done` with `persistent: true`, let pi exit (the job keeps running), start pi again — the first prompt's answer shows the `detached-jobs` message in its context, `monitor_list` shows the job `running …, watch ended(detached)`, and `monitor_stop` ends it.

## Install

```
pi install /path/to/pi-monitor
```

or copy/symlink to `~/.pi/agent/extensions/`.

## Examples

- Tail a log: `monitor` with `command: "tail -f /var/log/app.log"`, `description: "app errors"`
- Wait for condition: `command: "until curl -sf localhost:3000/health; do sleep 2; done"`
- Watch CI: `command: "gh run watch && gh run view --log-failed"`
- Stream events: `ws: "wss://example.com/feed"`
