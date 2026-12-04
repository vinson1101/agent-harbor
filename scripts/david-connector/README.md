# Original David (David · G00) connector

Version 0.3.0 uses the [shared peer capability](../agent-peer/README.md), including
per-caller policy and the live native member directory. The single-target
`peerTargets` configuration described below is retained for compatibility;
new configurations use `peerPolicyFile`. Packaging must include both
`scripts/david-connector/` and `scripts/agent-peer/`.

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
actions; publication and account changes remain outside this connector. Version 0.2.1
can negotiate the single allowed native peer described below. The server's HTTP 200 acceptance is not a completed task.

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
hard cancellation, attachment transfer, transcript import, and automatic in-flight UI
recovery are not implemented. Native peer delegation is opt-in; other targets remain unconnected.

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

## Native single-chat peer transport (0.2.0)

For the explicitly authorized David → DSH → David route, add a single entry to
local SSH config `peerTargets`: `[{"id":"<existing DSH member id>","name":"DSH 桌面"}]`.
Grant David `toolScope: {"allow":["native:*","mcp:agents:coordinate_bots"]}`.
Do not grant other host tools. The existing Grok Routine must permit this bounded
DSH collaboration via its result callback. Its webhook and model stay unchanged.
The prior native-only configuration still works with no peer delegation.

`peer-bridge.mjs` starts only the `agents` MCP command supplied by the trusted
local ACP host. Its credentials and command never cross SSH. The remote connector
receives a one-session nonce and one permitted member ID. David chooses whether
to submit the exact `agentharbor.peer-call.v1` envelope using its existing task
result tool; only a verified claimed artifact can request `coordinate_bots`.
The callback `arguments.body` is a string containing `JSON.stringify(peer)`,
not a nested object. Encode the outer HTTP body normally; its arguments contain
only `expectedVersion`, `idempotencyKey`, `summary`, and `body`.
Ordinary text or a literal @ never causes the connector to send a message.
This is a connector tool-call transport, not a new Grok-native SDK tool.

The bridge forces standing thread and reply/resume, rejects other tools/targets,
requires an active prompt, and calls the actual native MCP tool. Runtime owns
assignment identity, recipient execution, returned result and sender continuation.
The peer request artifact is never displayed as a completed business answer.
Runtime may recreate the low-level ACP session on continuation; the original
user conversation and native task lineage remain the continuity authority.

One immutable Workbench execution records each Grok turn: a peer request and the
subsequent answer therefore use two tasks, linked through the native task lineage.
This does not introduce another coordination ledger. The existing connector ledger
stores verified artifact and delivery receipts. A lost native receipt is marked
unknown and is never blindly resent, including after restart; manual reconciliation
is currently required. Stop prevents an unissued call but does not cancel work
already received by DSH or Grok. Mac must be online to bridge and continue.

Validation: existing tests plus `peer.test.mjs`; `verify-peers.mjs` exercises real
native Runtime and MCP against disposable Grok/DSH substitutes. The separate
`verify-live-peers.mjs --authorized-real-agents` check uses a disposable harness
with explicitly provided original connector configs; it sends real tasks, binds
the existing DSH session, and proves a Mac-only random file value returns to Grok.
It requires `--ssh-config`, `--dsh-config`, `--dsh-entry`, `--evidence` and preserves
redacted evidence outside the disposable harness. Never treat substitute tests as
real-agent acceptance. No credentials belong in these evidence records.
