# pi-monitor

Monitor tool for [pi](https://github.com/earendil-works/pi), modeled on Claude Code's Monitor tool.

The agent starts a watch on a **shell command** (each stdout line is an event; exit ends the watch) or a **WebSocket** (each text frame is an event; close ends the watch). The tool returns immediately with a `taskId`; events are delivered later as messages that trigger a turn when the agent is idle — no polling, no sleeping.

## Tools

| Tool | Purpose |
|---|---|
| `monitor` | Start a watch (`command` XOR `ws`), with `description`, `timeout_ms` (default 10 min, max 1 h; one notice at expiry, re-arm to continue) or `persistent` (session lifetime) |
| `monitor_stop` | Kill a watch by `taskId` — a command watch's whole process group (SIGTERM, SIGKILL after 5 s) |
| `monitor_list` | List running watches |

`/monitors` lists running watches from the UI. Events are batched (≤2s) and capped per notification; overflow drops oldest lines and reports the drop count.

## Job output and logs

A watched command runs as the leader of its own process group with stdin closed, and its **stdout and stderr are appended to two log files**: `${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-monitor/<taskId>.stdout.log` and `<taskId>.stderr.log` (default `~/.pi/agent/pi-monitor/`). The extension never deletes them. **The full output is in the log files** — except when a log file is deleted or replaced while the job runs: the job keeps writing to the unlinked inode, so that output is lost (on Linux it can still be read through `/proc/<pid>/fd/<n>` while the job lives), the extension never recreates the path, and tailing resumes from byte 0 of a new file at the same path. A notification shows at most 15 lines, and every notification ends with the log paths (`Full output: … (stderr: …)`) so the agent can read the rest. Stderr lines are tagged `[stderr]` in notifications. Stopping a watch that is still running (`monitor_stop`, the deadline, or leaving the session) signals the whole process group, so the background children of a job that is still watched die with it. A command that backgrounds work with `&` and then exits ends its watch at once (the watch follows the group leader): the background child keeps running unwatched, and neither `monitor_stop` nor leaving the session kills it — use `wait`, or give the background work its own monitored command.

Watch ids are per-session counters, so two pi sessions running jobs at the same time currently share log file names (output is interleaved); the registry ticket will make ids unique per machine.

## Development

Requires Node ≥ 24 (tests and typecheck run directly on the TypeScript sources — no build step, no dependencies, no `node_modules`).

```
index.ts            glue: tools, /monitors, session hook, notice delivery (sendMessage)
src/policy.ts        pure: constants (deadlines, caps)
src/task-id.ts       pure: `mon-N` id assignment
src/event-buffer.ts  pure: pending lines, drop-oldest cap, dropped count
src/notice.ts        pure: notification text (events, exit, timeout) + the log-path line
src/paths.ts         pure: log directory and per-watch log file paths
src/watch-core.ts    pure: watch lifecycle shared by command and ws watches (batching, deadline, final notice)
src/registry.ts      pure: running watches + the monitor_list and /monitors text
src/job.ts           Node: detached spawn with log file descriptors, process-group kill
src/tail.ts          Node: file tailer (polling; restarts from 0 if the file is deleted or replaced)
src/bash-watch.ts    Node: a command watch = job + two tailers + watch core
test/*.test.ts       node --test on the pure modules, plus real-process tests (≈13 s)
```

Pure modules import nothing beyond Node built-ins (never the pi packages); everything that touches `ExtensionAPI` stays in `index.ts`. The real-process tests record every process group they create and kill exactly those by pgid — never by name.

- **Tests:** `node --test` from the repo root (≈13 s; it spawns and kills real processes).
- **Typecheck:** `npx -y -p typescript tsc -p tsconfig.check.json`. The config resolves pi's type definitions from the installed pi (`~/.pi/agent/install/releases/<version>/node_modules`) and emits nothing; TypeScript itself comes from the npx cache, not the repo. When pi is upgraded, bump the release path in `tsconfig.check.json`.
- **Dev loop:** symlink the checkout into pi's extensions directory and reload in a session — `ln -s /path/to/pi-monitor ~/.pi/agent/extensions/pi-monitor`, then `/reload`. If the extension is also installed as a package (settings `packages`), disable that entry while developing so two copies do not register the same tools.
- **Headless smoke test:** `pi -ne -ns -nc -e ./index.ts -p 'reply with exactly: ok'` must print `ok` with nothing on stderr. To exercise a watch end to end: `pi -ne -ns -nc -e ./index.ts -p "Use the monitor tool with command 'echo smoke-ok' and description 'smoke', then when the notification arrives reply with the text it carried"` → prints `smoke-ok`. To exercise stop and list: monitor `bash -c 'echo out; echo err >&2; sleep 600'`, then `monitor_stop`, then `monitor_list` → `No running monitors.`, and `ps -eo pid,pgid,args | grep 'sleep 600'` shows nothing afterwards (the two `mon-N.*.log` files it leaves in `~/.pi/agent/pi-monitor/` can be removed by hand).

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
