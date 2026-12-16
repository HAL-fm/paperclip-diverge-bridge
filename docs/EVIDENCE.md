# Evidence — what was actually run and seen

Host: Ubuntu 26.04.1, RTX 5090, Paperclip 2026.1214.0, Diverge 1.0.5.
Company `Bridge Test Co` (`752affa5-e4c4-4a2f-b508-d911715c8884`), agent **Diverge Runner**
(`24851a55-f69d-4e78-ba19-5662bac68b2f`, `adapterType: http`).
Diverge target for the success path: agent `gpu-agent2`.

## 1. Adapter Test Environment

`POST /api/companies/{id}/adapters/http/test-environment` →

```
{"adapterType":"http","status":"pass","checks":[
  {"code":"http_url_valid","message":"Configured endpoint: http://127.0.0.1:8787/paperclip/heartbeat"},
  {"code":"http_method_configured","message":"Configured method: POST"},
  {"code":"http_endpoint_probe_ok","message":"Endpoint responded to a HEAD probe."}]}
```

## 2. Success path (BRI-19)

Task assigned → `in_progress` → run → `in_review`, assignee cleared, **1** bridge comment.

```
**Diverge run finished** for BRI-19.

the agent reached the 5090

---
run `3d42987b-db5e-4e4f-96c3-8c8d1ce83682` · 2.0s · reported by paperclip-diverge-bridge
```

The text is the Diverge agent's own `assistant_text_content` from its log, produced by
`gpu-agent2` calling the `local-llm-keyring` tool against Ollama on the 5090.

## 3. Idempotency

Replaying the identical body for run `3d42987b…` twice:

```
{"status":"duplicate","runId":"3d42987b-db5e-4e4f-96c3-8c8d1ce83682"}  HTTP 202
{"status":"duplicate","runId":"3d42987b-db5e-4e4f-96c3-8c8d1ce83682"}  HTTP 202
```

Run counts and comment counts unchanged: no second Diverge run.

## 4. Failure path (BRI-18)

`DIVERGE_AGENT` pointed at an agent that does not exist. Task → `blocked`, assignee
cleared, **1** comment:

```
**Diverge run did not finish** for BRI-18.

the agent named is none the daemon has

The task is set to `blocked` for attention.
```

## 5. Restart mid-run (BRI-21)

The bridge was SIGKILLed 0.35 s into a run; state was left with one row `running`. After
restart, startup recovery reported it and the task ended `blocked`, unassigned:

```
**Diverge run did not finish** for BRI-21.

the bridge restarted while this run was in flight; the Diverge run was not resumed
```

State row afterwards: `('5e7af1cf', 'failed', 'the bridge restarted while this run was in…')`.

## Defect found in Paperclip while doing this

`X-Paperclip-Run-Id` with a well-formed but **unknown** run id makes mutating routes answer
**HTTP 500 `{"error":"Internal server error"}`**. Matrix measured by hand on 2026.1214.0:

| request | header = real run id | header = unknown uuid | header = non-uuid | no header |
|---|---|---|---|---|
| `PATCH /api/issues/{id}` (status) | 200 | **500** | **500** | 200 |
| `POST /api/issues/{id}/comments` | — | **500** | — | 201 |
| `POST /api/issues/{id}/checkout` | — | 409 | — | 200 |
| `GET /api/issues/{id}` | 200 | 200 | — | 200 |

The bridge therefore omits the header on status writes. (Related: upstream issue #13504
covers *non-uuid* header values 500ing; a well-formed uuid that names no run is the same
failure with a valid uuid.)

## 6. Authentication without a stored credential

`secret_ref` was tried first and does not work in a header: binding
`adapterConfig.headers.Authorization` to `{"type":"secret_ref","secretId":…,"version":"latest"}`
makes the adapter send the object itself, and the bridge logged
`webhook.unauthorized` (401). `secret_ref` resolution is documented for `adapterConfig.env`
only. The binding was removed and the unused secret deleted from the company store.

Replaced with run verification (`BRIDGE_AUTH_MODE=run`):

- real wake, task BRI-23 → `in_review`, one comment, 0.8 s.
- forged wake with an unknown `runId` and no `Authorization` →
  `401 {"error":"unknown run for this agent and task"}`.

## 7. Routing: explicit, rule, model

Three tasks created back to back on the same agent:

| task | how it was routed | agent that ran | reply |
|---|---|---|---|
| BRI-24 `kvLabels={"diverge_agent":"gpu-test"}` | task's own choice | `gpu-test` | "hello from the python agent" |
| BRI-25 "Smoke check of the plumbing" | rule `titleRegex: smoke\|echo\|ping\|plumbing` | `gpu-test` | "hello from the python agent" |
| BRI-26 "Draft a haiku about the north sea" | local model (`gpt-oss:20b` on the 5090) | `gpu-agent2` | "the agent reached the 5090" |

`kvLabels` is accepted on issue create even though the create schema does not list it.

## Not verified

- A task assigned to a *person* and then handed to the bridge (only agent assignment was
  exercised).
- Two bridges against one Paperclip, or one bridge against two Diverge daemons.
- Long-running Diverge agents beyond the 180 s timeout (the timeout path is coded and
  kills the child, but was not exercised deliberately).
