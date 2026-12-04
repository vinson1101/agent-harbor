# Cue original-session connector (bounded text tasks)

Version 0.3.0 integrates the [shared peer capability](../agent-peer/README.md).
Its code and isolated native Runtime checks do not enable a deployed Cue
Routine automatically. The production boundary below stays in effect until
that original Routine and explicit caller/target grants are configured and
verified with real agents. Packages must also include `scripts/agent-peer/`.

This custom ACP process connects an AgentHarbor member to an **existing Cue
conversation** through the Workbench task service and its authenticated webhook.
It does not create a new Cue account, model instance, or conversation. The member
uses Cue's existing tools and model. The production scope is user-provided bounded text tasks;
publication, account changes, and autonomous multi-agent delegation are excluded.

```
AgentHarbor customAcp → connector → local Workbench HTTP → Cue webhook
                         ↑        fixed-version artifact ← Cue client /agent
```

Workbench/ATF owns the task, delivery, execution, artifact, and acceptance facts.
The connector only stores the ACP-session-to-request mapping and original
receipts needed for recovery. One new prompt currently creates one execution
task. This is not same-business-task multi-round orchestration.

## Configuration

Node >=24; no additional Node dependencies. Keep config, token, and state on
the task-service host. The config and token files must be owned by the connector
user and have mode 0600; the state directory must be 0700. Never put credentials
in the engine CLI, prompt, or renderer settings.

```json
{
  "baseUrl": "http://127.0.0.1:43981",
  "repositoryId": "isolated-cue-pilot",
  "routeId": "cue-pilot",
  "ownerId": "cue-pilot",
  "tokenFile": "/absolute/private/task-owner-token",
  "stateDir": "/absolute/private/cue-connector-state",
  "pollMs": 2000,
  "timeoutMs": 600000
}
```

The route must resolve to this exact owner and advertise `dispatch: webhook`.
The task creator uses its existing user credential on the service host. The existing
HTTP catalog does not expose bounded-agent submission routes, so an agent-role
token fails closed at discovery. It is not silently upgraded or impersonated.
The task service remains loopback-only. When it lives on a VPS, ACP can travel
over an already authorized SSH connection; Cue's `/agent` callbacks still use
the existing Tailscale route. This does not expose the task-owner token to Cue.

```json
{
  "driver": "customAcp",
  "displayName": "Cue 原会话",
  "config": {
    "cli": "node /absolute/connector.mjs --config /absolute/private/config.json",
    "promptMode": "message-only"
  }
}
```

Use `--version` without configuration, and `--check --config PATH` for read-only
route validation. Discovery never creates or dispatches a task. Existing UI
engine/member configuration is reused; no UI layout changes are required.

## Cue-side client

`cue_client.py` uses Python 3's standard library. Cue saves the eight-field
`workbench.agent-wake.v1` inner event in a private file, after its existing
body-secret pre-run filter accepts the outer envelope. The client receives a
separately configured repository and callback endpoint, never blindly trusts an
endpoint supplied by event data, and does not receive a task-owner credential.

```sh
python3 cue_client.py prepare --event-file /private/event.json \
  --state-dir /private/cue-state --repository isolated-cue-pilot \
  --endpoint http://host.example.ts.net:18566/agent \
  --proxy http://127.0.0.1:1055
python3 cue_client.py submit --event-file /private/event.json \
  --state-dir /private/cue-state --repository isolated-cue-pilot \
  --endpoint http://host.example.ts.net:18566/agent \
  --proxy http://127.0.0.1:1055 --result-file /private/result.json
```

`result.json` contains `summary`, `body`, and `discussion`. Cue writes it with a
JSON serializer; it must not construct shell JSON or manually send callback
requests. `prepare` returns the authorized materials. Cue reasons over those
materials and calls `submit` with its reply. `status` only reads local state.
The initial pilot uses one input material and one discussion and result.

Execution identity is UUIDv5 with the URL namespace and the name
`agentharbor-cue:<dispatchId>`, matching the ACP-side independent check.
The worker persists the identity, action keys, serialized original requests,
receipts, and a cumulative 12-request ceiling before sending. On an unknown
write it queries the original receipt; it never blindly sends that write again.
Replaying a completed event does not create another claim or artifact.

## Completion, recovery, and limitations

