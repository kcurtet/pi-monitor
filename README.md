# pi-monitor

Monitor tool for [pi](https://github.com/earendil-works/pi), modeled on Claude Code's Monitor tool.

The agent starts a watch on a **shell command** (each stdout line is an event; exit ends the watch) or a **WebSocket** (each text frame is an event; close ends the watch). The tool returns immediately with a `taskId`; events are delivered later as messages that trigger a turn when the agent is idle — no polling, no sleeping.

## Tools

| Tool | Purpose |
|---|---|
| `monitor` | Start a watch (`command` XOR `ws`), with `description`, `timeout_ms` (default 10 min, max 1 h; one notice at expiry, re-arm to continue) or `persistent` (session lifetime) |
| `monitor_stop` | Kill a watch by `taskId` |
| `monitor_list` | List running watches |

`/monitors` lists running watches from the UI. Events are batched (≤2s) and capped per notification; overflow drops oldest lines and reports the drop count.

## Development

Requires Node ≥ 24 (tests and typecheck run directly on the TypeScript sources — no build step, no dependencies, no `node_modules`).

```
index.ts            glue: tools, /monitors, session hook, spawning, timers
src/policy.ts       pure: constants (deadlines, caps)
src/task-id.ts     pure: `mon-N` id assignment
src/event-buffer.ts pure: pending lines, drop-oldest cap, dropped count
src/notice.ts       pure: notification text (events, exit, timeout)
test/*.test.ts     node --test on the pure modules
```

Pure modules import nothing beyond Node built-ins (never the pi packages); everything that touches `ExtensionAPI` stays in `index.ts`.

- **Tests:** `node --test` from the repo root.
- **Typecheck:** `npx -y -p typescript tsc -p tsconfig.check.json`. The config resolves pi's type definitions from the installed pi (`~/.pi/agent/install/releases/<version>/node_modules`) and emits nothing; TypeScript itself comes from the npx cache, not the repo. When pi is upgraded, bump the release path in `tsconfig.check.json`.
- **Dev loop:** symlink the checkout into pi's extensions directory and reload in a session — `ln -s /path/to/pi-monitor ~/.pi/agent/extensions/pi-monitor`, then `/reload`. If the extension is also installed as a package (settings `packages`), disable that entry while developing so two copies do not register the same tools.
- **Headless smoke test:** `pi -ne -ns -nc -e ./index.ts -p 'reply with exactly: ok'` must print `ok` with nothing on stderr. To exercise a watch end to end: `pi -ne -ns -nc -e ./index.ts -p "Use the monitor tool with command 'echo smoke-ok' and description 'smoke', then when the notification arrives reply with the text it carried"` → prints `smoke-ok`.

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
