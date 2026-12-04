# Original David (David · G00) connector

Connects the existing Grok Bot through the existing Workbench Grok route. No new
model bot, Grok CLI, API key, Routine, webhook, or callback network is created.
Node 24 is required. This adapter targets Workbench
`01c0c0f7123f1b1420a59159b6602c8aa40a980c` and ATF
`17b133be4bf36b0ea77f5ad040bd7b1747a619ed`; its separate implementation keeps the
already deployed Cue adapter unchanged while preserving this older contract.

## Contract

One new text prompt (up to 8000 characters) becomes an immutable private input
record, a material granted only to the David route, one task and one dispatch.
These four operations use durable original idempotency keys. Unknown writes only
query the original receipt; no automatic resend. The connector holds a global
lock and blocks new prompts while an earlier task remains unresolved.

The existing server sends the authenticated eight-field `workbench.grok-wake.v1`
event. David chooses his original execution UUID and uses his existing model and
tools. The adapter grants only bounded task/material/progress/discussion/result
actions; no publication, account changes or delegation are authorized by this
connector. The server's HTTP 200 acceptance is not a completed task.

Before ACP completes, it verifies task, owner, dispatch, delivery, original claim,
execution UUID, artifact ID/version, source material and SHA-256 body. Workbench's
old HTTP snapshot omits claim execution identity, so the adapter opens its local
SQLite database read-only and selects only this task/dispatch/claim. It never
writes the database or prints the private dispatch document. Content is read via
the authenticated HTTP material endpoint, not directly from database blobs.

Stop ends local waiting. Remote execution can continue. Restoring the original
ACP session with the exact prompt reconciles the existing request. Completed
replay rereads authorization and the fixed result without dispatching again.
A new follow-up creates a separate task, not a multi-round business task. Remote
hard cancellation, attachment transfer, transcript import, reverse delegation,
and automatic in-flight UI recovery are not implemented.

## Configuration

Keep the following configuration mode 0600 and state directory mode 0700 on the
existing task-service host. `tokenFile` refers to its existing creator credential;
the credential must not be copied to the Mac, renderer, prompt, command line or
Git. The original Grok webhook and capability rules stay owned by that service.

```json
{
  "baseUrl": "http://127.0.0.1:43881",
  "repositoryId": "personal-workbench",
  "routeId": "grok-david-g00",
  "ownerId": "grok-david-g00",
  "tokenFile": "/etc/personal-workbench/owner-token",
  "runtimeDb": "/var/lib/personal-workbench/runtime/workbench.sqlite",
  "stateDir": "/var/lib/agentharbor-david/connector-state",
  "pollMs": 2000,
  "timeoutMs": 900000
}
```

Use `ssh-connector.mjs --config /private/ssh.json` on the Mac. Its keys are `host`,
`sshConfig`, `remoteNode`, `remoteConnector`, `remoteConfig`; paths must be absolute
ASCII paths without shell operators. `--version` is local, `--check` checks the
existing remote catalog. Neither creates a task. The remote process is started
on demand over existing SSH. Workbench and its callbacks remain persistent, so
results survive Mac disconnection.

Create the custom ACP instance with `promptMode: "message-only"`, model
`david-session`. Member settings require `toolScope: {allow: ["native:*"]}`,
`computer: "off"`, `browser: false`. PATCH `memoryUpkeep: false` before sending.
Nonempty session MCP lists fail closed; David does not receive host MCP tools.

## Isolated verification

The two environment variables must point to clean pinned checkouts. Fixtures use
disposable data and a substitute Grok wake receiver; no real model calls.

```sh
DAVID_WORKBENCH_SOURCE=/clean/pinned/workbench \
DAVID_ATF_SOURCE=/clean/pinned/atf \
node --test scripts/david-connector/connector.test.mjs

DAVID_WORKBENCH_SOURCE=/clean/pinned/workbench \
DAVID_ATF_SOURCE=/clean/pinned/atf \
node --experimental-strip-types scripts/david-connector/verify.mjs
```

Coverage: discovery without writes, host-tool rejection, four lost committed
receipts, unknown dispatch without resend, ACP process death, completed replay,
original claim/digest rejection, separate follow-up task, and actual AgentHarbor
Runtime restart readback. Real original-David validation and installed checks
must be recorded separately, with user acceptance pending.