- HTTP success on the webhook means accepted for delivery, not completed work.
- ACP completes only when the task service reports `delivered` and the original
  dispatch `completed`, and the artifact's task, owner, delivery, dispatch,
  UUIDv5 execution, version, fixed reference, and SHA-256 body all agree.
- Delivery does not imply user approval. The connector records acceptance as
  pending; it does not call an acceptance API.
- Lost create/dispatch responses are queried with the original action key.
  A missing or ambiguous receipt leaves the request pending and blocks a new
  send. Restoring the original ACP session and exact prompt resumes that request.
- Completed-session replay rechecks current authorization and the exact result
  before returning cached text. It never dispatches the original task again.
- Stop only ends local waiting. It does not claim that Cue has stopped. A
  pending task must be reconciled before another prompt can be delivered.
- Cue's legitimate duplicate webhook can still start its model. The client and
  task ledger prevent duplicate business writes, not duplicate model wakeups.
- A running AgentHarbor server may mark an interrupted turn failed on restart.
  Connector receipt recovery is separately tested; automatic UI continuation
  must not be inferred from it. No remote hard-cancel claim is made.
- This first adapter binds one original Cue session, serializes pending work,
  and accepts text only. It does not yet provide reverse delegation, original
  Cue transcript import, attachments, or multi-member collaboration acceptance.

## Verification

Use disposable fixtures per `docs/verification/README.md`. The local integration
requires clean pinned Workbench `2cf8c7c071f964036e488eaa495fdf5cb10c6b87`
and ATF `17b133be4bf36b0ea77f5ad040bd7b1747a619ed` sources through the
fixture's documented environment variables. Neither dependency is copied into
AgentHarbor's business source tree. Real Cue trials require the existing
authorized route, a pinned artifact, isolated task data, and a separate record.
Local fixture success is not evidence of a real Cue or user-accepted result.

```sh
export CUE_WORKBENCH_SOURCE=/absolute/clean/workbench-candidate
export CUE_ATF_SOURCE=/absolute/clean/atf-candidate
node --test scripts/cue-connector/connector.test.mjs scripts/cue-connector/pilot-gateway.test.mjs
python3 -B -m unittest discover -s scripts/cue-connector -p cue_client_test.py -v
node --experimental-strip-types scripts/cue-connector/verify.mjs
```

The disposable integration substitutes only Cue's model/webhook target and
uses the actual Workbench/ATF service, Python callback client, custom ACP driver,
and AgentHarbor Runtime. The optional `pilot-gateway.mjs` serves one pinned
Python client artifact and forwards only `/agent` to the loopback task callback
service. Its private tailnet listener is temporary; it exposes no `/v1` API.
Its audit contains method, route class, status, and time, never request bodies,
capabilities, tokens, or full query strings.

## Persistent installation

Version 0.2.0 accepts ordinary text tasks with the same three task actions; it
removes the synthetic-marker wording, without adding access to unrelated files,
accounts or publication. The original Cue automation must be configured for this
scope explicitly; the previous one-off synthetic rule is insufficient.

The Mac runs `ssh-connector.mjs --config /private/ssh.json`. That configuration
contains only `host`, `sshConfig`, `remoteNode`, `remoteConnector`, `remoteConfig`
paths, never the task creator credential. `--version` is local and immediate;
`--check` checks the remote route separately. The VPS runs the pinned task service
and callback gateway continuously, with task data and connector receipts in a
persistent private directory. AgentHarbor itself still requires the Mac online.

Use member `settings.toolScope: {allow: ["native:*"]}`, `computer: "off"`,
`browser: false` and `promptMode: "message-only"`. Creation settings must be nested
under `settings`. Save `memoryUpkeep: false` through PATCH after creation and
before sending; this disables only the host's extra memory jobs. Nonempty MCP
lists are rejected because the connector does not mount host tools into Cue.

Do not use a temporary `/var/tmp` release or `/tmp` Cue client for the persistent
installation. Preserve the existing callback identity, secret and filter. The
Cue worker may copy the already verified Python client into its private durable
directory. Keep results and redacted state durable; capability-bearing events
continue to use the existing private temporary-file handling. Do not migrate old
events or persist capabilities in state. Replaying completed receipts
is a readback; it is not permission to dispatch another task.
