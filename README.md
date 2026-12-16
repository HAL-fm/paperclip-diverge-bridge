# paperclip-diverge-bridge

Turns a Paperclip task into a Diverge agent run, and puts the answer back on the task.

Paperclip's `http` adapter POSTs a wake to a URL you control. This service receives that
wake, runs a Diverge agent through the documented `diverge run agents message` interface,
then comments the agent's reply on the Paperclip task and moves the task's status. The
Diverge agent's container is the isolation; Paperclip never provisions a workspace.

```
Paperclip issue assigned
   └─ heartbeat → HTTP POST /paperclip/heartbeat  (json: runId, agentId, context.taskId)
        └─ bridge: 202 accepted, then async
             ├─ claim the issue once (SQLite)         ← idempotency beyond runId
             ├─ GET  /api/issues/{id}                 ← title/description → prompt
             ├─ diverge run agents message (watch)    ← the agent's own log is the result
             └─ comment + status on the issue
                  success  → in_review
                  failure  → blocked (+ unblockDescriptor)
```

## Why TypeScript

The Diverge side is one CLI call and the Paperclip side is HTTP+JSON, so the bridge is
plumbing, not compute: TypeScript keeps it to **zero runtime dependencies**. Node 24.11+
runs the `.ts` files directly (type stripping), so there is no build step either — the
service executes `src/main.ts` as-is. The Diverge Rust SDK is for programs that talk to the
daemon over its protocol; this one only needs the CLI, and adding an SDK would add nothing
but a toolchain.

## Configuration

Everything comes from the environment (systemd `EnvironmentFile`). See `.env.example`.

| Variable | Required | Meaning |
|---|---|---|
| `PAPERCLIP_API_URL` | yes | Control plane base, e.g. `http://127.0.0.1:3100` |
| `PAPERCLIP_API_KEY` | yes | Board key (`pcp_board_…`); needs to read, comment and re-status issues |
| `BRIDGE_AUTH_MODE` | no | `run` (default) verifies each wake against Paperclip itself; `secret` compares a bearer secret; `both` requires both |
| `BRIDGE_SHARED_SECRET` | only for `secret`/`both` | Bearer secret Paperclip sends, compared in constant time |
| `BRIDGE_LISTEN_HOST` | no | Default `127.0.0.1` — never expose this beyond loopback |
| `BRIDGE_LISTEN_PORT` | no | Default `8787` |
| `BRIDGE_PATH` | no | Default `/paperclip/heartbeat` |
| `DIVERGE_BIN` | no | Default `diverge`; use the absolute path under systemd |
| `DIVERGE_AGENT` | yes | The Diverge agent (by name) that a task maps onto |
| `DIVERGE_AGENT_TYPE` | no | Only `chat` today |
| `BRIDGE_ROUTES` | no | Path to a routing table; absent means every task uses `DIVERGE_AGENT` |
| `BRIDGE_STATE` | yes | SQLite file for run/idempotency state |
| `BRIDGE_TIMEOUT_SECONDS` | no | Per-run ceiling, default `180` |
| `BRIDGE_LOG_LEVEL` | no | `debug`/`info`/`warn`/`error` |

## Running it

```bash
# 1. A 600-mode env file
install -m 700 -d ~/.config/paperclip-diverge-bridge
install -m 600 .env.example ~/.config/paperclip-diverge-bridge/bridge.env
$EDITOR ~/.config/paperclip-diverge-bridge/bridge.env

# 2. As a user service (no sudo)
cp deploy/paperclip-diverge-bridge.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now paperclip-diverge-bridge.service
systemctl --user status paperclip-diverge-bridge.service

# 3. Smoke tests
bash test/e2e.sh
```

Wire it into Paperclip by hiring an agent with `adapterType: "http"` whose
`adapterConfig.url` is this service's endpoint. The origin must be on
`PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST` (exact origin, e.g.
`http://127.0.0.1:8787`) or Paperclip refuses the loopback target.

## Authentication

Default mode is `run`: the bridge takes the `runId` from the wake and asks Paperclip
`GET /api/heartbeat-runs/{runId}`, accepting only if the run exists, belongs to the agent and
task the body names, and is that agent's. Nothing is stored in the agent's `adapterConfig`,
so there is no credential in Paperclip's company config to leak or rotate.

Why not a secret reference: `secret_ref` bindings are resolved for `adapterConfig.env` only.
A `{"type":"secret_ref"}` placed in `adapterConfig.headers.Authorization` is sent verbatim —
the bridge answers 401 because it receives the object, not the value (verified on
2026.1214.0). `BRIDGE_AUTH_MODE=secret` keeps the older shared-secret behaviour for setups
where run verification is not available.

## Routing: which Diverge agent runs a task

Resolved per task, first match wins (`src/router.ts`):

1. **The task's own choice** — `kvLabels: {"diverge_agent": "gpu-test"}`. A human decision
   always beats automation. (Accepted on issue create even though the create schema does not
   advertise `kvLabels`; it also works via PATCH.)
2. **A rule** in the routing table: `kv`, `label`, `titleRegex` or `textRegex`.
3. **The local model** — if `llm.enabled`, the task is offered to a model (Ollama by
   default) which picks among the agents whose `description` it was given. `temperature: 0`
   and JSON-constrained output; an unusable answer falls through to the default.
4. **`default`** from the table, else `DIVERGE_AGENT`.

The chosen agent is written into the issue comment (`agent \`gpu-test\``) and logged as
`route.decided`, so a wrong route is visible rather than silent. See `routes.example.json`.

## Behaviour worth knowing

- **`runId` is the idempotency key.** A repeat POST answers `202 {"status":"duplicate"}`
  and starts nothing. Above that, an issue is claimed once in SQLite, because Paperclip
  sends several wakes for one task (assignment plus the adapter's own notes).
- **`HEAD` answers 204** so the adapter's *Test Environment* probe passes; it does no work.
- **The Diverge reply is read from the agent's log**, not from stdout guessing:
  `"watch": true` returns the log slice for that request, and `assistant_text_content`
  entries are joined.
- **Status writes carry no `X-Paperclip-Run-Id`.** A well-formed but *unknown* run id in that
  header makes Paperclip answer `500 Internal server error` on a status PATCH (and on a
  comment POST); a real run id, or no header, answers 200/201. Since the id comes from
  outside and can be stale, the status write never depends on it. Verified on 2026.1214.0.
- **The terminal write pauses the agent, force-releases the task, then writes status and
  clears the assignee in one PATCH, then resumes.** A comment on an assigned task wakes the
  assignee — including the adapter's own notes — so an assigned task with a live status is
  a wake loop. Clearing the assignee and setting a terminal status is what ends it.
- **Restart recovery**: runs left `accepted`/`running` are marked failed and their issue is
  told, rather than being dropped silently. A killed Diverge run is not resumed.

## Not done here

Nothing listens beyond `127.0.0.1`. Making it reachable from another machine is a
deliberate change (address, firewall rule, and auth review), not a configuration tweak.
