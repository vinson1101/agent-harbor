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
}

export const CustomAcpDriver: ProviderDriver<CustomAcpConfig> = {
  ...base,
  decodeConfig(raw) {
    const decoded = base.decodeConfig(raw);
    if (!decoded.cli.trim()) throw new Error(CONFIGURE_HINT);
    const option = (raw as Record<string, unknown> | null)?.promptMode;
    if (option !== undefined && option !== "full" && option !== "message-only") throw new Error("promptMode must be full or message-only");
    return { ...decoded, ...(option === undefined ? {} : { promptMode: option }) };
  },
  async create(input) {
    if (!input.config.cli.trim()) throw new Error(CONFIGURE_HINT);
    // What the person reads names their agent ("My Agent"), never "Custom (ACP)".
    const name = input.displayName?.trim();
    const instance = await (name ? createAcpDriver({ ...support, displayName: name }) : base).create(input);
    if (input.config.promptMode === "message-only") {
      const sendTurn = instance.adapter.sendTurn.bind(instance.adapter);
      instance.adapter.sendTurn = turn => sendTurn({ ...turn, text: turn.messageText ?? turn.text, system: undefined, systemStable: undefined, systemVolatile: undefined });
    }
    return instance;
  },
};
