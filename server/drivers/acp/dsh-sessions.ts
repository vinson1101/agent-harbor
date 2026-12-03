import type { DshSessions } from "../../../shared/dsh-sessions.ts";
import { execCli } from "../../procs.ts";
import { createHash } from "node:crypto";

export const dshConversationId = (botId: string, threadId: string) => createHash("sha256").update(JSON.stringify([botId, threadId])).digest("hex");

export function dshSessions(cli: string, env: NodeJS.ProcessEnv) {
  const request = (action: "list" | "bind", threadId: string, target?: string | null): Promise<DshSessions> => new Promise((resolve, reject) => {
    if (!/^[\w-]{1,100}$/.test(threadId) || (target != null && !/^[\w-]{1,100}$/.test(target))) return reject(new Error("会话编号无效。"));
    execCli(cli, ["--session-api", action, "--conversation", threadId, ...(target == null ? [] : ["--target", target])],
      { env, timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(new Error("DSH 会话连接不可用，请检查桌面连接器。"));
        try {
          const result = JSON.parse(stdout);
          if (result.ok !== true) throw new Error(typeof result.error === "string" ? result.error : "DSH 会话操作失败。");
          if (!Array.isArray(result.data?.sessions)) throw new Error("DSH 会话列表无效。");
          resolve(result.data);
        } catch (error) { reject(error); }
      });
  });
  return { list: (threadId: string, botId: string) => request("list", dshConversationId(botId, threadId)),
    bind: (threadId: string, target: string | null, botId: string) => request("bind", dshConversationId(botId, threadId), target) };
}
