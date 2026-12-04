# Shared native agent collaboration

David, Cue, DSH and OpenClaw use this same module to ask the existing AgentHarbor Runtime to
coordinate a task and resume the original conversation with its result. This
module does not create a scheduler, task database, remote bot or model client.
Native `coordinate_bots`, assignments and continuations remain authoritative.

## Configuration

Their Mac launchers accept `peerPolicyFile`, an absolute path on the **Mac** to
a private, current-user-owned JSON file (0600; symlinks are refused):

```json
{
  "schema": "agentharbor.peer-policy.v1",
  "allow": {
    "sender-member-id": ["allowed-target-member-id"]
  }
}
```

The caller must have native tool grants `mcp:agents:list_bots` and
`mcp:agents:coordinate_bots`. The bridge obtains the caller ID from the native
MCP launch context, calls `list_bots` through the existing tool permission gate,
and intersects the returned directory with this caller's explicit grants.
No host MCP descriptor, token or SSH credential is forwarded to the remote bot.

IDs, not names, authorize routing. Names follow the native member directory.
There are at most 256 callers, 32 allowed members per caller and 1–4 selected
members per invocation. Self-targets and duplicate IDs are refused. No policy
entry means no outbound peer capability. Policy and directory are reloaded
immediately before dispatch; removed members and revoked grants are refused.
Changes therefore do not require pair-specific code or connector restarts.
Newly added targets become available on the next native session negotiation.

`peerTargets` remains a compatibility mode for previous installations. It
cannot be combined with `peerPolicyFile`; new deployments should use the latter.
Only copy explicitly approved caller/target IDs into the installed policy.

## Adapter contract

1. The Mac SSH launcher uses `startSshConnector` / `wirePeerBridge`. Only the
   native gated `agents` MCP server is accepted. The remote adapter receives
   `_meta.agentharborPeerContext` containing a nonce and the allowed ID/name list.
2. The adapter validates and binds that context to its session and persisted
   turn. `peerInstructions` supplies a generic tool contract to the existing bot.
3. The bot returns `agentharbor.peer-call.v1` as JSON text in its usual verified
   result. For Workbench, `submit_result.arguments.body` is a **string**, not an
   object. Each adapter must first verify the original task, claim, execution,
   artifact version and digest using its existing platform-specific verifier.
4. Only then call `settlePeerResult` and route `createPeerRpc` responses through
   the authenticated existing transport. A normal text artifact remains normal
   text. `thread: standing` and `reply: resume` are enforced.
5. The Mac validates the active turn, nonce, targets and current policy again,
   then invokes the existing native `coordinate_bots`. The Runtime owns waiting,
   child execution and continuation; the adapter does not poll another agent.

The core files are `protocol.mjs`, `policy.mjs`, `bridge.mjs`, `turn.mjs` and
`ssh.mjs`. David's former peer module paths re-export the common API for existing
callers. Adding another **platform** still requires its verified result hook;
adding another **member on an already integrated platform** requires identity,
transport configuration and approved policy, not another pair-specific bridge.

## Receipts and boundaries

The adapter durably records `sending` before dispatch and `received` after its
receipt. Duplicate requests, cancellation during policy lookup and revoked
targets are rejected. Unknown or partially confirmed delivery is retained and
never automatically resent. Partial delivery currently requires reconciliation;
it is not an automatic rollback or retry mechanism. Remote task cancellation
is still subject to each platform's existing connector limitations.

The allowed ID list limits recipients; it is not a new tool-level sandbox for
the recipient. Existing native and remote permissions remain in force. Current
collaboration instructions allow read-only tasks. A connector release does not
grant recipients by itself: activate the caller's native tool scope, private
policy and, for Cue/Grok, the original Routine rules. Dot requires a separate
OAuth/Events adapter; this module does not create group chat.

DSH uses `peerReplyInstructions` after its selected conversation is fixed. Its
verified relay result enters `settlePeerResult`; the native agents MCP stays in
the local connector. Enable `peerCollaboration: true` together with
`dshSessionRouting: true` in the custom ACP instance. Session selection remains
available, but cannot change a request waiting for its member result.

OpenClaw consumes the same final-text request locally, after the bound ACP
session returns `end_turn`. Its per-session MCP limitation is unchanged; no host
MCP is sent to the Gateway. Configure a private `peerStateDir` for durable
transport receipts. Unknown remote turns and peer receipts are never replayed.

## Verification

`peer.test.mjs` checks policy, permissions, revocation, concurrent duplicates,
cancellation and multi-target receipts. Existing connector tests retain their
real fixed Workbench/ATF code with disposable state and synthetic remote replies.

`node --experimental-strip-types scripts/agent-peer/verify-runtime.mjs`
and the same command with `--cue` run the actual native MCP gate, two-entry
directory, selection of the second member and conversation continuation in a
disposable Runtime. The external agents are substitutes: these are not real
Grok or Cue acceptance runs.

`verify-direct-runtime.mjs` and `--openclaw` test DSH/OpenClaw through the native
task tree with synthetic remote transports. `verify-live-direct.mjs` requires
`--authorized-real-agents`, existing connector configs, `--caller dsh|openclaw`
and a private `--evidence` path; it uses original agents and isolated local
Runtime state. Cue's `verify-live-peers.mjs` has the same explicit real-agent gate.

`scripts/david-connector/verify-live-peers.mjs --authorized-real-agents ...`
is a separately authorized real-agent regression. It uses an isolated Runtime,
the original Grok route and original DSH session, a private challenge, and
restart/read-back. It must not be run implicitly by unit tests.
