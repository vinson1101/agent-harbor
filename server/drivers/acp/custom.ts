// Bring-your-own engine: any agent CLI speaking ACP over stdio, from one config entry:
//   { "instances": { "my-agent": {
//       "driver": "customAcp",
//       "displayName": "My Agent",
//       "config": { "cli": "my-agent acp" } } } }
// `cli` is the whole command ("npx -y some-agent acp" works). No auth step: the CLI is signed in from
// a terminal. Model selection uses ACP, never -m on argv, since conventions differ per CLI.
import type { ProviderDriver } from "../../contracts.ts";
import { createAcpDriver, type AcpConfig, type AcpSupport } from "./core.ts";
import { resolveCustomAcpModels } from "./custom-model-catalog.ts";
import { dshSessions, dshConversationId } from "./dsh-sessions.ts";

const CONFIGURE_HINT =
  'a custom ACP engine needs its command — add "config": { "cli": "<your-agent> acp" } to this instance in config.json, or use Settings → Engines → Set CLI…';

const support: AcpSupport = {
  driverKind: "customAcp",
  displayName: "Custom (ACP)",
  access: "custom",
  models: { default: "agent-default", options: [{ id: "agent-default", label: "Agent default", custom: true }] },
  defaultCli: "",
  nativeSource: "custom.acp",
  loginNote: CONFIGURE_HINT,
  spawnArgs: () => [],
  resolveModels: resolveCustomAcpModels,
  resolveModelsOnCreate: false,
  selectModel: { configId: "model", agentDefault: "agent-default", allowLegacy: true },
  modelVariants: true,
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
};

const base = createAcpDriver(support);

interface CustomAcpConfig extends AcpConfig {
  /** message-only omits harness persona/context for a connector whose remote session owns its tools and history. Defaults to full. */
  promptMode?: "full" | "message-only";
  /** Enables the AgentHarbor DSH connector's per-conversation target API. Requires message-only mode. */
  dshSessionRouting?: boolean;
  /** Enables only the native agents MCP for a DSH connector that consumes it locally. Defaults to false. */
  peerCollaboration?: boolean;
}

export const CustomAcpDriver: ProviderDriver<CustomAcpConfig> = {
  ...base,
  decodeConfig(raw) {
    const decoded = base.decodeConfig(raw);
    if (!decoded.cli.trim()) throw new Error(CONFIGURE_HINT);
    const option = (raw as Record<string, unknown> | null)?.promptMode;
    if (option !== undefined && option !== "full" && option !== "message-only") throw new Error("promptMode must be full or message-only");
    const routing = (raw as Record<string, unknown> | null)?.dshSessionRouting;
    if (routing !== undefined && typeof routing !== "boolean") throw new Error("dshSessionRouting must be a boolean");
    if (routing === true && option !== "message-only") throw new Error("DSH session routing requires message-only mode");
    const peers = (raw as Record<string, unknown> | null)?.peerCollaboration;
    if (peers !== undefined && typeof peers !== "boolean") throw new Error("peerCollaboration must be a boolean");
    if (peers === true && routing !== true) throw new Error("peerCollaboration requires DSH session routing");
    return { ...decoded, ...(option === undefined ? {} : { promptMode: option }), ...(routing === true ? { dshSessionRouting: true } : {}), ...(peers === true ? { peerCollaboration: true } : {}) };
  },
  async create(input) {
    if (!input.config.cli.trim()) throw new Error(CONFIGURE_HINT);
    // What the person reads names their agent ("My Agent"), never "Custom (ACP)".
    const name = input.displayName?.trim();
    const instance = await createAcpDriver({ ...support, displayName: name || support.displayName,
      ...(input.config.dshSessionRouting ? { spawnArgs: (_config, turn) => ["--conversation", dshConversationId(turn.botId ?? "", turn.threadId)] } : {}),
    }).create(input);
    if (input.config.dshSessionRouting) {
      instance.adapter.dshSessions = dshSessions(input.config.cli, { ...process.env, ...input.environment });
      Object.assign(instance.adapter.capabilities, { dshSessions: true, agentsMcp: input.config.peerCollaboration === true, customMcp: false,
        computerMcp: false, composioMcp: false, browserMcp: false, dataMcp: false, emailMcp: false,
        deviceMcp: false, localComputerMcp: false, images: false, modelVariants: false });
    }
    if (input.config.promptMode === "message-only") {
      const sendTurn = instance.adapter.sendTurn.bind(instance.adapter);
      instance.adapter.sendTurn = turn => sendTurn({ ...turn, text: turn.messageText ?? turn.text, system: undefined, systemStable: undefined, systemVolatile: undefined });
    }
    return instance;
  },
};
