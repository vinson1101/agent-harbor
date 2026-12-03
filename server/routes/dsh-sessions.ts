import type { ProviderAdapter } from "../contracts.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function createDshSessionRoutes(deps: {
  permitted(auth: RequestAuth): boolean;
  adapter(botId: string, threadId: string): ProviderAdapter | undefined;
  busy(botId: string, threadId: string): boolean;
}): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = path.match(/^\/api\/bots\/([\w-]+)\/threads\/([\w-]+)\/dsh-sessions$/);
    if (!match || !["GET", "PUT"].includes(method)) return PASS;
    if (!deps.permitted(auth)) return json(res, 403, { error: "只有所有者或管理员可以查看和选择桌面 DSH 会话。" });
    const [botId, threadId] = [match[1]!, match[2]!];
    const sessions = deps.adapter(botId, threadId)?.dshSessions;
    if (!sessions) return json(res, 404, { error: "此对话没有启用 DSH 会话连接器。" });
    try {
      if (method === "GET") return json(res, 200, await sessions.list(threadId, botId));
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
          !(body.sessionId === null || (typeof body.sessionId === "string" && /^[\w-]{1,100}$/.test(body.sessionId)))) {
        return json(res, 400, { error: "请选择一个 DSH 会话，或恢复默认目标。" });
      }
      if (deps.busy(botId, threadId)) return json(res, 409, { error: "当前对话正在处理，请结束后再切换目标会话。" });
      return json(res, 200, await sessions.bind(threadId, body.sessionId, botId));
    } catch (error) {
      return json(res, 409, { error: error instanceof Error ? error.message : "DSH 会话操作失败。" });
    }
  };
}
